import { useEffect, useRef, useState } from 'react';
import { FlaskConical, Pencil, Plus, RefreshCw, Trash2, Wifi } from 'lucide-react';
import { api, ApiError, type BleCameraInfo, type BleWifiNetwork, type Camera, type RecordMode } from '../api';
import { Field, Modal, Segmented, StatusPill, Toggle } from '../components/ui';
import { formatBitrate, resolutionLabel } from '../format';
import { navigate, useLocation } from '../router';
import { useNow, useStore } from '../store';

export function Devices() {
  const { cameras, loaded, upsert } = useStore();
  const { search } = useLocation();
  const [editing, setEditing] = useState<Camera | 'new' | null>(search.get('add') ? 'new' : null);
  const [deleting, setDeleting] = useState<Camera | null>(null);
  const tick = useNow(10_000);

  const addDemo = async () => {
    const res = await api<{ camera: Camera }>('/api/cameras/demo', { method: 'POST' });
    upsert(res.camera);
  };

  const close = () => {
    setEditing(null);
    if (search.get('add')) navigate('/devices', { replace: true });
  };

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Devices</h1>
          <p className="muted">
            {cameras.length} camera{cameras.length === 1 ? '' : 's'} · {cameras.filter((c) => c.status.state === 'online').length} online
          </p>
        </div>
        <div className="head-actions">
          <button className="btn ghost" onClick={addDemo} title="Add a simulated camera">
            <FlaskConical size={16} /> Demo camera
          </button>
          <button className="btn primary" onClick={() => setEditing('new')}>
            <Plus size={16} /> Add camera
          </button>
        </div>
      </header>

      <div className="page-scroll">
        {loaded && cameras.length === 0 ? (
          <div className="empty-state">
            <h2>No cameras</h2>
            <p className="muted">Add any RTSP camera — most brands support it — or a demo feed.</p>
          </div>
        ) : (
          <div className="device-list">
            {cameras.map((c) => (
              <div key={c.id} className="device-row">
                <button className="device-thumb" onClick={() => navigate(`/camera/${c.id}`)} title="Open camera">
                  {c.status.state === 'online' ? <img src={`/api/cameras/${c.id}/snapshot?t=${tick}`} alt="" /> : <span>{c.status.state}</span>}
                </button>
                <div className="device-main">
                  <div className="device-title">
                    <strong>{c.name}</strong>
                    <StatusPill state={c.status.state} />
                  </div>
                  <code className="device-url">{c.displayUrl}</code>
                  {c.status.error && c.status.state !== 'online' && <span className="device-error">{c.status.error}</span>}
                </div>
                <dl className="device-stats">
                  <div>
                    <dt>Resolution</dt>
                    <dd>
                      {resolutionLabel(c.status.width, c.status.height)}
                      {c.status.width ? <small> {c.status.width}×{c.status.height}</small> : null}
                    </dd>
                  </div>
                  <div>
                    <dt>Frame rate</dt>
                    <dd>{c.status.fps ? `${c.status.fps} fps` : '—'}</dd>
                  </div>
                  <div>
                    <dt>Bitrate</dt>
                    <dd>{c.status.bitrate ? formatBitrate(c.status.bitrate) : '—'}</dd>
                  </div>
                  <div>
                    <dt>Recording</dt>
                    <dd className="cap">{c.recordMode === 'off' ? 'Off' : c.recordMode === 'motion' ? 'Motion' : 'Always'}</dd>
                  </div>
                </dl>
                <div className="device-actions">
                  <button className="icon-btn" onClick={() => setEditing(c)} title="Edit">
                    <Pencil size={16} />
                  </button>
                  <button className="icon-btn danger" onClick={() => setDeleting(c)} title="Remove">
                    <Trash2 size={16} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {editing && <CameraDialog camera={editing === 'new' ? null : editing} onClose={close} />}
      {deleting && <DeleteDialog camera={deleting} onClose={() => setDeleting(null)} />}
    </div>
  );
}

function CameraDialog({ camera, onClose }: { camera: Camera | null; onClose: () => void }) {
  const { upsert, zoneGrid, motion, cameras } = useStore();
  const live = camera ? cameras.find((c) => c.id === camera.id) ?? camera : null;
  const existingUnifi = camera?.kind === 'unifi';
  const [kind, setKind] = useState<'stream' | 'unifi' | 'unifi-ble'>(existingUnifi ? 'unifi' : 'stream');
  const [name, setName] = useState(camera?.name ?? '');
  const [url, setUrl] = useState(camera && camera.kind !== 'unifi' ? camera.url : '');
  const [unifiHost, setUnifiHost] = useState(camera?.unifi?.host ?? '');
  const [unifiUsername, setUnifiUsername] = useState(camera?.unifi?.username ?? '');
  const [unifiPassword, setUnifiPassword] = useState('');
  const [bleCameras, setBleCameras] = useState<BleCameraInfo[]>([]);
  const [bleScanned, setBleScanned] = useState(false);
  const [bleAddress, setBleAddress] = useState('');
  const [bleBusy, setBleBusy] = useState<'scan' | 'networks' | null>(null);
  const [ssid, setSsid] = useState('');
  const [wifiPassword, setWifiPassword] = useState('');
  const [wifiNetworks, setWifiNetworks] = useState<BleWifiNetwork[]>([]);
  const [progress, setProgress] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(camera?.enabled ?? true);
  const [recordMode, setRecordMode] = useState<RecordMode>(camera?.recordMode ?? 'always');
  const [transcode, setTranscode] = useState(camera?.transcode ?? false);
  const [sensitivity, setSensitivity] = useState(camera?.motionSensitivity ?? 50);
  const [zones, setZones] = useState<string | null>(camera?.motionZones ?? null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ble = !camera && kind === 'unifi-ble';
  const direct = existingUnifi || kind === 'unifi';
  const bleScanStarted = useRef(false);

  const chooseBleCamera = (choice: BleCameraInfo) => {
    setBleAddress(choice.id);
    setName((prev) => {
      if (prev.trim()) return prev;
      const model = choice.model ?? choice.name.replace(/-[0-9A-Fa-f]{12}$/, '').trim();
      return model || 'UniFi camera';
    });
  };

  const scanBleCameras = async () => {
    setError(null);
    setBleBusy('scan');
    try {
      const res = await api<{ cameras: BleCameraInfo[] }>('/api/unifi/ble/scan', { body: { timeoutMs: 7000 } });
      setBleCameras(res.cameras);
      setBleScanned(true);
      if (res.cameras.length === 1) {
        chooseBleCamera(res.cameras[0]);
      } else if (bleAddress && !res.cameras.some((c) => c.id === bleAddress)) {
        setBleAddress('');
      }
    } catch (err) {
      setBleCameras([]);
      setBleScanned(true);
      setError(err instanceof ApiError ? err.message : 'Could not scan for Bluetooth cameras.');
    } finally {
      setBleBusy(null);
    }
  };

  useEffect(() => {
    if (!ble || bleScanStarted.current) return;
    bleScanStarted.current = true;
    void scanBleCameras();
    // Only kick off the first scan when this source is chosen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ble]);

  const scanWifiNetworks = async () => {
    if (!bleAddress) {
      setError('Choose a camera in setup mode first.');
      return;
    }
    setError(null);
    setBleBusy('networks');
    try {
      const res = await api<{ networks: BleWifiNetwork[] }>('/api/unifi/ble/networks', { body: { address: bleAddress } });
      setWifiNetworks(res.networks);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not scan Wi-Fi networks.');
    } finally {
      setBleBusy(null);
    }
  };

  const save = async () => {
    setError(null);
    if (ble) {
      if (!bleAddress) {
        setError('Choose a camera in Bluetooth setup mode.');
        return;
      }
      if (!name.trim()) {
        setError('Name is required.');
        return;
      }
      if (!ssid.trim()) {
        setError('Wi-Fi network name is required.');
        return;
      }
      if (wifiPassword.length > 0 && wifiPassword.length < 8) {
        setError('Wi-Fi passwords are at least 8 characters. Leave it blank for an open network.');
        return;
      }
    }
    setBusy(true);
    setProgress(ble ? 'Sending Wi-Fi details and waiting for the camera to join Vigil… This can take up to a minute.' : null);
    try {
      if (ble) {
        const res = await api<{ camera: Camera }>('/api/unifi/ble/setup', {
          body: { address: bleAddress, name, ssid, password: wifiPassword, recordMode },
        });
        upsert(res.camera);
        onClose();
        return;
      }
      const base = { name, enabled, recordMode, motionSensitivity: sensitivity, motionZones: zones };
      const body = direct
        ? {
            ...base,
            kind: 'unifi' as const,
            unifiHost,
            unifiUsername,
            ...(unifiPassword ? { unifiPassword } : {}),
          }
        : { ...base, kind: 'stream' as const, url, transcode };
      const res = camera
        ? await api<{ camera: Camera }>(`/api/cameras/${camera.id}`, { method: 'PATCH', body })
        : await api<{ camera: Camera }>('/api/cameras', { body });
      upsert(res.camera);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save.');
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  const score = live ? motion[live.id] ?? 0 : 0;
  const threshold = 0.08 * Math.pow(0.0015 / 0.08, sensitivity / 100);

  return (
    <Modal
      title={camera ? `Edit ${camera.name}` : ble ? 'Set up UniFi Wi-Fi camera' : 'Add camera'}
      onClose={onClose}
      wide={Boolean(camera)}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={busy || bleBusy !== null}>
            {busy ? (ble ? 'Setting up…' : 'Saving…') : camera ? 'Save changes' : ble ? 'Set up camera' : 'Add camera'}
          </button>
        </>
      }
    >
      <div className={camera ? 'dialog-cols' : ''}>
        <div className="form-grid">
          {!camera && (
            <Field label="Source">
              <Segmented<'stream' | 'unifi' | 'unifi-ble'>
                value={kind}
                onChange={(v) => {
                  setError(null);
                  setKind(v);
                }}
                options={[
                  { value: 'stream', label: 'Stream URL' },
                  { value: 'unifi', label: 'UniFi direct' },
                  { value: 'unifi-ble', label: 'UniFi Wi-Fi' },
                ]}
              />
            </Field>
          )}
          {ble ? (
            <>
              <div className="field">
                <span className="field-label">Camera in Bluetooth setup mode</span>
                <div className="ble-scan-row">
                  <button type="button" className="btn ghost" onClick={scanBleCameras} disabled={bleBusy !== null}>
                    <RefreshCw size={14} className={bleBusy === 'scan' ? 'spin' : ''} />
                    {bleBusy === 'scan' ? 'Scanning…' : bleScanned ? 'Scan again' : 'Scan'}
                  </button>
                  <span className="muted small">Factory reset the camera and keep it near this computer; its LED should be pulsing.</span>
                </div>
                {bleCameras.length > 0 && (
                  <div className="ble-camera-list">
                    {bleCameras.map((choice) => (
                      <button
                        type="button"
                        key={choice.id}
                        className={`ble-camera${bleAddress === choice.id ? ' on' : ''}`}
                        onClick={() => chooseBleCamera(choice)}
                      >
                        <span className="ble-camera-name">{choice.name}</span>
                        <span className="muted small">
                          {choice.rssi != null ? `${choice.rssi} dBm` : ''}
                          {choice.mac ? `${choice.rssi != null ? ' · ' : ''}${choice.mac.slice(-6)}` : ''}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
                {bleScanned && bleCameras.length === 0 && bleBusy !== 'scan' && (
                  <span className="field-hint">No camera in setup mode found. Factory reset it, wait for the LED to pulse, then scan again.</span>
                )}
              </div>
              <div className="field">
                <span className="field-label">Wi-Fi network</span>
                <div className="wifi-row">
                  <input
                    list="vigil-wifi-networks"
                    value={ssid}
                    onChange={(e) => setSsid(e.target.value)}
                    placeholder="Wi-Fi name (SSID)"
                    spellCheck={false}
                    autoComplete="off"
                  />
                  <datalist id="vigil-wifi-networks">
                    {wifiNetworks.map((network) => (
                      <option key={network.ssid} value={network.ssid}>
                        {network.signal != null ? `${network.signal} dBm` : ''}
                      </option>
                    ))}
                  </datalist>
                  <button
                    type="button"
                    className="btn ghost"
                    onClick={scanWifiNetworks}
                    disabled={!bleAddress || bleBusy !== null}
                  >
                    <Wifi size={14} />
                    {bleBusy === 'networks' ? 'Scanning…' : 'Scan Wi-Fi'}
                  </button>
                </div>
                <span className="field-hint">
                  Use a 2.4 or 5 GHz network (6 GHz won't work). “Scan Wi-Fi” asks the camera which networks it can see; you can also
                  type the name directly.
                  {wifiNetworks.length > 0 ? ` Found ${wifiNetworks.length} network${wifiNetworks.length === 1 ? '' : 's'}.` : ''}
                </span>
              </div>
              <Field label="Wi-Fi password" hint="Leave blank for an open network. The password is sent directly to the camera over Bluetooth.">
                <input
                  type="password"
                  value={wifiPassword}
                  onChange={(e) => setWifiPassword(e.target.value)}
                  placeholder="Wi-Fi password"
                  autoComplete="new-password"
                />
              </Field>
              <Field label="Name">
                <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Front Door" autoFocus={!camera} />
              </Field>
              <div className="unifi-note">
                <strong>Bluetooth setup</strong>
                <span className="muted small">
                  Vigil uses this computer's Bluetooth to send the Wi-Fi details and adoption settings to the camera. Keep the camera
                  nearby until it joins and connects to Vigil. This works for Wi-Fi Instant and doorbell cameras (G3/G4/G6). The
                  camera must be factory reset and not already adopted by another console.
                </span>
              </div>
            </>
          ) : (
            <>
          <Field label="Name">
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Front Door" autoFocus={!camera} />
          </Field>
          {direct ? (
            <>
              <Field
                label="Camera IP / host"
                hint={
                  <>
                    The camera's local address, e.g. <code>192.168.1.50</code>. Append <code>:port</code> only if its local API is not on
                    443. Vigil adopts the camera itself, so remove it from UniFi Protect or factory reset it first.
                  </>
                }
              >
                <input value={unifiHost} onChange={(e) => setUnifiHost(e.target.value)} placeholder="192.168.1.50" spellCheck={false} />
              </Field>
              <Field
                label="Local username & password"
                hint="Leave both blank to try factory defaults (ui/ui, then ubnt/ubnt). On edit, leave the password blank to keep the saved one."
              >
                <div className="inline-fields">
                  <input
                    value={unifiUsername}
                    onChange={(e) => setUnifiUsername(e.target.value)}
                    placeholder="ui"
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <input
                    type="password"
                    value={unifiPassword}
                    onChange={(e) => setUnifiPassword(e.target.value)}
                    placeholder={camera?.unifi?.passwordSet ? '•••••••• (unchanged)' : 'ui'}
                    autoComplete="new-password"
                  />
                </div>
              </Field>
              <div className="unifi-note">
                <strong>Direct adoption</strong>
                <span className="muted small">
                  Vigil listens on TCP <code>7442</code> (camera management) and <code>17550</code> (video push), and tells the camera
                  to connect back to this machine. If auto-detection picks the wrong address, set <code>VIGIL_UNIFI_ADVERTISE_HOST</code>{' '}
                  to the LAN IP the camera can reach. Works with H.264-capable UniFi Protect cameras; the camera must not be adopted by
                  another console.
                </span>
              </div>
            </>
          ) : (
            <Field
              label="Stream URL"
              hint={
                <>
                  e.g. <code>rtsp://user:pass@192.168.1.20:554/stream1</code>. Also accepts http(s), rtmp, a local file path, or{' '}
                  <code>demo://front-door</code>.
                </>
              }
            >
              <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="rtsp://…" spellCheck={false} />
            </Field>
          )}
            </>
          )}
          <Field label="Recording">
            <Segmented<RecordMode>
              value={recordMode}
              onChange={setRecordMode}
              options={[
                { value: 'always', label: 'Always' },
                { value: 'motion', label: 'Motion only' },
                { value: 'off', label: 'Off' },
              ]}
            />
          </Field>
          {!direct && (
            <div className="switch-row">
              <div>
                <strong>Transcode to H.264</strong>
                <span className="muted small">For MJPEG or H.265 cameras your browser can't play. Uses more CPU.</span>
              </div>
              <Toggle checked={transcode} onChange={setTranscode} label="Transcode" />
            </div>
          )}
          {camera && (
            <div className="switch-row">
              <div>
                <strong>Enabled</strong>
                <span className="muted small">Disabled cameras don't stream or record.</span>
              </div>
              <Toggle checked={enabled} onChange={setEnabled} label="Enabled" />
            </div>
          )}
        </div>

        {camera && (
          <div className="form-grid">
            <Field label={`Motion sensitivity · ${sensitivity}`}>
              <input type="range" min={0} max={100} value={sensitivity} onChange={(e) => setSensitivity(Number(e.target.value))} />
            </Field>
            <div className="meter" title="Current motion level vs. trigger threshold">
              <div className="meter-fill" style={{ width: `${Math.min(100, (score / (threshold * 2)) * 100)}%` }} />
              <div className="meter-mark" style={{ left: '50%' }} />
              <span>{score >= threshold ? 'Motion' : 'Idle'}</span>
            </div>
            <Field label="Motion zones" hint="Paint the areas to watch. Leave empty to watch the whole frame.">
              <ZoneEditor cameraId={camera.id} cols={zoneGrid.cols} rows={zoneGrid.rows} value={zones} onChange={setZones} />
            </Field>
          </div>
        )}
      </div>
      {progress && <div className="form-progress">{progress}</div>}
      {error && <div className="form-error">{error}</div>}
    </Modal>
  );
}

function ZoneEditor({
  cameraId,
  cols,
  rows,
  value,
  onChange,
}: {
  cameraId: string;
  cols: number;
  rows: number;
  value: string | null;
  onChange: (v: string | null) => void;
}) {
  const cells = value && value.length === cols * rows ? value.split('') : Array<string>(cols * rows).fill('0');
  const painting = useRef<'1' | '0' | null>(null);
  const [snap] = useState(() => Date.now());

  useEffect(() => {
    const up = () => (painting.current = null);
    window.addEventListener('pointerup', up);
    return () => window.removeEventListener('pointerup', up);
  }, []);

  const set = (i: number, v: '1' | '0') => {
    if (cells[i] === v) return;
    const next = [...cells];
    next[i] = v;
    onChange(next.includes('1') ? next.join('') : null);
  };

  return (
    <div className="zones">
      <div className="zone-stage">
        <img src={`/api/cameras/${cameraId}/snapshot?t=${snap}`} alt="" draggable={false} />
        <div className="zone-grid" style={{ gridTemplateColumns: `repeat(${cols}, 1fr)` }}>
          {cells.map((c, i) => (
            <div
              key={i}
              className={c === '1' ? 'on' : ''}
              onPointerDown={(e) => {
                e.preventDefault();
                painting.current = c === '1' ? '0' : '1';
                set(i, painting.current);
              }}
              onPointerEnter={() => painting.current && set(i, painting.current)}
            />
          ))}
        </div>
      </div>
      <div className="zone-actions">
        <button type="button" className="btn ghost small" onClick={() => onChange('1'.repeat(cols * rows))}>
          Select all
        </button>
        <button type="button" className="btn ghost small" onClick={() => onChange(null)}>
          Clear
        </button>
      </div>
    </div>
  );
}

function DeleteDialog({ camera, onClose }: { camera: Camera; onClose: () => void }) {
  const { remove } = useStore();
  const [withRecordings, setWithRecordings] = useState(true);
  const [busy, setBusy] = useState(false);
  const confirm = async () => {
    setBusy(true);
    await api(`/api/cameras/${camera.id}?recordings=${withRecordings ? 1 : 0}`, { method: 'DELETE' });
    remove(camera.id);
    onClose();
  };
  return (
    <Modal
      title={`Remove ${camera.name}?`}
      onClose={onClose}
      footer={
        <>
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn danger" onClick={confirm} disabled={busy}>
            Remove camera
          </button>
        </>
      }
    >
      <p>The camera will stop streaming and recording.</p>
      <label className="check">
        <input type="checkbox" checked={withRecordings} onChange={(e) => setWithRecordings(e.target.checked)} />
        <span>Also delete its recordings and detections</span>
      </label>
    </Modal>
  );
}
