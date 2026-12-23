import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { IncomingMessage } from 'node:http';
import { config } from './config.ts';
import { db, getSettings, updateSettings, type EventRow, type SegmentRow, type Settings } from './db.ts';
import {
  clearLoginFailures,
  createSession,
  createUser,
  deleteSession,
  findUserByName,
  hasUsers,
  loginAllowed,
  recordLoginFailure,
  sessionCookie,
  setPassword,
  verifyPassword,
} from './auth.ts';
import { HttpError, Router, sendFile, type Ctx } from './http.ts';
import { cameras, ValidationError, type CameraInput } from './manager.ts';
import { segmentPath, storageStats } from './storage.ts';
import { DEMO_SCENES } from './sources.ts';
import { ZONE_COLS, ZONE_ROWS } from './motion.ts';
import { unifi } from './unifi/manager.ts';
import { BleError, unifiBle } from './unifi/ble.ts';
import { BleCameraRefusedError, BleProtocolError, BleTimeoutError } from './unifi/ble-protocol.ts';
import { parseCameraAddress } from './unifi/camera-api.ts';

export const router = new Router();
const startedAt = Date.now();

function isSecure(req: IncomingMessage) {
  return req.headers['x-forwarded-proto'] === 'https' || Boolean((req.socket as { encrypted?: boolean }).encrypted);
}

function clientIp(req: IncomingMessage) {
  return req.socket.remoteAddress ?? 'unknown';
}

function int(v: string | null, fallback: number) {
  const n = v === null ? NaN : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function requireWorker(id: string) {
  const w = cameras.get(id);
  if (!w) throw new HttpError(404, 'Camera not found');
  return w;
}

function wrapValidation<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof ValidationError) throw new HttpError(400, err.message);
    throw err;
  }
}

function validateCredentials(username: unknown, password: unknown) {
  if (typeof username !== 'string' || !/^[\w.@-]{1,64}$/.test(username)) throw new HttpError(400, 'Username may contain letters, numbers and . _ - @');
  if (typeof password !== 'string' || password.length < 8) throw new HttpError(400, 'Password must be at least 8 characters.');
}

// ---------- auth ----------

router.get('/api/auth/status', ({ user }) => ({ needsSetup: !hasUsers(), user: user ? { username: user.username } : null }), {
  public: true,
});

router.post(
  '/api/auth/setup',
  async ({ req, res, body }) => {
    if (hasUsers()) throw new HttpError(409, 'Already set up');
    const { username, password, demo } = await body<{ username: string; password: string; demo?: boolean }>();
    validateCredentials(username, password);
    const id = createUser(username, password);
    const s = createSession(id);
    res.setHeader('Set-Cookie', sessionCookie(s.token, s.maxAge, isSecure(req)));
    if (demo) {
      const names = ['Front Door', 'Driveway', 'Backyard', 'Garage'];
      DEMO_SCENES.forEach((scene, i) =>
        cameras.create({ name: names[i], url: `demo://${scene}`, recordMode: i === 1 ? 'motion' : 'always' }),
      );
    }
    return { user: { username } };
  },
  { public: true },
);

router.post(
  '/api/auth/login',
  async ({ req, res, body }) => {
    const ip = clientIp(req);
    if (!loginAllowed(ip)) throw new HttpError(429, 'Too many attempts. Try again in a few minutes.');
    const { username, password } = await body<{ username: string; password: string }>();
    const user = typeof username === 'string' ? findUserByName(username) : undefined;
    if (!user || typeof password !== 'string' || !verifyPassword(password, user.password_hash)) {
      recordLoginFailure(ip);
      throw new HttpError(401, 'Incorrect username or password.');
    }
    clearLoginFailures(ip);
    const s = createSession(user.id);
    res.setHeader('Set-Cookie', sessionCookie(s.token, s.maxAge, isSecure(req)));
    return { user: { username: user.username } };
  },
  { public: true },
);

router.post('/api/auth/logout', ({ req, res, user }) => {
  if (user) deleteSession(user.token);
  res.setHeader('Set-Cookie', sessionCookie('', 0, isSecure(req)));
  return { ok: true };
});

router.post('/api/auth/password', async ({ req, res, user, body }) => {
  const { current, next } = await body<{ current: string; next: string }>();
  const row = findUserByName(user!.username)!;
  if (typeof current !== 'string' || !verifyPassword(current, row.password_hash)) throw new HttpError(400, 'Current password is incorrect.');
  validateCredentials(user!.username, next);
  setPassword(row.id, next);
  const s = createSession(row.id);
  res.setHeader('Set-Cookie', sessionCookie(s.token, s.maxAge, isSecure(req)));
  return { ok: true };
});

