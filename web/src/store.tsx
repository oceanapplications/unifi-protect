import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, wsUrl, type Camera, type EventItem } from './api';

interface Store {
  cameras: Camera[];
  loaded: boolean;
  zoneGrid: { cols: number; rows: number };
  motion: Record<string, number>;
  connected: boolean;
  reload: () => Promise<void>;
  upsert: (c: Camera) => void;
  remove: (id: string) => void;
  onEvent: (fn: (e: EventItem) => void) => () => void;
}

const StoreContext = createContext<Store | null>(null);

export function StoreProvider({ children }: { children: ReactNode }) {
  const [cameras, setCameras] = useState<Camera[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [zoneGrid, setZoneGrid] = useState({ cols: 16, rows: 9 });
  const [motion, setMotion] = useState<Record<string, number>>({});
  const [connected, setConnected] = useState(false);
  const eventListeners = useRef(new Set<(e: EventItem) => void>());

  const reload = useCallback(async () => {
    const res = await api<{ cameras: Camera[]; zoneGrid: { cols: number; rows: number } }>('/api/cameras');
    setCameras(res.cameras);
    setZoneGrid(res.zoneGrid);
    setLoaded(true);
  }, []);

  const upsert = useCallback((cam: Camera) => {
    setCameras((list) => {
      const i = list.findIndex((c) => c.id === cam.id);
      const next = i >= 0 ? list.map((c) => (c.id === cam.id ? cam : c)) : [...list, cam];
      return next.sort((a, b) => a.sort - b.sort);
    });
  }, []);

  const remove = useCallback((id: string) => setCameras((list) => list.filter((c) => c.id !== id)), []);

  useEffect(() => {
    void reload();
    let ws: WebSocket | null = null;
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      ws = new WebSocket(wsUrl('/api/ws'));
      ws.onopen = () => {
        setConnected(true);
        void reload();
      };
      ws.onmessage = (e) => {
        const msg = JSON.parse(e.data as string);
        if (msg.type === 'camera') upsert(msg.camera);
        else if (msg.type === 'camera-removed') remove(msg.id);
        else if (msg.type === 'event') eventListeners.current.forEach((fn) => fn(msg.event));
        else if (msg.type === 'motion') setMotion((m) => ({ ...m, [msg.cameraId]: msg.score }));
      };
      ws.onclose = () => {
        setConnected(false);
        if (!closed) retry = setTimeout(connect, 2500);
      };
    };
    connect();
    return () => {
      closed = true;
      clearTimeout(retry);
      ws?.close();
    };
  }, [reload, upsert, remove]);

  const onEvent = useCallback((fn: (e: EventItem) => void) => {
    eventListeners.current.add(fn);
    return () => {
      eventListeners.current.delete(fn);
    };
  }, []);

  const value = useMemo(
    () => ({ cameras, loaded, zoneGrid, motion, connected, reload, upsert, remove, onEvent }),
    [cameras, loaded, zoneGrid, motion, connected, reload, upsert, remove, onEvent],
  );
  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore() {
  const s = useContext(StoreContext);
  if (!s) throw new Error('useStore outside provider');
  return s;
}

export function useCamera(id: string | undefined) {
  const { cameras } = useStore();
  return cameras.find((c) => c.id === id);
}

/** Re-render on an interval; returns the current time. */
export function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}
