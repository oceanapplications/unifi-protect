import path from 'node:path';
import fs from 'node:fs';

const root = path.resolve(import.meta.dirname, '..');
const dataDir = path.resolve(process.env.VIGIL_DATA_DIR ?? path.join(root, 'data'));

export const config = {
  port: Number(process.env.PORT ?? 7480),
  host: process.env.HOST ?? '0.0.0.0',
  ffmpeg: process.env.FFMPEG_PATH ?? 'ffmpeg',
  ffprobe: process.env.FFPROBE_PATH ?? 'ffprobe',
  dataDir,
  dbPath: path.join(dataDir, 'vigil.db'),
  recordingsDir: path.join(dataDir, 'recordings'),
  snapshotsDir: path.join(dataDir, 'snapshots'),
  thumbsDir: path.join(dataDir, 'thumbs'),
  tmpDir: path.join(dataDir, 'tmp'),
  webDist: path.join(root, 'web', 'dist'),
  /** Length of each recording file in seconds. */
  segmentSeconds: Number(process.env.VIGIL_SEGMENT_SECONDS ?? 60),
  /** UniFi Protect direct adoption: management WSS port cameras connect to. */
  unifiMgmtPort: Number(process.env.VIGIL_UNIFI_MGMT_PORT ?? 7442),
  /** TCP port cameras push extended-FLV video to. */
  unifiPushPort: Number(process.env.VIGIL_UNIFI_PUSH_PORT ?? 17550),
  /** Address cameras should use to reach Vigil; auto-detected when empty. */
  unifiAdvertiseHost: (process.env.VIGIL_UNIFI_ADVERTISE_HOST ?? '').trim(),
  unifiStatePath: path.join(dataDir, 'unifi.json'),
  version: '0.1.0',
};

for (const dir of [config.dataDir, config.recordingsDir, config.snapshotsDir, config.thumbsDir, config.tmpDir]) {
  fs.mkdirSync(dir, { recursive: true });
}
