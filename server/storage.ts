import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { config } from './config.ts';
import { db, getSettings, type SegmentRow, type CameraRow } from './db.ts';

const execFileAsync = promisify(execFile);

export function cameraRecordingDir(cameraId: string) {
  const dir = path.join(config.recordingsDir, cameraId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function segmentPath(seg: Pick<SegmentRow, 'file'>) {
  return path.join(config.recordingsDir, seg.file);
}

export function insertSegment(cameraId: string, start: number, end: number, fileName: string) {
  const rel = `${cameraId}/${fileName}`;
  let size = 0;
  try {
    size = fs.statSync(path.join(config.recordingsDir, rel)).size;
  } catch {
    return;
  }
  if (size === 0 || end <= start) {
    fs.rmSync(path.join(config.recordingsDir, rel), { force: true });
    return;
  }
  db.prepare('INSERT INTO segments(camera_id, start, end, file, size) VALUES (?, ?, ?, ?, ?)').run(
    cameraId,
    Math.round(start),
    Math.round(end),
    rel,
    size,
  );
}

async function probeDuration(file: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(config.ffprobe, [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=nw=1:nk=1',
      file,
    ]);
    const d = parseFloat(stdout.trim());
    return Number.isFinite(d) && d > 0 ? d : null;
  } catch {
    return null;
  }
}

/**
 * Index recording files that exist on disk but not in the database (e.g. the last
 * segment of an ffmpeg process that crashed). Unreadable files are removed.
 * `isActive` reports files that are still being written.
 */
export async function reconcileOrphans(cameraId: string, isActive: (name: string) => boolean = () => false) {
  const dir = cameraRecordingDir(cameraId);
  const known = new Set(
    (db.prepare('SELECT file FROM segments WHERE camera_id = ?').all(cameraId) as { file: string }[]).map((r) => r.file),
  );
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.mp4') || isActive(name) || known.has(`${cameraId}/${name}`)) continue;
    const full = path.join(dir, name);
    const duration = await probeDuration(full);
    if (!duration) {
      fs.rmSync(full, { force: true });
      continue;
    }
    const mtime = fs.statSync(full).mtimeMs;
    insertSegment(cameraId, mtime - duration * 1000, mtime, name);
  }
}

export function deleteSegments(rows: SegmentRow[]) {
  const del = db.prepare('DELETE FROM segments WHERE id = ?');
  for (const row of rows) {
    fs.rmSync(segmentPath(row), { force: true });
    del.run(row.id);
  }
}

export function deleteCameraData(cameraId: string) {
  db.prepare('DELETE FROM segments WHERE camera_id = ?').run(cameraId);
  const thumbs = db.prepare('SELECT thumbnail FROM events WHERE camera_id = ? AND thumbnail IS NOT NULL').all(cameraId) as {
    thumbnail: string;
  }[];
  for (const t of thumbs) fs.rmSync(path.join(config.thumbsDir, t.thumbnail), { force: true });
  db.prepare('DELETE FROM events WHERE camera_id = ?').run(cameraId);
  fs.rmSync(path.join(config.recordingsDir, cameraId), { recursive: true, force: true });
  fs.rmSync(path.join(config.snapshotsDir, `${cameraId}.jpg`), { force: true });
}

export function storageStats() {
  const used = (db.prepare('SELECT COALESCE(SUM(size), 0) AS s FROM segments').get() as { s: number }).s;
  const perCamera = db
    .prepare('SELECT camera_id AS cameraId, SUM(size) AS bytes, MIN(start) AS oldest, COUNT(*) AS segments FROM segments GROUP BY camera_id')
    .all() as { cameraId: string; bytes: number; oldest: number; segments: number }[];
  let diskTotal = 0;
  let diskFree = 0;
  try {
    const s = fs.statfsSync(config.recordingsDir);
    diskTotal = s.blocks * s.bsize;
    diskFree = s.bavail * s.bsize;
  } catch {
    /* unsupported platform */
  }
  const oldest = (db.prepare('SELECT MIN(start) AS m FROM segments').get() as { m: number | null }).m;
  return { used, diskTotal, diskFree, oldest, perCamera };
}

const MIN_FREE_BYTES = 2 * 1024 ** 3;

/** Enforce retention: age, total size cap, free disk space, and motion-only recording. */
export function runRetention(cameras: CameraRow[], activeFiles: Set<string>) {
  const settings = getSettings();
  const now = Date.now();

  // 1. Age.
  const cutoff = now - settings.retentionDays * 86400_000;
  deleteSegments(db.prepare('SELECT * FROM segments WHERE end < ?').all(cutoff) as unknown as SegmentRow[]);
  const oldEvents = db.prepare('SELECT id, thumbnail FROM events WHERE start < ?').all(cutoff) as {
    id: number;
    thumbnail: string | null;
  }[];
  for (const e of oldEvents) {
    if (e.thumbnail) fs.rmSync(path.join(config.thumbsDir, e.thumbnail), { force: true });
  }
  db.prepare('DELETE FROM events WHERE start < ?').run(cutoff);

  // 2. Motion-only cameras: drop segments that don't overlap any (padded) event.
  const pad = settings.motionPaddingSeconds * 1000;
  for (const cam of cameras) {
    if (cam.record_mode !== 'motion') continue;
    const candidates = db
      .prepare(
        `SELECT s.* FROM segments s WHERE s.camera_id = ? AND s.end < ? AND NOT EXISTS (
           SELECT 1 FROM events e WHERE e.camera_id = s.camera_id
             AND e.start - ? < s.end AND COALESCE(e.end, ?) + ? > s.start)`,
      )
      .all(cam.id, now - 120_000, pad, now, pad) as unknown as SegmentRow[];
    deleteSegments(candidates.filter((s) => !activeFiles.has(s.file)));
  }

  // 3. Size cap and free-space floor: delete oldest first.
  const capBytes = settings.maxStorageGb > 0 ? settings.maxStorageGb * 1024 ** 3 : Infinity;
  for (let guard = 0; guard < 100; guard++) {
    const stats = storageStats();
    const overCap = stats.used > capBytes;
    const lowDisk = stats.diskTotal > 0 && stats.diskFree < MIN_FREE_BYTES;
    if (!overCap && !lowDisk) break;
    const batch = db.prepare('SELECT * FROM segments ORDER BY start ASC LIMIT 20').all() as unknown as SegmentRow[];
    if (!batch.length) break;
    deleteSegments(batch);
  }
}
