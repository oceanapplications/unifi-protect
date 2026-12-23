import { DatabaseSync } from 'node:sqlite';
import { config } from './config.ts';

export const db = new DatabaseSync(config.dbPath);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS cameras (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    record_mode TEXT NOT NULL DEFAULT 'always',
    motion_sensitivity INTEGER NOT NULL DEFAULT 50,
    motion_zones TEXT,
    transcode INTEGER NOT NULL DEFAULT 0,
    sort INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS segments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    camera_id TEXT NOT NULL,
    start INTEGER NOT NULL,
    end INTEGER NOT NULL,
    file TEXT NOT NULL,
    size INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS segments_camera_start ON segments(camera_id, start);
  CREATE INDEX IF NOT EXISTS segments_start ON segments(start);

  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    camera_id TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'motion',
    start INTEGER NOT NULL,
    end INTEGER,
    score REAL NOT NULL DEFAULT 0,
    thumbnail TEXT
  );
  CREATE INDEX IF NOT EXISTS events_camera_start ON events(camera_id, start);
  CREATE INDEX IF NOT EXISTS events_start ON events(start);

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

// Additive migrations for databases created by earlier versions.
const cameraColumns = new Set((db.prepare('PRAGMA table_info(cameras)').all() as { name: string }[]).map((c) => c.name));
for (const [name, decl] of [
  ['unifi_host', 'TEXT'],
  ['unifi_username', 'TEXT'],
  ['unifi_password', 'TEXT'],
] as const) {
  if (!cameraColumns.has(name)) db.exec(`ALTER TABLE cameras ADD COLUMN ${name} ${decl}`);
}

// Events left open by an unclean shutdown get closed at their start time.
db.exec(`UPDATE events SET end = start WHERE end IS NULL`);

export type RecordMode = 'always' | 'motion' | 'off';

export interface CameraRow {
  id: string;
  name: string;
  url: string;
  enabled: number;
  record_mode: RecordMode;
  motion_sensitivity: number;
  motion_zones: string | null;
  transcode: number;
  sort: number;
  created_at: number;
  unifi_host: string | null;
  unifi_username: string | null;
  unifi_password: string | null;
}

export interface SegmentRow {
  id: number;
  camera_id: string;
  start: number;
  end: number;
  file: string;
  size: number;
}

export interface EventRow {
  id: number;
  camera_id: string;
  type: string;
  start: number;
  end: number | null;
  score: number;
  thumbnail: string | null;
}

export interface Settings {
  retentionDays: number;
  maxStorageGb: number;
  motionPaddingSeconds: number;
}

const defaultSettings: Settings = {
  retentionDays: 14,
  maxStorageGb: 0, // 0 = no cap besides keeping 2 GB of free disk space
  motionPaddingSeconds: 10,
};

export function getSettings(): Settings {
  const rows = db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
  const out: Settings = { ...defaultSettings };
  for (const { key, value } of rows) {
    if (key in out) (out as unknown as Record<string, unknown>)[key] = JSON.parse(value);
  }
  return out;
}

export function updateSettings(patch: Partial<Settings>): Settings {
  const stmt = db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const [key, value] of Object.entries(patch)) {
    if (key in defaultSettings && value !== undefined) stmt.run(key, JSON.stringify(value));
  }
  return getSettings();
}
