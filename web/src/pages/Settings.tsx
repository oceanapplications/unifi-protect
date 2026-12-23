import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, type Settings, type SystemInfo } from '../api';
import { Field } from '../components/ui';
import { formatBytes, formatDate, formatDuration } from '../format';
import { useStore } from '../store';

export function SettingsPage({ username, onSignOut }: { username: string; onSignOut: () => void }) {
  const { cameras } = useStore();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [system, setSystem] = useState<SystemInfo | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void api<{ settings: Settings }>('/api/settings').then((r) => setSettings(r.settings));
    const loadSystem = () => void api<SystemInfo>('/api/system').then(setSystem);
    loadSystem();
    const t = setInterval(loadSystem, 10_000);
    return () => clearInterval(t);
  }, []);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!settings) return;
    setError(null);
    try {
      const r = await api<{ settings: Settings }>('/api/settings', { method: 'PATCH', body: settings });
      setSettings(r.settings);
      setSaved('Saved');
      setTimeout(() => setSaved(null), 2000);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save');
    }
  };

  const st = system?.storage;
  const diskUsedByOthers = st ? Math.max(0, st.diskTotal - st.diskFree - st.used) : 0;
  const pct = (n: number) => (st && st.diskTotal ? `${(n / st.diskTotal) * 100}%` : '0%');
  const camName = (id: string) => cameras.find((c) => c.id === id)?.name ?? 'Removed camera';

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Settings</h1>
          <p className="muted">Recording, storage and account.</p>
        </div>
      </header>
      <div className="page-scroll settings">
        <section className="card">
          <h2>Storage</h2>
          {st ? (
            <>
              <div className="storage-bar" role="img" aria-label="Disk usage">
                <div className="sb-rec" style={{ width: pct(st.used) }} />
                <div className="sb-other" style={{ width: pct(diskUsedByOthers) }} />
              </div>
              <div className="storage-legend">
                <span>
                  <i className="sb-rec" /> Recordings {formatBytes(st.used)}
                </span>
                <span>
                  <i className="sb-other" /> Other {formatBytes(diskUsedByOthers)}
                </span>
                <span>
                  <i className="sb-free" /> Free {formatBytes(st.diskFree)}
                </span>
              </div>
              <table className="kv-table">
                <tbody>
                  {st.perCamera.map((p) => (
                    <tr key={p.cameraId}>
                      <td>{camName(p.cameraId)}</td>
                      <td>{formatBytes(p.bytes)}</td>
                      <td className="muted">since {formatDate(p.oldest)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          ) : (
            <span className="spinner" />
          )}
        </section>

        <section className="card">
          <h2>Recording</h2>
          {settings && (
            <form className="form-grid" onSubmit={save}>
              <Field label="Keep recordings for (days)" hint="Older footage and detections are deleted automatically.">
                <input
                  type="number"
                  min={1}
                  max={3650}
                  value={settings.retentionDays}
                  onChange={(e) => setSettings({ ...settings, retentionDays: Number(e.target.value) })}
                />
              </Field>
              <Field label="Storage limit (GB)" hint="0 = use the whole disk. The oldest footage is removed first; 2 GB is always kept free.">
                <input
                  type="number"
                  min={0}
                  step={1}
                  value={settings.maxStorageGb}
                  onChange={(e) => setSettings({ ...settings, maxStorageGb: Number(e.target.value) })}
                />
              </Field>
              <Field label="Motion recording padding (seconds)" hint="For “Motion only” cameras: footage kept before and after each event.">
                <input
                  type="number"
                  min={0}
                  max={300}
                  value={settings.motionPaddingSeconds}
                  onChange={(e) => setSettings({ ...settings, motionPaddingSeconds: Number(e.target.value) })}
                />
              </Field>
              <div className="form-actions">
                {error && <span className="form-error inline">{error}</span>}
                {saved && <span className="saved">{saved}</span>}
                <button className="btn primary">Save</button>
              </div>
            </form>
          )}
        </section>

        <section className="card">
          <h2>System</h2>
          {system && (
            <table className="kv-table">
              <tbody>
                <tr>
                  <td>Version</td>
                  <td>Vigil {system.version}</td>
                </tr>
                <tr>
                  <td>Host</td>
                  <td>
                    {system.hostname} · {system.platform}
                  </td>
                </tr>
                <tr>
                  <td>Uptime</td>
                  <td>{formatDuration(system.uptime)}</td>
                </tr>
                <tr>
                  <td>CPU load</td>
                  <td>
                    {system.load.map((l) => l.toFixed(2)).join(' · ')} <span className="muted">({system.cpus} cores)</span>
                  </td>
                </tr>
                <tr>
                  <td>Memory</td>
                  <td>
                    {formatBytes(system.memory.total - system.memory.free)} / {formatBytes(system.memory.total)}{' '}
                    <span className="muted">(Vigil {formatBytes(system.memory.process)})</span>
                  </td>
                </tr>
                <tr>
                  <td>Detections (24h)</td>
                  <td>{system.events24h}</td>
                </tr>
                <tr>
                  <td>Data directory</td>
                  <td>
                    <code>{system.dataDir}</code>
                  </td>
                </tr>
              </tbody>
            </table>
          )}
        </section>

        <section className="card">
          <h2>Account</h2>
          <p className="muted">
            Signed in as <strong>{username}</strong>
          </p>
          <PasswordForm />
          <button className="btn ghost" onClick={onSignOut}>
            Sign out
          </button>
        </section>
      </div>
    </div>
  );
}

function PasswordForm() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await api('/api/auth/password', { body: { current, next } });
      setMsg({ ok: true, text: 'Password changed. Other sessions were signed out.' });
      setCurrent('');
      setNext('');
    } catch (err) {
      setMsg({ ok: false, text: err instanceof ApiError ? err.message : 'Could not change password' });
    }
  };
  return (
    <form className="form-grid two" onSubmit={submit}>
      <Field label="Current password">
        <input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" required />
      </Field>
      <Field label="New password">
        <input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" minLength={8} required />
      </Field>
      <div className="form-actions span">
        {msg && <span className={msg.ok ? 'saved' : 'form-error inline'}>{msg.text}</span>}
        <button className="btn">Change password</button>
      </div>
    </form>
  );
}