// ---------- cameras ----------

router.get('/api/cameras', () => ({ cameras: cameras.list(), zoneGrid: { cols: ZONE_COLS, rows: ZONE_ROWS } }));

router.post('/api/cameras', async ({ body }) => {
  const input = await body<CameraInput>();
  return { camera: wrapValidation(() => cameras.create(input)) };
});

router.post('/api/cameras/demo', () => {
  const used = new Set(cameras.list().map((c) => c.url));
  const scene = DEMO_SCENES.find((s) => !used.has(`demo://${s}`)) ?? DEMO_SCENES[cameras.list().length % DEMO_SCENES.length];
  const label = scene.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  return { camera: cameras.create({ name: `${label} (Demo)`, url: `demo://${scene}`, recordMode: 'always' }) };
});

router.patch('/api/cameras/:id', async ({ params, body }) => {
  const input = await body<CameraInput>();
  let result;
  try {
    result = await cameras.update(params.id, input);
  } catch (err) {
    if (err instanceof ValidationError) throw new HttpError(400, err.message);
    throw err;
  }
  if (!result) throw new HttpError(404, 'Camera not found');
  return { camera: result };
});

router.delete('/api/cameras/:id', async ({ params, query }) => {
  const ok = await cameras.remove(params.id, query.get('recordings') === '1');
  if (!ok) throw new HttpError(404, 'Camera not found');
  return { ok: true };
});

router.post('/api/cameras/reorder', async ({ body }) => {
  const { ids } = await body<{ ids: string[] }>();
  if (!Array.isArray(ids)) throw new HttpError(400, 'ids required');
  for (const [i, id] of ids.entries()) await cameras.update(id, { sort: i });
  return { cameras: cameras.list() };
});

router.get('/api/cameras/:id/snapshot', ({ req, res, params }) => {
  const w = requireWorker(params.id);
  sendFile(req, res, w.snapshotPath, { cache: 'no-store' });
});

router.get('/api/cameras/:id/timeline', ({ params, query }) => {
  requireWorker(params.id);
  const to = int(query.get('to'), Date.now());
  const from = int(query.get('from'), to - 86400_000);
  const segments = db
    .prepare('SELECT id, start, end FROM segments WHERE camera_id = ? AND end > ? AND start < ? ORDER BY start')
    .all(params.id, from, to);
  const events = db
    .prepare('SELECT * FROM events WHERE camera_id = ? AND COALESCE(end, ?) > ? AND start < ? ORDER BY start')
    .all(params.id, Date.now(), from, to);
  return { segments, events };
});

router.post('/api/cameras/:id/export', async ({ params, body }) => {
  const w = requireWorker(params.id);
  const { from, to } = await body<{ from: number; to: number }>();
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) throw new HttpError(400, 'from/to required');
  if (to - from > 2 * 3600_000) throw new HttpError(400, 'Exports are limited to 2 hours.');
  const segs = db
    .prepare('SELECT * FROM segments WHERE camera_id = ? AND end > ? AND start < ? ORDER BY start')
    .all(params.id, from, to) as unknown as SegmentRow[];
  if (!segs.length) throw new HttpError(404, 'No recordings in that range.');

  cleanupExports();
  const stamp = new Date(from).toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const name = `${w.row.name.replace(/[^\w-]+/g, '_')}_${stamp}_${Math.random().toString(36).slice(2, 8)}.mp4`;
  const list = path.join(config.tmpDir, `${name}.txt`);
  const out = path.join(config.tmpDir, name);
  fs.writeFileSync(list, segs.map((s) => `file '${segmentPath(s).replace(/'/g, "'\\''")}'`).join('\n'));
  const offset = Math.max(0, (from - segs[0].start) / 1000);
  const duration = (to - Math.max(from, segs[0].start)) / 1000;
  await new Promise<void>((resolve, reject) => {
    const p = spawn(config.ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list,
      '-ss', offset.toFixed(3), '-t', duration.toFixed(3), '-c', 'copy', '-movflags', '+faststart', '-y', out,
    ]);
    let err = '';
    p.stderr.on('data', (d: Buffer) => (err += d.toString()));
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new HttpError(500, `Export failed: ${err.slice(-300)}`))));
  }).finally(() => fs.rmSync(list, { force: true }));
  return { url: `/api/exports/${encodeURIComponent(name)}` };
});

