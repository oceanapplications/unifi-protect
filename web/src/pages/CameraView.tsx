import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Calendar,
  Camera as CameraIcon,
  ChevronLeft,
  Download,
  Expand,
  Pause,
  Play,
  Radio,
  Rewind,
  FastForward,
  SkipBack,
  SkipForward,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { api, type EventItem, type Segment } from '../api';
import { LivePlayer } from '../components/LivePlayer';
import { MAX_SPAN, MIN_SPAN, Timeline, mergeRanges } from '../components/Timeline';
import { Field, Modal, StatusPill } from '../components/ui';
import { dayLabel, formatDuration, formatTime, startOfDay, toLocalInput } from '../format';
import { Link, navigate, useLocation } from '../router';
import { useCamera, useNow, useStore } from '../store';

const MIN = 60_000;
const SPEEDS = [0.5, 1, 2, 4, 8, 16];

interface Timeline {
  segments: Segment[];
  events: EventItem[];
}

export function CameraView({ cameraId }: { cameraId: string }) {
  const camera = useCamera(cameraId);
  const { cameras, loaded, onEvent } = useStore();
  const { search } = useLocation();
  const now = useNow(1000);

  const initialT = search.get('t') ? Number(search.get('t')) : null;
  /** Playback position in wall-clock ms; null means live. */
  const [cursor, setCursor] = useState<number | null>(initialT);
  const [win, setWin] = useState(() => {
    const center = initialT ?? Date.now();
    return initialT ? { from: center - 30 * MIN, to: center + 30 * MIN } : { from: center - 55 * MIN, to: center + 5 * MIN };
  });
  const [data, setData] = useState<Timeline>({ segments: [], events: [] });
  const [recent, setRecent] = useState<EventItem[]>([]);
  const [playing, setPlaying] = useState(true);
  const [rate, setRate] = useState(1);
  const [notice, setNotice] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [seekTarget, setSeekTarget] = useState<{ t: number; n: number } | null>(initialT ? { t: initialT, n: 0 } : null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const segRef = useRef<Segment | null>(null);
  const rateRef = useRef(rate);
  rateRef.current = rate;

  const span = win.to - win.from;

  // ----- data loading -----
  const fetchFrom = Math.floor((win.from - span / 2) / MIN) * MIN;
  const fetchTo = Math.ceil((win.to + span / 2) / MIN) * MIN;
  const load = useCallback(async () => {
    const res = await api<Timeline>(`/api/cameras/${cameraId}/timeline?from=${fetchFrom}&to=${fetchTo}`);
    setData(res);
  }, [cameraId, fetchFrom, fetchTo]);

  useEffect(() => {
    const t = setTimeout(() => void load().catch(() => {}), 150);
    const i = setInterval(() => void load().catch(() => {}), 15_000);
    return () => {
      clearTimeout(t);
      clearInterval(i);
    };
  }, [load]);

  useEffect(() => {
    void api<{ events: EventItem[] }>(`/api/events?camera=${cameraId}&limit=100`).then((r) => setRecent(r.events));
    return onEvent((ev) => {
      if (ev.camera_id !== cameraId) return;
      const merge = (list: EventItem[]) => {
        const i = list.findIndex((e) => e.id === ev.id);
        return i >= 0 ? list.map((e) => (e.id === ev.id ? ev : e)) : [ev, ...list];
      };
      setRecent(merge);
      setData((d) => ({ ...d, events: merge(d.events).sort((a, b) => a.start - b.start) }));
    });
  }, [cameraId, onEvent]);

  // Keep the visible window following the live edge or the playhead.
  useEffect(() => {
    const head = cursor ?? now;
    if (head > win.to - span * 0.04 && !(cursor !== null && head > now)) {
      setWin({ from: head - span * 0.9, to: head + span * 0.1 });
    }
  }, [now, cursor]); // eslint-disable-line react-hooks/exhaustive-deps

  const ranges = useMemo(() => mergeRanges(data.segments), [data.segments]);

  // ----- playback -----
  const goLive = useCallback(() => {
    segRef.current = null;
    setCursor(null);
    setSeekTarget(null);
    setNotice(null);
    setPlaying(true);
    setWin((w) => ({ from: Date.now() - (w.to - w.from) * 0.9, to: Date.now() + (w.to - w.from) * 0.1 }));
  }, []);

  const seek = useCallback(
    (t: number) => {
      if (t > Date.now() - 4000) return goLive();
      setCursor(t);
      setPlaying(true);
      setSeekTarget({ t, n: Math.random() });
    },
    [goLive],
  );

  const loadSegmentAt = useCallback(
    async (t: number, preferNextAfter?: Segment) => {
      const res = await api<Timeline>(`/api/cameras/${cameraId}/timeline?from=${t - 2 * MIN}&to=${t + 6 * 3600_000}`);
      const segs = res.segments.filter((s) => !preferNextAfter || (s.id !== preferNextAfter.id && s.start >= preferNextAfter.start));
      const seg = segs.find((s) => s.start <= t && t < s.end) ?? segs.find((s) => s.start > t);
      const video = videoRef.current;
      if (!video) return;
      if (!seg) {
        if (Date.now() - t < 3 * MIN) return goLive();
        segRef.current = null;
        video.removeAttribute('src');
        video.load();
        setNotice('No recording at this time.');
        setPlaying(false);
        return;
      }
      setNotice(seg.start > t + 5000 && !preferNextAfter ? `No recording here — skipped to ${formatTime(seg.start)}` : null);
      const offset = Math.max(0, (t - seg.start) / 1000);
      if (segRef.current?.id === seg.id && video.readyState >= 1) {
        video.currentTime = offset;
      } else {
        segRef.current = seg;
        video.src = `/api/segments/${seg.id}/video`;
        video.addEventListener(
          'loadedmetadata',
          () => {
            video.currentTime = Math.min(offset, Math.max(0, video.duration - 0.1));
            video.playbackRate = rateRef.current;
          },
          { once: true },
        );
      }
      video.playbackRate = rateRef.current;
      video.play().catch(() => setPlaying(false));
    },
    [cameraId, goLive],
  );

  useEffect(() => {
    if (seekTarget && cursor !== null) void loadSegmentAt(seekTarget.t);
  }, [seekTarget]); // eslint-disable-line react-hooks/exhaustive-deps

  const onTimeUpdate = () => {
    const seg = segRef.current;
    const v = videoRef.current;
    if (!seg || !v) return;
    setCursor(seg.start + v.currentTime * 1000);
  };

  const onEnded = () => {
    const seg = segRef.current;
    if (seg) void loadSegmentAt(seg.end - 500, seg);
  };

  useEffect(() => {
    const v = videoRef.current;
    if (v) v.playbackRate = rate;
  }, [rate]);

  const togglePlay = () => {
    if (cursor === null) {
      // Pausing live freezes the current moment in playback.
      seek(Date.now() - 5000);
      return;
    }
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      void v.play();
      setPlaying(true);
    } else {
      v.pause();
      setPlaying(false);
    }
  };

  const skip = (sec: number) => seek((cursor ?? Date.now()) + sec * 1000);

  const allEvents = useMemo(() => {
    const map = new Map<number, EventItem>();
    for (const e of [...data.events, ...recent]) map.set(e.id, e);
    return [...map.values()].sort((a, b) => a.start - b.start);
  }, [data.events, recent]);

  const prevEvent = () => {
    const head = cursor ?? Date.now();
    const ev = [...allEvents].reverse().find((e) => e.start < head - 3000);
    if (ev) seek(ev.start - 2000);
  };
  const nextEvent = () => {
    if (cursor === null) return;
    const ev = allEvents.find((e) => e.start - 2000 > cursor + 1000);
    if (ev) seek(ev.start - 2000);
  };

  const zoom = (factor: number) => {
    const head = cursor ?? Date.now();
    const next = Math.min(MAX_SPAN, Math.max(MIN_SPAN, span * factor));
    const ratio = Math.min(1, Math.max(0, (head - win.from) / span));
    setWin({ from: head - ratio * next, to: head + (1 - ratio) * next });
  };

  const pickDay = (value: string) => {
    if (!value) return;
    const [y, m, d] = value.split('-').map(Number);
    const day = new Date(y, m - 1, d).getTime();
    setWin({ from: day, to: day + 24 * 3600_000 });
  };

  const snapshot = () => {
    const video = stageRef.current?.querySelector('video');
    if (!video || !video.videoWidth) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d')!.drawImage(video, 0, 0);
    const a = document.createElement('a');
    const t = cursor ?? Date.now();
    a.download = `${camera?.name ?? 'camera'}_${toLocalInput(t).replace(/[:T]/g, '-')}.png`;
    a.href = canvas.toDataURL('image/png');
    a.click();
  };

  if (!camera) {
    return (
      <div className="page">
        <div className="empty-state">{loaded ? <>Camera not found. <Link to="/">Back to Live View</Link></> : <span className="spinner" />}</div>
      </div>
    );
  }

  const head = cursor ?? now;
  const activeEvent = cursor !== null ? allEvents.find((e) => e.start - 2000 <= cursor && cursor <= (e.end ?? now)) : undefined;

  return (
    <div className="page camera-page">
      <header className="page-head compact">
        <div className="head-title">
          <Link to="/" className="icon-btn" aria-label="Back">
            <ChevronLeft size={20} />
          </Link>
          <select
            className="camera-select"
            value={camera.id}
            onChange={(e) => navigate(`/camera/${e.target.value}${cursor !== null ? `?t=${Math.round(cursor)}` : ''}`)}
          >
            {cameras.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <StatusPill state={camera.status.state} />
        </div>
        <div className="head-actions">
          <button className="btn ghost" onClick={snapshot} title="Save a still image">
            <CameraIcon size={16} /> Snapshot
          </button>
          <button className="btn ghost" onClick={() => setExporting(true)} title="Download a clip">
            <Download size={16} /> Export
          </button>
          <button className="icon-btn" onClick={() => stageRef.current?.requestFullscreen?.()} title="Full screen">
            <Expand size={18} />
          </button>
        </div>
      </header>

      <div className="camera-layout">
        <section className="player-col">
          <div ref={stageRef} className={`stage${camera.status.motion && cursor === null ? ' motion' : ''}`}>
            {cursor === null ? (
              camera.status.state === 'online' || camera.status.state === 'connecting' ? (
                <LivePlayer cameraId={camera.id} />
              ) : (
                <div className="tile-offline">
                  <span>Camera {camera.status.state}</span>
                  {camera.status.error && <small>{camera.status.error}</small>}
                </div>
              )
            ) : (
              <video
                ref={videoRef}
                className="playback-video"
                muted
                playsInline
                onTimeUpdate={onTimeUpdate}
                onEnded={onEnded}
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
              />
            )}
            <div className="stage-top">
              <span className={`badge ${cursor === null ? 'live' : 'playback'}`}>{cursor === null ? 'Live' : rate === 1 ? 'Playback' : `Playback ${rate}×`}</span>
              <span className="stage-clock">
                {dayLabel(head)} · {formatTime(head)}
              </span>
            </div>
            {notice && <div className="stage-notice">{notice}</div>}
          </div>

          <div className="controls">
            <div className="controls-left">
              <button className="icon-btn" onClick={prevEvent} title="Previous detection">
                <SkipBack size={18} />
              </button>
              <button className="icon-btn" onClick={() => skip(-10)} title="Back 10 seconds">
                <Rewind size={18} />
              </button>
              <button className="icon-btn big" onClick={togglePlay} title={playing && cursor !== null ? 'Pause' : 'Play'}>
                {cursor !== null && !playing ? <Play size={20} /> : <Pause size={20} />}
              </button>
              <button className="icon-btn" onClick={() => skip(10)} disabled={cursor === null} title="Forward 10 seconds">
                <FastForward size={18} />
              </button>
              <button className="icon-btn" onClick={nextEvent} disabled={cursor === null} title="Next detection">
                <SkipForward size={18} />
              </button>
              <select className="speed" value={rate} onChange={(e) => setRate(Number(e.target.value))} disabled={cursor === null} title="Playback speed">
                {SPEEDS.map((s) => (
                  <option key={s} value={s}>
                    {s}×
                  </option>
                ))}
              </select>
            </div>
            <div className="controls-right">
              <label className="date-btn" title="Jump to date">
                <Calendar size={16} />
                <span>{dayLabel(win.from + span / 2)}</span>
                <input type="date" max={toLocalInput(now).slice(0, 10)} onChange={(e) => pickDay(e.target.value)} />
              </label>
              <button className="icon-btn" onClick={() => zoom(1.6)} title="Zoom out">
                <ZoomOut size={18} />
              </button>
              <button className="icon-btn" onClick={() => zoom(1 / 1.6)} title="Zoom in">
                <ZoomIn size={18} />
              </button>
              <button className={`btn live-btn${cursor === null ? ' on' : ''}`} onClick={goLive}>
                <Radio size={15} /> Live
              </button>
            </div>
          </div>

          <Timeline
            from={win.from}
            to={win.to}
            now={now}
            ranges={ranges}
            events={allEvents}
            cursor={cursor}
            onSeek={seek}
            onWindowChange={(from, to) => {
              // Don't let the window drift far into the future.
              const over = Math.max(0, to - (Date.now() + (to - from) * 0.5));
              setWin({ from: from - over, to: to - over });
            }}
          />
          <div className="timeline-legend">
            <span>
              <i className="lg-rec" /> Recorded
            </span>
            <span>
              <i className="lg-motion" /> Motion
            </span>
            <span className="muted">Drag to pan · scroll to zoom · click to play</span>
          </div>
        </section>

        <aside className="events-col">
          <h3>Detections</h3>
          {recent.length === 0 ? (
            <p className="muted small">No motion detected yet.</p>
          ) : (
            <div className="event-list">
              {recent.map((ev, i) => {
                const showDay = i === 0 || !sameDay(recent[i - 1].start, ev.start);
                return (
                  <div key={ev.id}>
                    {showDay && <div className="event-day">{dayLabel(ev.start)}</div>}
                    <button className={`event-row${activeEvent?.id === ev.id ? ' active' : ''}`} onClick={() => seek(ev.start - 2000)}>
                      <EventThumb ev={ev} />
                      <div>
                        <strong>Motion</strong>
                        <span>
                          {formatTime(ev.start)} · {ev.end ? formatDuration(ev.end - ev.start) : 'ongoing'}
                        </span>
                      </div>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </aside>
      </div>

      {exporting && <ExportDialog cameraId={camera.id} around={cursor ?? Date.now() - 60_000} onClose={() => setExporting(false)} />}
    </div>
  );
}

function sameDay(a: number, b: number) {
  return startOfDay(a) === startOfDay(b);
}

export function EventThumb({ ev }: { ev: EventItem }) {
  const [failed, setFailed] = useState(false);
  return ev.thumbnail && !failed ? (
    <img className="event-thumb" src={`/api/events/${ev.id}/thumbnail?v=${ev.thumbnail}`} alt="" loading="lazy" onError={() => setFailed(true)} />
  ) : (
    <div className="event-thumb placeholder" />
  );
}

function ExportDialog({ cameraId, around, onClose }: { cameraId: string; around: number; onClose: () => void }) {
  const [from, setFrom] = useState(toLocalInput(around - 30_000));
  const [to, setTo] = useState(toLocalInput(Math.min(Date.now() - 5000, around + 30_000)));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const start = new Date(from).getTime();
  const end = new Date(to).getTime();

  const download = async () => {
    setError(null);
    if (!(end > start)) return setError('End must be after start.');
    if (end - start > 2 * 3600_000) return setError('Clips are limited to 2 hours.');
    setBusy(true);
    try {
      const { url } = await api<{ url: string }>(`/api/cameras/${cameraId}/export`, { body: { from: start, to: end } });
      const a = document.createElement('a');
      a.href = url;
      a.download = '';
      a.click();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Export failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Export clip"
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={download} disabled={busy}>
            {busy ? 'Preparing…' : 'Download MP4'}
          </button>
        </>
      }
    >
      <div className="form-grid two">
        <Field label="Start">
          <input type="datetime-local" step={1} value={from} onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <Field label="End">
          <input type="datetime-local" step={1} value={to} onChange={(e) => setTo(e.target.value)} />
        </Field>
      </div>
      <p className="muted small">Length: {end > start ? formatDuration(end - start) : '—'}. Clips are cut at the nearest keyframe.</p>
      {error && <div className="form-error">{error}</div>}
    </Modal>
  );
}
