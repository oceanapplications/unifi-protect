import { useCallback, useEffect, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { api, type EventItem } from '../api';
import { EventThumb } from './CameraView';
import { dayLabel, formatDuration, formatTime, startOfDay, toLocalInput } from '../format';
import { navigate } from '../router';
import { useStore } from '../store';

const PAGE = 60;

export function Detections() {
  const { cameras, onEvent } = useStore();
  const [camera, setCamera] = useState<string>('');
  const [day, setDay] = useState<string>('');
  const [events, setEvents] = useState<EventItem[]>([]);
  const [done, setDone] = useState(false);
  const [loading, setLoading] = useState(false);

  const range = day
    ? (() => {
        const [y, m, d] = day.split('-').map(Number);
        const start = new Date(y, m - 1, d).getTime();
        return { after: start, before: start + 86400_000 };
      })()
    : null;

  const fetchPage = useCallback(
    async (before?: number) => {
      const q = new URLSearchParams({ limit: String(PAGE) });
      if (camera) q.set('camera', camera);
      if (range) q.set('after', String(range.after));
      const upper = before ?? range?.before;
      if (upper) q.set('before', String(upper));
      setLoading(true);
      try {
        const res = await api<{ events: EventItem[] }>(`/api/events?${q}`);
        setEvents((list) => (before ? [...list, ...res.events] : res.events));
        setDone(res.events.length < PAGE);
      } finally {
        setLoading(false);
      }
    },
    [camera, day], // eslint-disable-line react-hooks/exhaustive-deps
  );

  useEffect(() => {
    void fetchPage();
  }, [fetchPage]);

  useEffect(
    () =>
      onEvent((ev) => {
        if (camera && ev.camera_id !== camera) return;
        if (range && (ev.start < range.after || ev.start >= range.before)) return;
        setEvents((list) => {
          const i = list.findIndex((e) => e.id === ev.id);
          return i >= 0 ? list.map((e) => (e.id === ev.id ? ev : e)) : [ev, ...list];
        });
      }),
    [onEvent, camera, day], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const remove = async (ev: EventItem) => {
    await api(`/api/events/${ev.id}`, { method: 'DELETE' });
    setEvents((list) => list.filter((e) => e.id !== ev.id));
  };

  const camName = (id: string) => cameras.find((c) => c.id === id)?.name ?? 'Removed camera';

  const groups: { day: number; items: EventItem[] }[] = [];
  for (const ev of events) {
    const d = startOfDay(ev.start);
    const g = groups[groups.length - 1];
    if (g && g.day === d) g.items.push(ev);
    else groups.push({ day: d, items: [ev] });
  }

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Detections</h1>
          <p className="muted">Motion events across all cameras. Click one to play it back.</p>
        </div>
        <div className="head-actions">
          <select value={camera} onChange={(e) => setCamera(e.target.value)}>
            <option value="">All cameras</option>
            {cameras.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <input type="date" value={day} max={toLocalInput(Date.now()).slice(0, 10)} onChange={(e) => setDay(e.target.value)} />
          {day && (
            <button className="btn ghost" onClick={() => setDay('')}>
              Clear
            </button>
          )}
        </div>
      </header>

      <div className="page-scroll">
        {events.length === 0 && !loading ? (
          <div className="empty-state">
            <h2>No detections</h2>
            <p className="muted">Motion events will appear here as they happen.</p>
          </div>
        ) : (
          groups.map((g) => (
            <section key={g.day} className="det-group">
              <h3>{dayLabel(g.day)}</h3>
              <div className="det-grid">
                {g.items.map((ev) => (
                  <div key={ev.id} className={`det-card${ev.end === null ? ' active' : ''}`}>
                    <button className="det-open" onClick={() => navigate(`/camera/${ev.camera_id}?t=${ev.start - 2000}`)}>
                      <EventThumb ev={ev} />
                      <div className="det-meta">
                        <strong>{camName(ev.camera_id)}</strong>
                        <span>
                          {formatTime(ev.start)} · {ev.end ? formatDuration(ev.end - ev.start) : 'now'}
                        </span>
                      </div>
                      <span className="badge motion">Motion</span>
                    </button>
                    <button className="det-delete icon-btn" title="Delete detection" onClick={() => remove(ev)}>
                      <Trash2 size={15} />
                    </button>
                  </div>
                ))}
              </div>
            </section>
          ))
        )}
        {!done && events.length > 0 && (
          <div className="load-more">
            <button className="btn ghost" disabled={loading} onClick={() => fetchPage(events[events.length - 1].start)}>
              {loading ? 'Loading…' : 'Load more'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
