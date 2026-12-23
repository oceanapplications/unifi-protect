import { StrictMode, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Camera as CameraIcon, LayoutGrid, LogOut, Settings as SettingsIcon, Siren, Video } from 'lucide-react';
import './styles.css';
import { api } from './api';
import { Link, matchPath, navigate, useLocation } from './router';
import { StoreProvider, useStore } from './store';
import { AuthScreen } from './pages/AuthScreen';
import { LiveView } from './pages/LiveView';
import { CameraView } from './pages/CameraView';
import { Detections } from './pages/Detections';
import { Devices } from './pages/Devices';
import { SettingsPage } from './pages/Settings';
import { Logo } from './components/ui';

interface AuthStatus {
  needsSetup: boolean;
  user: { username: string } | null;
}

function App() {
  const [auth, setAuth] = useState<AuthStatus | null>(null);

  const refresh = useCallback(async () => {
    setAuth(await api<AuthStatus>('/api/auth/status'));
  }, []);

  useEffect(() => {
    void refresh();
    const onUnauthorized = () => void refresh();
    window.addEventListener('vigil:unauthorized', onUnauthorized);
    return () => window.removeEventListener('vigil:unauthorized', onUnauthorized);
  }, [refresh]);

  if (!auth) return <div className="boot"><span className="spinner" /></div>;
  if (!auth.user) return <AuthScreen setup={auth.needsSetup} onDone={refresh} />;
  return (
    <StoreProvider>
      <Shell username={auth.user.username} onSignOut={refresh} />
    </StoreProvider>
  );
}

const NAV = [
  { to: '/', label: 'Live View', icon: LayoutGrid, match: (p: string) => p === '/' || p.startsWith('/camera/') },
  { to: '/detections', label: 'Detections', icon: Siren, match: (p: string) => p.startsWith('/detections') },
  { to: '/devices', label: 'Devices', icon: CameraIcon, match: (p: string) => p.startsWith('/devices') },
  { to: '/settings', label: 'Settings', icon: SettingsIcon, match: (p: string) => p.startsWith('/settings') },
];

function Shell({ username, onSignOut }: { username: string; onSignOut: () => void }) {
  const { pathname } = useLocation();
  const { cameras, connected } = useStore();
  const online = cameras.filter((c) => c.status.state === 'online').length;

  const signOut = async () => {
    await api('/api/auth/logout', { method: 'POST' });
    navigate('/');
    onSignOut();
  };

  const cameraMatch = matchPath('/camera/:id', pathname);
  let page;
  if (cameraMatch) page = <CameraView key={cameraMatch.id} cameraId={cameraMatch.id} />;
  else if (pathname === '/') page = <LiveView />;
  else if (pathname.startsWith('/detections')) page = <Detections />;
  else if (pathname.startsWith('/devices')) page = <Devices />;
  else if (pathname.startsWith('/settings')) page = <SettingsPage username={username} onSignOut={signOut} />;
  else page = <div className="empty-state">Page not found. <Link to="/">Go to Live View</Link></div>;

  return (
    <div className="shell">
      <nav className="sidebar">
        <Link to="/" className="sidebar-logo" aria-label="Vigil home">
          <Logo size={30} />
        </Link>
        <div className="sidebar-nav">
          {NAV.map((n) => (
            <Link key={n.to} to={n.to} className={`nav-item${n.match(pathname) ? ' active' : ''}`} title={n.label}>
              <n.icon size={20} strokeWidth={1.75} />
              <span>{n.label}</span>
            </Link>
          ))}
        </div>
        <div className="sidebar-foot">
          <div className={`conn-dot${connected ? ' ok' : ''}`} title={connected ? 'Connected' : 'Reconnecting…'} />
          <div className="sidebar-stat" title={`${online} of ${cameras.length} cameras online`}>
            <Video size={14} />
            <span>
              {online}/{cameras.length}
            </span>
          </div>
          <button className="nav-item" onClick={signOut} title="Sign out">
            <LogOut size={18} strokeWidth={1.75} />
            <span>Sign out</span>
          </button>
        </div>
      </nav>
      <main className="main">{page}</main>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
