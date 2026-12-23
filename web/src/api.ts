export type RecordMode = 'always' | 'motion' | 'off';
export type CameraState = 'disabled' | 'connecting' | 'online' | 'offline';

export interface CameraStatus {
  state: CameraState;
  error: string | null;
  since: number;
  width: number;
  height: number;
  mime: string | null;
  fps: number;
  bitrate: number;
  viewers: number;
  motion: boolean;
  recording: boolean;
}

export interface Camera {
  id: string;
  name: string;
  url: string;
  displayUrl: string;
  kind?: 'stream' | 'unifi';
  unifi?: { host: string; username: string; passwordSet: boolean };
  enabled: boolean;
  recordMode: RecordMode;
  motionSensitivity: number;
  motionZones: string | null;
  transcode: boolean;
  sort: number;
  status: CameraStatus;
}

export interface BleCameraInfo {
  id: string;
  name: string;
  model: string | null;
  mac: string | null;
  rssi: number | null;
}

export interface BleWifiNetwork {
  ssid: string;
  signal: number | null;
  encryption: string | null;
}

export interface EventItem {
  id: number;
  camera_id: string;
  type: string;
  start: number;
  end: number | null;
  score: number;
  thumbnail: string | null;
}

export interface Segment {
  id: number;
  start: number;
  end: number;
}

export interface Settings {
  retentionDays: number;
  maxStorageGb: number;
  motionPaddingSeconds: number;
}

export interface SystemInfo {
  version: string;
  uptime: number;
  hostname: string;
  platform: string;
  cpus: number;
  load: number[];
  memory: { total: number; free: number; process: number };
  storage: {
    used: number;
    diskTotal: number;
    diskFree: number;
    oldest: number | null;
    perCamera: { cameraId: string; bytes: number; oldest: number; segments: number }[];
  };
  dataDir: string;
  events24h: number;
  segments: number;
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(path, {
    method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
    headers: opts.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/auth/')) window.dispatchEvent(new Event('vigil:unauthorized'));
    throw new ApiError(res.status, (data as { error?: string }).error ?? res.statusText);
  }
  return data as T;
}

export function wsUrl(path: string) {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}${path}`;
}
