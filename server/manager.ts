import crypto from 'node:crypto';
import { db, type CameraRow, type RecordMode } from './db.ts';
import { CameraWorker } from './camera.ts';
import { hub } from './hub.ts';
import { isUnifi } from './sources.ts';
import { deleteCameraData, reconcileOrphans, runRetention } from './storage.ts';
import { ZONE_COLS, ZONE_ROWS } from './motion.ts';
import { unifi } from './unifi/manager.ts';

export interface CameraInput {
  name?: string;
  url?: string;
  kind?: 'stream' | 'unifi';
  unifiHost?: string;
  unifiUsername?: string;
  unifiPassword?: string;
  enabled?: boolean;
  recordMode?: RecordMode;
  motionSensitivity?: number;
  motionZones?: string | null;
  transcode?: boolean;
  sort?: number;
}

const RECORD_MODES: RecordMode[] = ['always', 'motion', 'off'];

export class ValidationError extends Error {}

function cleanUnifiHost(raw: unknown): string {
  if (typeof raw !== 'string') throw new ValidationError('UniFi camera IP / host is required.');
  const value = raw.trim();
  if (!value || value.length > 255 || /[\s/@\\]/.test(value)) throw new ValidationError('Enter a UniFi camera IP or hostname (with optional :port).');
  const match = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9._-]+)(?::(\d{1,5}))?$/.exec(value);
  if (!match) throw new ValidationError('Enter a UniFi camera IP or hostname (with optional :port).');
  if (match[2] && (Number(match[2]) < 1 || Number(match[2]) > 65535)) throw new ValidationError('Port must be between 1 and 65535.');
  return value;
}

function cleanCredentials(username: unknown, password: unknown): { username: string | null; password: string | null } {
  const user = typeof username === 'string' ? username.trim() : '';
  const pass = typeof password === 'string' ? password : '';
  if (user.length > 128 || pass.length > 256 || /[\r\n]/.test(user) || /[\r\n]/.test(pass)) {
    throw new ValidationError('Invalid camera credentials.');
  }
  if ((user && !pass) || (!user && pass)) throw new ValidationError('Enter both a username and password, or leave both blank to try the factory defaults.');
  return { username: user || null, password: pass || null };
}

function validate(input: CameraInput, partial: boolean, direct = false) {
  if (!partial || input.name !== undefined) {
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 80) throw new ValidationError('Name is required (max 80 characters).');
  }
  const wantsDirect = input.kind === 'unifi' || (typeof input.url === 'string' && input.url.startsWith('unifi://'));
  if (!partial) {
    if (wantsDirect) {
      const host =
        input.unifiHost !== undefined
          ? input.unifiHost
          : typeof input.url === 'string'
            ? input.url.slice('unifi://'.length)
            : '';
      cleanUnifiHost(host);
      cleanCredentials(input.unifiUsername, input.unifiPassword);
    } else if (typeof input.url !== 'string' || !input.url.trim()) {
      throw new ValidationError('Stream URL is required.');
    }
  } else if (direct) {
    if (input.unifiHost !== undefined) cleanUnifiHost(input.unifiHost);
    if (typeof input.unifiUsername === 'string' && (input.unifiUsername.length > 128 || /[\r\n]/.test(input.unifiUsername))) {
      throw new ValidationError('Invalid camera username.');
    }
    if (typeof input.unifiPassword === 'string' && (input.unifiPassword.length > 256 || /[\r\n]/.test(input.unifiPassword))) {
      throw new ValidationError('Invalid camera password.');
    }
  } else if (input.url !== undefined) {
    if (typeof input.url !== 'string' || !input.url.trim()) throw new ValidationError('Stream URL is required.');
    if (input.url.startsWith('unifi://') || input.kind === 'unifi') throw new ValidationError('Remove and re-add the camera to change its source type.');
  }
  if (input.recordMode !== undefined && !RECORD_MODES.includes(input.recordMode)) throw new ValidationError('Invalid recording mode.');
  if (input.motionSensitivity !== undefined) {
    const s = Number(input.motionSensitivity);
    if (!Number.isFinite(s) || s < 0 || s > 100) throw new ValidationError('Sensitivity must be between 0 and 100.');
  }
  if (input.motionZones !== undefined && input.motionZones !== null) {
    if (typeof input.motionZones !== 'string' || !/^[01]+$/.test(input.motionZones) || input.motionZones.length !== ZONE_COLS * ZONE_ROWS)
      throw new ValidationError('Invalid motion zones.');
  }
}

class CameraManager {
  workers = new Map<string, CameraWorker>();
  private retentionTimer: NodeJS.Timeout | null = null;

  async boot() {
    const rows = db.prepare('SELECT * FROM cameras ORDER BY sort, created_at').all() as unknown as CameraRow[];
    for (const row of rows) await reconcileOrphans(row.id);
    for (const row of rows) this.startWorker(row);
    this.retentionTimer = setInterval(() => this.retention(), 60_000);
    setTimeout(() => this.retention(), 5_000);
  }

  private retention() {
    try {
      const active = new Set<string>();
      for (const w of this.workers.values()) if (w.activeFile) active.add(w.activeFile);
      runRetention(
        [...this.workers.values()].map((w) => w.row),
        active,
      );
    } catch (err) {
      console.error('retention failed', err);
    }
  }

