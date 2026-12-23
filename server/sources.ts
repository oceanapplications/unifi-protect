/**
 * Builds ffmpeg input arguments for a camera URL.
 *
 * Supported sources:
 *   rtsp:// rtsps://      IP cameras (most brands)
 *   rtmp:// http(s)://    streams, HLS playlists, MJPEG endpoints (enable transcode for MJPEG)
 *   /path/to/file.mp4     a local video file, looped (handy for testing)
 *   demo://<scene>        a synthetic camera rendered by ffmpeg, no hardware needed
 *   unifi://<host>        a UniFi Protect camera adopted directly (FLV arrives via the push receiver)
 */

export const DEMO_SCENES = ['front-door', 'driveway', 'backyard', 'garage'] as const;

interface DemoScene {
  sky: [string, string];
  ground: string;
  /** Static scenery blocks: x, y, w, h, color */
  blocks: [number, number, number, number, string][];
  /** Moving subject: cycle length (s), active window start/end (s), y, w, h, speed (px/s), color */
  subject: { cycle: number; from: number; to: number; y: number; w: number; h: number; speed: number; color: string };
}

const scenes: Record<string, DemoScene> = {
  'front-door': {
    sky: ['0x1d2733', '0x4f6072'],
    ground: '0x343a2c',
    blocks: [
      [560, 90, 300, 330, '0x5a4636'],
      [660, 220, 90, 200, '0x2b211b'],
      [80, 330, 150, 90, '0x2f3d2a'],
    ],
    subject: { cycle: 45, from: 8, to: 20, y: 270, w: 56, h: 150, speed: 70, color: '0xd29b62' },
  },
  driveway: {
    sky: ['0x18212b', '0x3d4d5e'],
    ground: '0x3b3b3b',
    blocks: [
      [0, 250, 960, 30, '0x56565a'],
      [700, 120, 220, 160, '0x45392e'],
    ],
    subject: { cycle: 70, from: 20, to: 30, y: 330, w: 190, h: 90, speed: 120, color: '0x9a2f2f' },
  },
  backyard: {
    sky: ['0x22303f', '0x56677a'],
    ground: '0x2d3a2a',
    blocks: [
      [40, 160, 120, 260, '0x24301f'],
      [760, 200, 160, 220, '0x24301f'],
      [380, 360, 220, 30, '0x6b5440'],
    ],
    subject: { cycle: 60, from: 35, to: 47, y: 360, w: 70, h: 50, speed: 90, color: '0xc9c3b6' },
  },
  garage: {
    sky: ['0x262626', '0x3a3a3a'],
    ground: '0x4a4744',
    blocks: [
      [80, 60, 380, 300, '0x5c5f63'],
      [520, 140, 140, 220, '0x2f3133'],
      [700, 220, 200, 140, '0x6d5a3f'],
    ],
    subject: { cycle: 90, from: 50, to: 58, y: 250, w: 50, h: 140, speed: 110, color: '0x5d7fb0' },
  },
};

export function demoSceneFilter(name: string): string {
  const s = scenes[name] ?? scenes['front-door'];
  const parts = [
    `gradients=s=960x540:r=15:c0=${s.sky[0]}:c1=${s.sky[1]}:x0=0:y0=0:x1=0:y1=420:speed=0`,
    `drawbox=x=0:y=420:w=960:h=120:color=${s.ground}:t=fill`,
    ...s.blocks.map(([x, y, w, h, c]) => `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=${c}:t=fill`),
  ];
  const m = s.subject;
  const phase = `mod(t,${m.cycle})`;
  const x = `if(between(${phase},${m.from},${m.to}),(${phase}-${m.from})*${m.speed},-1000)`;
  // drawbox only evaluates position once, so the moving subject is an overlaid
  // solid-colour source whose position is re-evaluated every frame.
  return (
    `${parts.join(',')}[bg];` +
    `color=c=${m.color}:s=${m.w}x${m.h}:r=15[subject];` +
    `[bg][subject]overlay=x='${x}':y=${m.y}:eval=frame,noise=alls=4:allf=t[out0]`
  );
}

export function isDemo(url: string) {
  return url.startsWith('demo://');
}

export function isUnifi(url: string) {
  return url.startsWith('unifi://');
}

/** Input arguments for reading the raw source. */
export function sourceInputArgs(url: string): string[] {
  if (isUnifi(url)) {
    return ['-f', 'flv', '-analyzeduration', '2000000', '-probesize', '2000000', '-i', 'pipe:0'];
  }
  if (isDemo(url)) {
    return ['-re', '-f', 'lavfi', '-i', demoSceneFilter(url.slice('demo://'.length))];
  }
  if (/^rtsps?:\/\//i.test(url)) {
    return ['-rtsp_transport', 'tcp', '-timeout', '10000000', '-fflags', '+genpts+discardcorrupt', '-i', url];
  }
  if (/^(https?|rtmp):\/\//i.test(url)) {
    return ['-fflags', '+genpts+discardcorrupt', '-rw_timeout', '10000000', '-i', url];
  }
  // Local file: loop forever in real time.
  return ['-re', '-stream_loop', '-1', '-i', url.replace(/^file:\/\//, '')];
}

/** Whether the stream must be re-encoded to H.264 before use. */
export function needsTranscode(url: string, transcode: boolean) {
  if (isUnifi(url)) return false; // camera is always asked for native H.264
  return transcode || isDemo(url);
}

/** Args for a pre-process that re-encodes any source to H.264 MPEG-TS on stdout. */
export function transcodeArgs(url: string): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    ...sourceInputArgs(url),
    '-map',
    '0:v:0',
    '-an',
    '-vf',
    "scale='min(1920,iw)':-2,format=yuv420p",
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-tune',
    'zerolatency',
    '-g',
    '30',
    '-crf',
    '26',
    '-maxrate',
    '3M',
    '-bufsize',
    '6M',
    '-f',
    'mpegts',
    'pipe:1',
  ];
}

/** Hide credentials embedded in a URL for display. */
export function redactUrl(url: string): string {
  return url.replace(/^([a-z]+:\/\/)([^@/]+)@/i, (_m, scheme: string, creds: string) => {
    const user = creds.split(':')[0];
    return `${scheme}${user}:••••@`;
  });
}