router.get('/api/exports/:name', ({ req, res, params }) => {
  const name = path.basename(params.name);
  if (!name.endsWith('.mp4')) throw new HttpError(404, 'Not found');
  sendFile(req, res, path.join(config.tmpDir, name), { downloadName: name.replace(/_[a-z0-9]{6}\.mp4$/, '.mp4') });
});

/** Exported clips are kept for an hour so the download can be retried. */
function cleanupExports() {
  for (const f of fs.readdirSync(config.tmpDir)) {
    const full = path.join(config.tmpDir, f);
    if (Date.now() - fs.statSync(full).mtimeMs > 3600_000) fs.rmSync(full, { force: true });
  }
}

// ---------- recordings & events ----------

router.get('/api/segments/:id/video', ({ req, res, params }) => {
  const seg = db.prepare('SELECT * FROM segments WHERE id = ?').get(Number(params.id)) as unknown as SegmentRow | undefined;
  if (!seg) throw new HttpError(404, 'Recording not found');
  sendFile(req, res, segmentPath(seg), { cache: 'private, max-age=3600' });
});

router.get('/api/events', ({ query }) => {
  const where: string[] = [];
  const args: (string | number)[] = [];
  const camera = query.get('camera');
  if (camera) {
    where.push('camera_id = ?');
    args.push(camera);
  }
  const before = query.get('before');
  if (before) {
    where.push('start < ?');
    args.push(Number(before));
  }
  const after = query.get('after');
  if (after) {
    where.push('start >= ?');
    args.push(Number(after));
  }
  const limit = Math.min(200, Math.max(1, int(query.get('limit'), 60)));
  const sql = `SELECT * FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY start DESC LIMIT ${limit}`;
  const events = db.prepare(sql).all(...args) as unknown as EventRow[];
  return { events };
});

router.get('/api/events/:id/thumbnail', ({ req, res, params }) => {
  const ev = db.prepare('SELECT thumbnail FROM events WHERE id = ?').get(Number(params.id)) as { thumbnail: string | null } | undefined;
  if (!ev?.thumbnail) throw new HttpError(404, 'No thumbnail');
  sendFile(req, res, path.join(config.thumbsDir, ev.thumbnail), { cache: 'private, max-age=86400' });
});

router.delete('/api/events/:id', ({ params }) => {
  const ev = db.prepare('SELECT thumbnail FROM events WHERE id = ?').get(Number(params.id)) as { thumbnail: string | null } | undefined;
  if (!ev) throw new HttpError(404, 'Event not found');
  if (ev.thumbnail) fs.rmSync(path.join(config.thumbsDir, ev.thumbnail), { force: true });
  db.prepare('DELETE FROM events WHERE id = ?').run(Number(params.id));
  return { ok: true };
});

// ---------- UniFi Bluetooth Wi-Fi setup ----------

function bleHttpError(err: unknown): never {
  if (err instanceof BleCameraRefusedError || err instanceof BleError || err instanceof BleProtocolError) {
    throw new HttpError(400, err.message);
  }
  if (err instanceof BleTimeoutError) throw new HttpError(504, err.message);
  throw err;
}

function requireBleText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, `${label} is required.`);
  const cleaned = value.trim();
  if (cleaned.length > maxLength) throw new HttpError(400, `${label} is too long.`);
  if (/[\r\n\0]/.test(cleaned)) throw new HttpError(400, `Invalid ${label.toLowerCase()}.`);
  return cleaned;
}

router.post('/api/unifi/ble/scan', async ({ body }) => {
  const input = await body<{ timeoutMs?: unknown }>();
  const timeout = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) ? input.timeoutMs : 7000;
  try {
    return { cameras: await unifiBle.scanCameras(timeout) };
  } catch (err) {
    bleHttpError(err);
  }
});

router.post('/api/unifi/ble/networks', async ({ body }) => {
  const input = await body<{ address?: unknown }>();
  const address = requireBleText(input.address, 'Camera', 200);
  try {
    return { networks: await unifiBle.scanNetworks(address) };
  } catch (err) {
    bleHttpError(err);
  }
});

