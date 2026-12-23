import { useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';
import { Logo } from '../components/ui';

export function AuthScreen({ setup, onDone }: { setup: boolean; onDone: () => void }) {
  const [username, setUsername] = useState(setup ? 'admin' : '');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [demo, setDemo] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (setup && password !== confirm) return setError('Passwords do not match.');
    setBusy(true);
    try {
      if (setup) await api('/api/auth/setup', { body: { username, password, demo } });
      else await api('/api/auth/login', { body: { username, password } });
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth">
      <form className="auth-card" onSubmit={submit}>
        <div className="auth-brand">
          <Logo size={44} />
          <div>
            <h1>Vigil</h1>
            <p>Network Video Recorder</p>
          </div>
        </div>
        <h2>{setup ? 'Create your admin account' : 'Sign in'}</h2>
        {setup && <p className="muted">This account controls cameras, recordings and settings on this server.</p>}
        <label className="field">
          <span className="field-label">Username</span>
          <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoFocus={!setup} required />
        </label>
        <label className="field">
          <span className="field-label">Password</span>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={setup ? 'new-password' : 'current-password'}
            autoFocus={setup}
            minLength={setup ? 8 : undefined}
            required
          />
        </label>
        {setup && (
          <>
            <label className="field">
              <span className="field-label">Confirm password</span>
              <input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" required />
            </label>
            <label className="check">
              <input type="checkbox" checked={demo} onChange={(e) => setDemo(e.target.checked)} />
              <span>
                Add four demo cameras
                <small>Simulated feeds with periodic motion, so you can try everything without hardware. Remove them any time.</small>
              </span>
            </label>
          </>
        )}
        {error && <div className="form-error">{error}</div>}
        <button className="btn primary block" disabled={busy}>
          {busy ? 'Please wait…' : setup ? 'Create account' : 'Sign in'}
        </button>
      </form>
    </div>
  );
}
