import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { PassThrough } from 'node:stream';
import { config } from './config.ts';
import { db, type CameraRow } from './db.ts';
import { Fmp4Parser, type Fragment, type InitSegment } from './fmp4.ts';
import { MotionDetector, MOTION_FPS, MOTION_HEIGHT, MOTION_WIDTH } from './motion.ts';
import { hub } from './hub.ts';
import { cameraRecordingDir, insertSegment, reconcileOrphans } from './storage.ts';
import { isUnifi, needsTranscode, redactUrl, sourceInputArgs, transcodeArgs } from './sources.ts';
import { unifi } from './unifi/manager.ts';

export type CameraState = 'disabled' | 'connecting' | 'online' | 'offline';

export interface LiveClient {
  send(data: Buffer | string): void;
  bufferedAmount(): number;
  waitingForKeyframe: boolean;
}

const MAX_CLIENT_BUFFER = 4 * 1024 * 1024;
const STALL_TIMEOUT_MS = 20_000;

export class CameraWorker {
  row: CameraRow;
  state: CameraState = 'connecting';
  error: string | null = null;
  since = Date.now();

  private proc: ChildProcess | null = null;
  private pre: ChildProcess | null = null;
  private unifiStream: PassThrough | null = null;
  private stopping = false;
  private restartTimer: NodeJS.Timeout | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private backoff = 2000;
  private lastDataAt = 0;
  private stderrTail: string[] = [];

  private init: InitSegment | null = null;
  private gop: Fragment[] = [];
  private clients = new Set<LiveClient>();

  private motion: MotionDetector;
  private event: { id: number; start: number; peak: number; lastThumb: number } | null = null;
  private lastMotionPublish = 0;

  /** Recent (wall clock − stream time) samples used to timestamp recordings. */
  private anchors: { at: number; offset: number }[] = [];
  private runId = '';
  private writingFile: string | null = null;

  // stats
  private statBytes = 0;
  private statSamples = 0;
  private statSince = Date.now();
  bitrate = 0;
  fps = 0;

  constructor(row: CameraRow) {
    this.row = row;
    this.motion = new MotionDetector(
      {
        onStart: (score) => this.onMotionStart(score),
        onUpdate: (score) => this.onMotionUpdate(score),
        onEnd: () => this.onMotionEnd(),
      },
      row.motion_sensitivity,
      row.motion_zones,
    );
  }

  get snapshotPath() {
    return path.join(config.snapshotsDir, `${this.row.id}.jpg`);
  }

  get activeFile() {
    return this.writingFile ? `${this.row.id}/${this.writingFile}` : null;
  }

  toJSON() {
    const r = this.row;
    const direct = isUnifi(r.url);
    return {
      id: r.id,
      name: r.name,
      url: r.url,
      displayUrl: direct ? `unifi://${r.unifi_host ?? r.url.slice('unifi://'.length)}` : redactUrl(r.url),
      kind: direct ? 'unifi' : 'stream',
      unifi: direct
        ? {
            host: r.unifi_host ?? r.url.slice('unifi://'.length),
            username: r.unifi_username ?? '',
            passwordSet: Boolean(r.unifi_password),
          }
        : undefined,
      enabled: Boolean(r.enabled),
      recordMode: r.record_mode,
      motionSensitivity: r.motion_sensitivity,
      motionZones: r.motion_zones,
      transcode: Boolean(r.transcode),
      sort: r.sort,
      status: {
        state: this.state,
        error: this.error,
        since: this.since,
        width: this.init?.width ?? 0,
        height: this.init?.height ?? 0,
        mime: this.init?.mime ?? null,
        fps: this.fps,
        bitrate: this.bitrate,
        viewers: this.clients.size,
        motion: this.motion.isActive,
        recording: r.record_mode === 'always' || (r.record_mode === 'motion' && this.motion.isActive),
      },
    };
  }

  private publish() {
    hub.publish({ type: 'camera', camera: this.toJSON() });
  }

  private setState(state: CameraState, error: string | null = null) {
    if (this.state === state && this.error === error) return;
    this.state = state;
    this.error = error;
    this.since = Date.now();
    this.publish();
  }

