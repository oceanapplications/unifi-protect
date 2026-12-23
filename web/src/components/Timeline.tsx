import { useEffect, useMemo, useRef, useState, type PointerEvent, type WheelEvent } from 'react';
import type { EventItem } from '../api';
import { formatDate, formatTime, isSameDay } from '../format';

export interface Range {
  start: number;
  end: number;
}

interface Props {
  from: number;
  to: number;
  now: number;
  ranges: Range[];
  events: EventItem[];
  /** Playback position, or null when watching live. */
  cursor: number | null;
  onSeek: (t: number) => void;
  onWindowChange: (from: number, to: number) => void;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const STEPS = [MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, 24 * HOUR];
export const MIN_SPAN = 5 * MIN;
export const MAX_SPAN = 7 * 24 * HOUR;

export function Timeline({ from, to, now, ranges, events, cursor, onSeek, onWindowChange }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(800);
  const [hover, setHover] = useState<number | null>(null);
  const drag = useRef<{ x: number; from: number; to: number; moved: boolean } | null>(null);

  useEffect(() => {
    const el = ref.current!;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth || 800));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const span = to - from;
  const pxPerMs = width / span;
  const x = (t: number) => (t - from) * pxPerMs;

  const ticks = useMemo(() => {
    const step = STEPS.find((s) => s * pxPerMs >= 90) ?? 24 * HOUR;
    const tzOffset = new Date(from).getTimezoneOffset() * MIN;
    const first = Math.ceil((from - tzOffset) / step) * step + tzOffset;
    const out: { t: number; label: string; major: boolean }[] = [];
    for (let t = first; t <= to; t += step) {
      const d = new Date(t);
      const midnight = d.getHours() === 0 && d.getMinutes() === 0;
      out.push({ t, label: midnight ? formatDate(t) : formatTime(t, false), major: midnight });
    }
    return out;
  }, [from, to, pxPerMs]);

  const timeAt = (clientX: number) => {
    const rect = ref.current!.getBoundingClientRect();
    return from + (clientX - rect.left) / pxPerMs;
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, from, to, moved: false };
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    setHover(timeAt(e.clientX));
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    if (Math.abs(dx) > 3) d.moved = true;
    if (d.moved) {
      const shift = -dx / pxPerMs;
      onWindowChange(d.from + shift, d.to + shift);
    }
  };
  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    drag.current = null;
    if (d && !d.moved) onSeek(Math.min(now, timeAt(e.clientX)));
  };
  const onWheel = (e: WheelEvent<HTMLDivElement>) => {
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      const shift = e.deltaX / pxPerMs;
      onWindowChange(from + shift, to + shift);
      return;
    }
    const anchor = timeAt(e.clientX);
    const factor = Math.pow(1.0015, e.deltaY);
    const nextSpan = Math.min(MAX_SPAN, Math.max(MIN_SPAN, span * factor));
    const ratio = (anchor - from) / span;
    onWindowChange(anchor - ratio * nextSpan, anchor + (1 - ratio) * nextSpan);
  };

  const playhead = cursor ?? now;
  const visibleRanges = ranges.filter((r) => r.end > from && r.start < to);
  const visibleEvents = events.filter((ev) => (ev.end ?? now) > from && ev.start < to);

  return (
    <div
      ref={ref}
      className="timeline"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerLeave={() => setHover(null)}
      onWheel={onWheel}
    >
      <div className="tl-ruler">
        {ticks.map((tk) => (
          <div key={tk.t} className={`tl-tick${tk.major ? ' major' : ''}`} style={{ left: x(tk.t) }}>
            <span>{tk.label}</span>
          </div>
        ))}
      </div>
      <div className="tl-track">
        {visibleRanges.map((r) => (
          <div
            key={r.start}
            className="tl-range"
            style={{ left: Math.max(0, x(r.start)), width: Math.max(1, x(Math.min(r.end, to)) - Math.max(0, x(r.start))) }}
          />
        ))}
        {visibleEvents.map((ev) => (
          <div
            key={ev.id}
            className={`tl-event${ev.end === null ? ' active' : ''}`}
            style={{ left: x(ev.start), width: Math.max(3, x(ev.end ?? now) - x(ev.start)) }}
            title={`Motion · ${formatTime(ev.start)}`}
          />
        ))}
        {now < to && <div className="tl-future" style={{ left: x(now), width: x(to) - x(now) }} />}
      </div>
      {hover !== null && hover <= now && (
        <div className="tl-hover" style={{ left: x(hover) }}>
          <span>{isSameDay(hover, now) ? formatTime(hover) : `${formatDate(hover)} ${formatTime(hover)}`}</span>
        </div>
      )}
      {playhead >= from && playhead <= to && (
        <div className={`tl-playhead${cursor === null ? ' live' : ''}`} style={{ left: x(playhead) }} />
      )}
    </div>
  );
}

/** Merge recording segments into continuous ranges (gaps under 3s are bridged). */
export function mergeRanges(segments: Range[]): Range[] {
  const out: Range[] = [];
  for (const s of segments) {
    const last = out[out.length - 1];
    if (last && s.start - last.end < 3000) last.end = Math.max(last.end, s.end);
    else out.push({ start: s.start, end: s.end });
  }
  return out;
}