  private startWorker(row: CameraRow) {
    const worker = new CameraWorker(row);
    this.workers.set(row.id, worker);
    worker.start();
    return worker;
  }

  list() {
    return [...this.workers.values()].sort((a, b) => a.row.sort - b.row.sort || a.row.created_at - b.row.created_at).map((w) => w.toJSON());
  }

  get(id: string) {
    return this.workers.get(id);
  }

  create(input: CameraInput) {
    validate(input, false);
    const id = crypto.randomBytes(6).toString('hex');
    const sort = (db.prepare('SELECT COALESCE(MAX(sort), -1) + 1 AS n FROM cameras').get() as { n: number }).n;
    const direct = input.kind === 'unifi' || (typeof input.url === 'string' && input.url.startsWith('unifi://'));
    let url: string;
    let unifiHost: string | null = null;
    let unifiUsername: string | null = null;
    let unifiPassword: string | null = null;
    if (direct) {
      const rawHost =
        input.unifiHost !== undefined
          ? input.unifiHost
          : typeof input.url === 'string'
            ? input.url.slice('unifi://'.length)
            : '';
      unifiHost = cleanUnifiHost(rawHost);
      url = `unifi://${unifiHost}`;
      const creds = cleanCredentials(input.unifiUsername, input.unifiPassword);
      unifiUsername = creds.username;
      unifiPassword = creds.password;
    } else {
      url = input.url!.trim();
    }
    db.prepare(
      `INSERT INTO cameras(id, name, url, enabled, record_mode, motion_sensitivity, motion_zones, transcode, sort, created_at, unifi_host, unifi_username, unifi_password)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.name!.trim(),
      url,
      input.enabled === false ? 0 : 1,
      input.recordMode ?? 'always',
      input.motionSensitivity ?? 50,
      input.motionZones ?? null,
      direct ? 0 : input.transcode ? 1 : 0,
      sort,
      Date.now(),
      unifiHost,
      unifiUsername,
      unifiPassword,
    );
    const row = db.prepare('SELECT * FROM cameras WHERE id = ?').get(id) as unknown as CameraRow;
    const worker = this.startWorker(row);
    hub.publish({ type: 'camera', camera: worker.toJSON() });
    return worker.toJSON();
  }

  async update(id: string, input: CameraInput) {
    const worker = this.workers.get(id);
    if (!worker) return null;
    const r = worker.row;
    const direct = isUnifi(r.url);
    validate(input, true, direct);
    let url = input.url?.trim() ?? r.url;
    let unifiHost = r.unifi_host;
    let unifiUsername = r.unifi_username;
    let unifiPassword = r.unifi_password;
    if (direct) {
      const rawHost = input.unifiHost !== undefined ? input.unifiHost : (r.unifi_host ?? r.url.slice('unifi://'.length));
      unifiHost = cleanUnifiHost(rawHost);
      url = `unifi://${unifiHost}`;
      if (input.unifiUsername !== undefined) {
        const user = input.unifiUsername.trim();
        unifiUsername = user || null;
        // Clearing the username with no replacement password reverts to factory-default credential attempts.
        if (!user && (input.unifiPassword === undefined || input.unifiPassword === '')) unifiPassword = null;
      }
      if (input.unifiPassword !== undefined && input.unifiPassword !== '') unifiPassword = input.unifiPassword;
    }
    const next: CameraRow = {
      ...r,
      name: input.name?.trim() ?? r.name,
      url,
      unifi_host: unifiHost,
      unifi_username: unifiUsername,
      unifi_password: unifiPassword,
      enabled: input.enabled === undefined ? r.enabled : input.enabled ? 1 : 0,
      record_mode: input.recordMode ?? r.record_mode,
      motion_sensitivity: input.motionSensitivity === undefined ? r.motion_sensitivity : Math.round(input.motionSensitivity),
      motion_zones: input.motionZones === undefined ? r.motion_zones : input.motionZones,
      transcode: direct ? 0 : input.transcode === undefined ? r.transcode : input.transcode ? 1 : 0,
      sort: input.sort ?? r.sort,
    };
    db.prepare(
      `UPDATE cameras SET name = ?, url = ?, enabled = ?, record_mode = ?, motion_sensitivity = ?, motion_zones = ?, transcode = ?, sort = ?, unifi_host = ?, unifi_username = ?, unifi_password = ? WHERE id = ?`,
    ).run(
      next.name,
      next.url,
      next.enabled,
      next.record_mode,
      next.motion_sensitivity,
      next.motion_zones,
      next.transcode,
      next.sort,
      next.unifi_host,
      next.unifi_username,
      next.unifi_password,
      id,
    );
    await worker.update(next);
    return worker.toJSON();
  }

  async remove(id: string, deleteRecordings: boolean) {
    const worker = this.workers.get(id);
    if (!worker) return false;
    await worker.stop();
    unifi.remove(id);
    this.workers.delete(id);
    db.prepare('DELETE FROM cameras WHERE id = ?').run(id);
    if (deleteRecordings) deleteCameraData(id);
    hub.publish({ type: 'camera-removed', id });
    return true;
  }

  async shutdown() {
    if (this.retentionTimer) clearInterval(this.retentionTimer);
    await Promise.all([...this.workers.values()].map((w) => w.stop()));
    await unifi.shutdown();
  }
}

export const cameras = new CameraManager();