  start() {
    if (!this.row.enabled) {
      this.setState('disabled');
      return;
    }
    this.stopping = false;
    this.spawn();
    this.watchdog ??= setInterval(() => this.tick(), 5000);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
    const proc = this.proc;
    const pre = this.pre;
    pre?.kill('SIGINT');
    this.detachUnifi();
    if (proc && proc.exitCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          proc.kill('SIGKILL');
          resolve();
        }, 6000);
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        proc.kill('SIGINT');
      });
    }
    this.motion.stop();
    this.setState(this.row.enabled ? 'offline' : 'disabled');
  }

  private detachUnifi() {
    const stream = this.unifiStream;
    if (!stream) return;
    this.unifiStream = null;
    try {
      unifi.detach(this.row.id, stream);
    } catch {
      /* ignore */
    }
    try {
      if (!stream.destroyed) stream.destroy();
    } catch {
      /* ignore */
    }
  }

  /** Apply a changed configuration row, restarting ffmpeg only if needed. */
  async update(row: CameraRow) {
    const prev = this.row;
    this.row = row;
    this.motion.configure(row.motion_sensitivity, row.motion_zones);
    const needsRestart =
      prev.url !== row.url ||
      prev.enabled !== row.enabled ||
      prev.transcode !== row.transcode ||
      prev.unifi_host !== row.unifi_host ||
      prev.unifi_username !== row.unifi_username ||
      prev.unifi_password !== row.unifi_password ||
      (prev.record_mode === 'off') !== (row.record_mode === 'off');
    if (needsRestart) {
      await this.stop();
      this.start();
    } else {
      this.publish();
    }
  }

  addClient(client: LiveClient) {
    this.clients.add(client);
    if (this.init) this.sendInit(client);
    this.publish();
  }

  removeClient(client: LiveClient) {
    this.clients.delete(client);
    this.publish();
  }

  private sendInit(client: LiveClient) {
    if (!this.init) return;
    client.send(JSON.stringify({ type: 'init', mime: this.init.mime, width: this.init.width, height: this.init.height }));
    client.send(this.init.data);
    for (const frag of this.gop) client.send(frag.data);
    client.waitingForKeyframe = false;
  }

  private spawn() {
    const r = this.row;
    this.runId = Date.now().toString(36);
    this.init = null;
    this.gop = [];
    this.anchors = [];
    this.writingFile = r.record_mode !== 'off' ? `${this.runId}_000000.mp4` : null;
    this.stderrTail = [];
    this.lastDataAt = Date.now();
    this.setState('connecting');
    this.detachUnifi();

    const direct = isUnifi(r.url);
    let directStream: PassThrough | null = null;
    if (direct) {
      directStream = unifi.attach(r);
      this.unifiStream = directStream;
    }
    const transcode = needsTranscode(r.url, Boolean(r.transcode));
    const inputArgs = transcode
      ? ['-f', 'mpegts', '-analyzeduration', '1000000', '-probesize', '1000000', '-i', 'pipe:0']
      : sourceInputArgs(r.url);

    const recDir = cameraRecordingDir(r.id);
    const args = ['-hide_banner', '-loglevel', 'warning', '-nostats', ...inputArgs];
    // 1) live: fragmented MP4 on stdout
    args.push(
      '-map', '0:v:0', '-c:v', 'copy', '-an',
      '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '500000', 'pipe:1',
    );
    // 2) motion: tiny grayscale frames on fd 3
    args.push(
      '-map', '0:v:0', '-vf', `fps=${MOTION_FPS},scale=${MOTION_WIDTH}:${MOTION_HEIGHT},format=gray`,
      '-f', 'rawvideo', 'pipe:3',
    );
    // 3) snapshot JPEG for thumbnails and the device list
    args.push(
      '-map', '0:v:0', '-vf', 'fps=2,scale=640:-2', '-q:v', '5',
      '-update', '1', '-atomic_writing', '1', '-f', 'image2', '-y', this.snapshotPath,
    );
    // 4) recording: fixed-length MP4 segments, list of finished segments on fd 4
    if (r.record_mode !== 'off') {
      args.push(
        '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '64k',
        '-f', 'segment', '-segment_time', String(config.segmentSeconds), '-segment_format', 'mp4',
        '-segment_format_options', 'movflags=+faststart', '-reset_timestamps', '1',
        '-segment_list', 'pipe:4', '-segment_list_type', 'csv',
        path.join(recDir, `${this.runId}_%06d.mp4`),
      );
    }

    const proc = spawn(config.ffmpeg, args, { stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'] });
    this.proc = proc;

    proc.stdin!.on('error', () => {});
    if (transcode) {
      const pre = spawn(config.ffmpeg, transcodeArgs(r.url), { stdio: ['ignore', 'pipe', 'pipe'] });
      this.pre = pre;
      pre.stdout!.pipe(proc.stdin!);
      pre.stderr!.on('data', (d: Buffer) => this.captureStderr(d));
      pre.on('exit', () => {
        if (this.pre === pre) this.pre = null;
        proc.stdin?.end();
      });
      pre.on('error', (err) => this.captureStderr(Buffer.from(String(err))));
    } else if (directStream) {
      // De-trailered standard FLV from the UniFi push receiver feeds ffmpeg's stdin.
      directStream.on('error', () => {});
      directStream.pipe(proc.stdin!);
    } else {
      proc.stdin!.end();
    }

    const parser = new Fmp4Parser();
    parser.onInit = (init) => {
      this.init = init;
      for (const c of this.clients) this.sendInit(c);
    };
    parser.onFragment = (frag) => this.onFragment(frag);

    proc.stdout!.on('data', (chunk: Buffer) => {
      this.lastDataAt = Date.now();
      try {
        parser.push(chunk);
      } catch (err) {
        this.captureStderr(Buffer.from(`live parser: ${String(err)}`));
        proc.kill('SIGKILL');
      }
    });

    const frameSize = MOTION_WIDTH * MOTION_HEIGHT;
    let motionBuf: Buffer = Buffer.alloc(0);
    (proc.stdio[3] as NodeJS.ReadableStream).on('data', (chunk: Buffer) => {
      motionBuf = motionBuf.length ? Buffer.concat([motionBuf, chunk]) : chunk;
      while (motionBuf.length >= frameSize) {
        this.motion.push(motionBuf.subarray(0, frameSize));
        motionBuf = motionBuf.subarray(frameSize);
      }
      this.maybePublishMotionScore();
    });

    let listBuf = '';
    (proc.stdio[4] as NodeJS.ReadableStream).on('data', (chunk: Buffer) => {
      listBuf += chunk.toString();
      let nl: number;
      while ((nl = listBuf.indexOf('\n')) >= 0) {
        const line = listBuf.slice(0, nl).trim();
        listBuf = listBuf.slice(nl + 1);
        if (line) this.onSegmentDone(line);
      }
    });

    proc.stderr!.on('data', (d: Buffer) => this.captureStderr(d));
    proc.on('error', (err) => this.captureStderr(Buffer.from(String(err))));
    proc.on('exit', (code, signal) => this.onExit(proc, code, signal));
  }

  private captureStderr(d: Buffer) {
    for (const line of d.toString().split('\n')) {
      // ffmpeg echoes input URLs; never surface embedded camera credentials.
      const t = line.trim().replace(/(\w+:\/\/[^:@/\s]+):[^@/\s]+@/g, '$1:••••@');
      if (!t) continue;
      this.stderrTail.push(t);
      if (process.env.VIGIL_DEBUG) console.log(`[${this.row.name}] ${t}`);
    }
    if (this.stderrTail.length > 30) this.stderrTail.splice(0, this.stderrTail.length - 30);
  }

  private onFragment(frag: Fragment) {
    const now = Date.now();
    if (this.state !== 'online') {
      this.backoff = 2000;
      this.setState('online');
    }

    // Wall-clock anchor: the smallest observed (arrival − stream end time) over the
    // last two minutes is the best estimate of when stream time 0 happened.
    this.anchors.push({ at: now, offset: now - (frag.start + frag.duration) * 1000 });
    while (this.anchors.length && this.anchors[0].at < now - 120_000) this.anchors.shift();

    if (frag.keyframe) this.gop = [frag];
    else this.gop.push(frag);
    if (this.gop.length > 40) this.gop.shift();

    for (const c of this.clients) {
      if (c.waitingForKeyframe && !frag.keyframe) continue;
      if (c.bufferedAmount() > MAX_CLIENT_BUFFER) {
        c.waitingForKeyframe = true;
        continue;
      }
      c.waitingForKeyframe = false;
      c.send(frag.data);
    }

    this.statBytes += frag.data.length;
    this.statSamples += frag.samples;
    const elapsed = now - this.statSince;
    if (elapsed >= 5000) {
      this.bitrate = Math.round((this.statBytes * 8 * 1000) / elapsed);
      this.fps = Math.round((this.statSamples * 1000 * 10) / elapsed) / 10;
      this.statBytes = 0;
      this.statSamples = 0;
      this.statSince = now;
      this.publish();
    }
  }

  private anchor(): number | null {
    if (!this.anchors.length) return null;
    let min = Infinity;
    for (const a of this.anchors) min = Math.min(min, a.offset);
    return min;
  }

  private onSegmentDone(line: string) {
    // csv: filename,start,end (seconds of stream time)
    const [file, startS, endS] = line.split(',');
    const start = parseFloat(startS);
    const end = parseFloat(endS);
    const anchor = this.anchor() ?? Date.now() - end * 1000;
    insertSegment(this.row.id, anchor + start * 1000, anchor + end * 1000, file);
    const m = /_(\d+)\.mp4$/.exec(file);
    if (m) this.writingFile = `${this.runId}_${String(Number(m[1]) + 1).padStart(6, '0')}.mp4`;
  }

  private onExit(proc: ChildProcess, code: number | null, signal: NodeJS.Signals | null) {
    if (this.proc !== proc) return;
    this.proc = null;
    this.pre?.kill('SIGKILL');
    this.pre = null;
    this.detachUnifi();
    this.writingFile = null;
    this.motion.stop();
    this.init = null;
    this.gop = [];
    // Pick up the final segment if ffmpeg died without listing it.
    void reconcileOrphans(this.row.id, (name) => this.proc !== null && name.startsWith(`${this.runId}_`));

    if (this.stopping) return;
    const reason = this.stderrTail.slice(-3).join(' · ') || `ffmpeg exited (${signal ?? code})`;
    this.setState('offline', reason);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.stopping) this.spawn();
    }, this.backoff);
    this.backoff = Math.min(this.backoff * 2, 30_000);
  }

  private tick() {
    if (!this.proc) return;
    if (isUnifi(this.row.url)) {
      const linkError = unifi.errorFor(this.row.id);
      if (linkError && this.state !== 'online') {
        if (this.state !== 'offline' || this.error !== linkError) this.setState('offline', linkError);
      }
      // Pairing + camera connection after a factory reset can take a while.
      if (Date.now() - this.lastDataAt > STALL_TIMEOUT_MS * 3) {
        this.captureStderr(Buffer.from(linkError ?? 'no video received; restarting'));
        this.proc.kill('SIGKILL');
      }
      return;
    }
    const limit = this.state === 'connecting' ? STALL_TIMEOUT_MS * 1.5 : STALL_TIMEOUT_MS;
    if (Date.now() - this.lastDataAt > limit) {
      this.captureStderr(Buffer.from('no video received; restarting'));
      this.proc.kill('SIGKILL');
    }
  }

  // ----- motion events -----

  private maybePublishMotionScore() {
    const now = Date.now();
    if (now - this.lastMotionPublish < 1000) return;
    this.lastMotionPublish = now;
    hub.publish({ type: 'motion', cameraId: this.row.id, score: this.motion.score });
  }

  private onMotionStart(score: number) {
    const start = Date.now() - 400; // detection latency
    const res = db
      .prepare('INSERT INTO events(camera_id, type, start, end, score) VALUES (?, ?, ?, NULL, ?)')
      .run(this.row.id, 'motion', start, score);
    this.event = { id: Number(res.lastInsertRowid), start, peak: score, lastThumb: 0 };
    setTimeout(() => this.captureThumb(), 700);
    this.publishEvent();
    this.publish();
  }

  private onMotionUpdate(score: number) {
    const ev = this.event;
    if (!ev) return;
    if (score > ev.peak * 1.3 && Date.now() - ev.lastThumb > 1500) {
      ev.peak = score;
      db.prepare('UPDATE events SET score = ? WHERE id = ?').run(score, ev.id);
      this.captureThumb();
    }
  }

  private onMotionEnd() {
    const ev = this.event;
    if (!ev) return;
    this.event = null;
    db.prepare('UPDATE events SET end = ? WHERE id = ?').run(Date.now() - 3000, ev.id);
    this.publishEvent(ev.id);
    this.publish();
  }

  private captureThumb() {
    const ev = this.event;
    if (!ev) return;
    const name = `${ev.id}.jpg`;
    try {
      fs.copyFileSync(this.snapshotPath, path.join(config.thumbsDir, name));
      ev.lastThumb = Date.now();
      db.prepare('UPDATE events SET thumbnail = ? WHERE id = ?').run(name, ev.id);
      this.publishEvent(ev.id);
    } catch {
      /* snapshot not written yet */
    }
  }

  private publishEvent(id = this.event?.id) {
    if (id === undefined) return;
    const row = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
    if (row) hub.publish({ type: 'event', event: row });
  }
}
