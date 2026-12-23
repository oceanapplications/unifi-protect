import { useEffect, useRef, useState } from 'react';
import { Expand, Plus } from 'lucide-react';
import type { Camera } from '../api';
import { LivePlayer } from '../components/LivePlayer';
import { Segmented } from '../components/ui';
import { formatTime, resolutionLabel } from '../format';
import { Link, navigate } from '../router';
import { useNow, useStore } from '../store';

type Layout = 'auto' | 1 | 4 | 9 | 16;

function readLayout(): Layout {
  try {
    const v = localStorage.getItem('vigil.layout');
    if (v === 'auto' || v === null) return 'auto';
    const n = Number(v);
    return ([1, 4, 9, 16] as const).includes(n as 1) ? (n as Layout) : 'auto';
  } catch {
    return 'auto';
  }
}

export function LiveView() {
  const { cameras, loaded } = useStore();
  const [layout, setLayout] = useState<Layout>(readLayout);
  const [page, setPage] = useState(0);
  const gridRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 1200, h: 700 });
  const now = useNow();

  useEffect(() => {
    try {
      localStorage.setItem('vigil.layout', String(layout));
    } catch {
      /* ignore */
    }
  }, [layout]);

  useEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [loaded, cameras.length]);

  const visible = cameras.filter((c) => c.enabled);
  const perPage = layout === 'auto' ? Math.max(1, visible.length) : layout;
  const pages = Math.max(1, Math.ceil(visible.length / perPage));
  const current = Math.min(page, pages - 1);
  const shown = visible.slice(current * perPage, current * perPage + perPage);
  const slots = layout === 'auto' ? shown.length : perPage;
  const cols = Math.max(1, Math.ceil(Math.sqrt(slots)));
  const rows = Math.max(1, Math.ceil(slots / cols));
  const gap = 6;
  const tileW = Math.max(160, Math.min((size.w - gap * (cols - 1)) / cols, ((size.h - gap * (rows - 1)) / rows) * (16 / 9)));

  const fullscreen = () => gridRef.current?.parentElement?.requestFullscreen?.();

  return (
    <div className="page live-page">
      <header className="page-head">
        <div>
          <h1>Live View</h1>
          <p className="muted">
            {new Date(now).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })} · {formatTime(now)}
          </p>
        </div>
        <div className="head-actions">
          {pages > 1 && (
            <div className="pager">
              {Array.from({ length: pages }, (_, i) => (
                <button key={i} className={i === current ? 'on' : ''} onClick={() => setPage(i)} aria-label={`Page ${i + 1}`} />
              ))}
            </div>
          )}
          <Segmented<Layout>
            value={layout}
            onChange={(v) => {
              setLayout(v);
              setPage(0);
            }}
            options={[
              { value: 'auto', label: 'Auto', title: 'Fit all cameras' },
              { value: 1, label: '1', title: 'Single camera' },
              { value: 4, label: '2×2' },
              { value: 9, label: '3×3' },
              { value: 16, label: '4×4' },
            ]}
          />
          <button className="icon-btn" onClick={fullscreen} title="Full screen">
            <Expand size={18} />
          </button>
        </div>
      </header>

      {loaded && visible.length === 0 ? (
        <div className="empty-state">
          <h2>No cameras yet</h2>
          <p className="muted">Add an RTSP camera or a demo feed to start watching and recording.</p>
          <Link to="/devices?add=1" className="btn primary">
            <Plus size={16} /> Add camera
          </Link>
        </div>
      ) : (
        <div className="grid-wrap">
          <div ref={gridRef} className="grid-area">
            <div className="grid" style={{ gridTemplateColumns: `repeat(${cols}, ${tileW}px)`, gap }}>
              {Array.from({ length: slots }, (_, i) => {
                const cam = shown[i];
                return cam ? <Tile key={cam.id} camera={cam} now={now} /> : <div key={`empty-${i}`} className="tile empty" />;
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function Tile({ camera, now }: { camera: Camera; now: number }) {
  const s = camera.status;
  return (
    <div
      className={`tile${s.motion ? ' motion' : ''}`}
      onDoubleClick={() => navigate(`/camera/${camera.id}`)}
      onClick={(e) => {
        if (e.detail === 1 && window.matchMedia('(pointer: coarse)').matches) navigate(`/camera/${camera.id}`);
      }}
    >
      {s.state === 'online' || s.state === 'connecting' ? (
        <LivePlayer cameraId={camera.id} />
      ) : (
        <div className="tile-offline">
          <span>{s.state === 'disabled' ? 'Disabled' : 'Offline'}</span>
          {s.error && <small>{s.error}</small>}
        </div>
      )}
      <div className="tile-top">
        <span className="tile-name">
          {s.recording && <i className="rec-dot" title="Recording" />}
          {camera.name}
        </span>
        {s.motion && <span className="badge motion">Motion</span>}
      </div>
      <div className="tile-bottom">
        <span>{formatTime(now)}</span>
        <span>
          {resolutionLabel(s.width, s.height)}
          {s.fps ? ` · ${Math.round(s.fps)} fps` : ''}
        </span>
      </div>
      <Link to={`/camera/${camera.id}`} className="tile-open" title="Open timeline">
        Open
      </Link>
    </div>
  );
}
