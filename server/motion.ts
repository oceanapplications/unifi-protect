/**
 * Frame-differencing motion detector operating on small grayscale frames.
 *
 * Each frame is compared with a slowly-adapting background model. Pixels that
 * differ by more than a fixed threshold count as "changed"; when the share of
 * changed pixels inside the active zones exceeds a sensitivity-derived ratio
 * for a few consecutive frames, motion starts. It ends after a quiet period.
 */

export const MOTION_WIDTH = 96;
export const MOTION_HEIGHT = 54;
export const MOTION_FPS = 5;
export const ZONE_COLS = 16;
export const ZONE_ROWS = 9;

const PIXEL_THRESHOLD = 22;
const START_FRAMES = 2;
const END_QUIET_MS = 6000;
const BACKGROUND_ALPHA = 0.08;

export interface MotionCallbacks {
  onStart: (score: number) => void;
  onUpdate: (score: number) => void;
  onEnd: () => void;
}

export class MotionDetector {
  private background: Float32Array | null = null;
  private mask: Uint8Array;
  private maskCount: number;
  private ratioThreshold = 0.01;
  private hits = 0;
  private active = false;
  private lastMotionAt = 0;
  private warmup = MOTION_FPS * 2;
  /** Latest score (changed-pixel ratio in zones, 0..1) for the UI meter. */
  score = 0;

  private cb: MotionCallbacks;

  constructor(cb: MotionCallbacks, sensitivity: number, zones: string | null) {
    this.cb = cb;
    this.mask = new Uint8Array(MOTION_WIDTH * MOTION_HEIGHT);
    this.maskCount = 0;
    this.configure(sensitivity, zones);
  }

  get isActive() {
    return this.active;
  }

  /** sensitivity 0..100; zones is a ZONE_COLS*ZONE_ROWS string of '1'/'0' (null = everywhere). */
  configure(sensitivity: number, zones: string | null) {
    const s = Math.min(100, Math.max(0, sensitivity));
    // 0 → 8% of the zone must change, 100 → 0.15%.
    this.ratioThreshold = 0.08 * Math.pow(0.0015 / 0.08, s / 100);
    const valid = zones && zones.length === ZONE_COLS * ZONE_ROWS && zones.includes('1');
    this.maskCount = 0;
    for (let y = 0; y < MOTION_HEIGHT; y++) {
      const zr = Math.min(ZONE_ROWS - 1, Math.floor((y * ZONE_ROWS) / MOTION_HEIGHT));
      for (let x = 0; x < MOTION_WIDTH; x++) {
        const zc = Math.min(ZONE_COLS - 1, Math.floor((x * ZONE_COLS) / MOTION_WIDTH));
        const on = valid ? zones[zr * ZONE_COLS + zc] === '1' : true;
        this.mask[y * MOTION_WIDTH + x] = on ? 1 : 0;
        if (on) this.maskCount++;
      }
    }
  }

  push(frame: Buffer, now = Date.now()) {
    const n = MOTION_WIDTH * MOTION_HEIGHT;
    if (!this.background) {
      this.background = new Float32Array(n);
      for (let i = 0; i < n; i++) this.background[i] = frame[i];
      return;
    }
    const bg = this.background;
    let changed = 0;
    for (let i = 0; i < n; i++) {
      const v = frame[i];
      const d = Math.abs(v - bg[i]);
      if (d > PIXEL_THRESHOLD && this.mask[i]) changed++;
      // Adapt slower where motion is present so moving objects don't burn in.
      bg[i] += (v - bg[i]) * (d > PIXEL_THRESHOLD ? BACKGROUND_ALPHA / 4 : BACKGROUND_ALPHA);
    }
    if (this.warmup > 0) {
      this.warmup--;
      return;
    }
    const ratio = this.maskCount ? changed / this.maskCount : 0;
    this.score = ratio;
    // Huge global changes are usually lighting (IR switch, clouds); ignore them.
    const triggered = ratio >= this.ratioThreshold && ratio < 0.85;

    if (triggered) {
      this.hits++;
      this.lastMotionAt = now;
      if (!this.active && this.hits >= START_FRAMES) {
        this.active = true;
        this.cb.onStart(ratio);
      } else if (this.active) {
        this.cb.onUpdate(ratio);
      }
    } else {
      this.hits = 0;
      if (this.active && now - this.lastMotionAt > END_QUIET_MS) {
        this.active = false;
        this.cb.onEnd();
      }
    }
  }

  /** Force-close an active event (e.g. when the stream stops). */
  stop() {
    if (this.active) {
      this.active = false;
      this.cb.onEnd();
    }
    this.background = null;
    this.hits = 0;
    this.warmup = MOTION_FPS * 2;
  }
}