router.post('/api/unifi/ble/setup', async ({ body }) => {
  const input = await body<{
    address?: unknown;
    name?: unknown;
    ssid?: unknown;
    password?: unknown;
    recordMode?: unknown;
  }>();
  const address = requireBleText(input.address, 'Camera', 200);
  const name = requireBleText(input.name, 'Name', 80);
  if (typeof input.ssid !== 'string' || !input.ssid.trim()) throw new HttpError(400, 'Wi-Fi network name is required.');
  const ssid = input.ssid.trim();
  if (ssid.length > 64 || /[\r\n\0]/.test(ssid)) throw new HttpError(400, 'Enter a valid Wi-Fi network name.');
  if (typeof input.password !== 'string' || input.password.length > 128 || /[\r\n\0]/.test(input.password)) {
    throw new HttpError(400, 'Enter a valid Wi-Fi password.');
  }
  const password = input.password;
  if (password.length > 0 && password.length < 8) {
    throw new HttpError(400, 'Wi-Fi passwords are at least 8 characters. Leave it blank for an open network.');
  }
  const recordMode = input.recordMode === undefined ? 'always' : input.recordMode;
  if (recordMode !== 'always' && recordMode !== 'motion' && recordMode !== 'off') {
    throw new HttpError(400, 'Invalid recording mode.');
  }

  let prepared: Awaited<ReturnType<typeof unifi.prepareBleProvisioning>>;
  try {
    prepared = await unifi.prepareBleProvisioning();
  } catch (err) {
    throw new HttpError(500, err instanceof Error ? err.message : String(err));
  }

  let result: { mac: string; status: 'ok' | 'no_answer' };
  try {
    result = await unifiBle.provision(address, ssid, password, prepared.management);
  } catch (err) {
    bleHttpError(err);
  }

  const waitSeconds = Number(process.env.VIGIL_UNIFI_BLE_JOIN_TIMEOUT ?? 90);
  const joinTimeoutMs = Math.max(15, Number.isFinite(waitSeconds) ? waitSeconds : 90) * 1000;
  let session: Awaited<ReturnType<typeof unifi.waitForOnline>>;
  try {
    session = await unifi.waitForOnline(result.mac, joinTimeoutMs);
  } catch (err) {
    throw new HttpError(504, err instanceof Error ? err.message : String(err));
  }

  const rawIp = (session.ip ?? '').trim();
  const host = rawIp ? parseCameraAddress(rawIp).host.replace(/^\[|\]$/g, '').replace(/%.*$/, '') : '';
  if (!host) throw new HttpError(502, 'The camera connected to Vigil but did not report its IP address.');

  const camera = wrapValidation(() =>
    cameras.create({
      name,
      kind: 'unifi',
      unifiHost: host,
      recordMode: recordMode as 'always' | 'motion' | 'off',
      motionSensitivity: 50,
    }),
  );
  return { camera, status: result.status };
});

// ---------- system ----------

router.get('/api/unifi/status', () => ({ unifi: unifi.info() }));

router.get('/api/system', () => {
  const counts = db
    .prepare(`SELECT (SELECT COUNT(*) FROM events WHERE start > ?) AS events24h, (SELECT COUNT(*) FROM segments) AS segments`)
    .get(Date.now() - 86400_000) as { events24h: number; segments: number };
  return {
    version: config.version,
    uptime: Date.now() - startedAt,
    hostname: os.hostname(),
    platform: `${os.type()} ${os.release()} (${os.arch()})`,
    cpus: os.cpus().length,
    load: os.loadavg(),
    memory: { total: os.totalmem(), free: os.freemem(), process: process.memoryUsage().rss },
    storage: storageStats(),
    dataDir: config.dataDir,
    unifi: unifi.info(),
    ...counts,
  };
});

router.get('/api/settings', () => ({ settings: getSettings() }));

router.patch('/api/settings', async ({ body }) => {
  const patch = await body<Partial<Settings>>();
  const clean: Partial<Settings> = {};
  if (patch.retentionDays !== undefined) {
    const v = Number(patch.retentionDays);
    if (!Number.isFinite(v) || v < 1 || v > 3650) throw new HttpError(400, 'Retention must be 1–3650 days.');
    clean.retentionDays = Math.round(v);
  }
  if (patch.maxStorageGb !== undefined) {
    const v = Number(patch.maxStorageGb);
    if (!Number.isFinite(v) || v < 0) throw new HttpError(400, 'Storage cap must be 0 or more.');
    clean.maxStorageGb = v;
  }
  if (patch.motionPaddingSeconds !== undefined) {
    const v = Number(patch.motionPaddingSeconds);
    if (!Number.isFinite(v) || v < 0 || v > 300) throw new HttpError(400, 'Padding must be 0–300 seconds.');
    clean.motionPaddingSeconds = Math.round(v);
  }
  return { settings: updateSettings(clean) };
});

export type { Ctx };
