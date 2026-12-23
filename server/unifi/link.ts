import crypto from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import {
  CameraAlreadyAdoptedError,
  CameraApiClient,
  CameraApiError,
  CameraAuthError,
  CameraUnsupportedError,
  normalizeMac,
  parseCameraAddress,
} from './camera-api.ts';
import type { UnifiController } from './controller.ts';
import { makeDetrailer, UnifiPushRegistry, type PushRoute } from './flv.ts';

export interface UnifiLinkConfig {
  cameraId: string;
  host: string;
  username: string;
  password: string;
}

export interface UnifiLinkDeps {
  consoleId: string;
  mgmtPort: number;
  pushPort: number;
  advertiseHostOverride: string;
  log: (msg: string) => void;
}

const SETTLE_MS = 500;
const MAX_PENDING_RAW = 64 * 1024 * 1024;
const STREAM_HWM = 4 * 1024 * 1024;

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function normalizeIp(ip: string | undefined) {
  return (ip ?? '').replace(/^::ffff:/, '');
}

/** Local source address the OS would use to reach `host`; sends no packets. */
function detectLocalAddress(host: string): Promise<string | null> {
  return new Promise((resolve) => {
    const sock = dgram.createSocket(net.isIPv6(host) ? 'udp6' : 'udp4');
    const done = (value: string | null) => {
      try {
        sock.close();
      } catch {
        /* ignore */
      }
      resolve(value);
    };
    sock.once('error', () => done(null));
    try {
      sock.connect(9, host, () => {
        try {
          const addr = sock.address().address;
          done(addr && addr !== '0.0.0.0' ? addr : null);
        } catch {
          done(null);
        }
      });
    } catch {
      done(null);
    }
  });
}

export class UnifiLink {
  error: string | null = null;
  mac: string | undefined;
  advertiseHost: string | undefined;
  private controller: UnifiController | undefined;
  private registry: UnifiPushRegistry | undefined;
  private route: PushRoute | undefined;
  private started = false;
  private disposed = false;
  private stream: PassThrough | null = null;

  // pairing
  private pairing = false;
  private backoff = 4000;
  private nextPairAt = 0;
  private pairAttempts = 0;
  private adoptedAt = 0;

  // timers
  private tickTimer: NodeJS.Timeout | undefined;

  // push receiver state
  private candidate: net.Socket | null = null;
  private candidateDetrailer: ((chunk: Buffer) => readonly Buffer[]) | null = null;
  private candidatePending: Buffer[] = [];
  private candidatePendingBytes = 0;
  private candidateLastDataAt = 0;
  private candidateSettleTimer: NodeJS.Timeout | undefined;
  private lockedSocket: net.Socket | null = null;
  private lockedDetrailer: ((chunk: Buffer) => readonly Buffer[]) | null = null;
  private pausedSocket: net.Socket | null = null;
  private nextCommandAt = 0;
  readonly config: UnifiLinkConfig;
  private deps: UnifiLinkDeps;

  constructor(config: UnifiLinkConfig, deps: UnifiLinkDeps) {
    this.config = config;
    this.deps = deps;
  }

  setConsoleId(consoleId: string) {
    this.deps.consoleId = consoleId;
  }

  setError(message: string) {
    this.error = message;
  }

  matchesSourceIp(ip: string): boolean {
    return this.route?.ips.has(normalizeIp(ip)) ?? false;
  }

  attach(): PassThrough {
    if (this.disposed) throw new Error('UniFi camera link has been disposed');
    if (this.stream && !this.stream.destroyed) {
      this.resetPush(true);
      this.stream.destroy();
    }
    const stream = new PassThrough({ highWaterMark: STREAM_HWM });
    this.stream = stream;
    stream.on('close', () => {
      if (this.stream === stream) this.stream = null;
    });
    this.nextCommandAt = 0;
    if (this.started && this.stream) {
      this.kickTick();
    }
    return stream;
  }

  detach(stream: PassThrough) {
    if (this.stream !== stream) return;
    this.stream = null;
    this.resetPush(true);
    if (this.controller && this.mac && this.controller.isOnline(this.mac)) {
      try {
        this.controller.stopStream(this.mac, 'video1');
      } catch {
        /* ignore */
      }
    }
  }

  /** First-time async setup: resolve the camera host, register the push route, compute advertised address. */
  async begin(controller: UnifiController, registry: UnifiPushRegistry) {
    if (this.started || this.disposed) return;
    this.controller = controller;
    this.registry = registry;
    this.error = null;
    try {
      const { host } = parseCameraAddress(this.config.host);
      const ips = new Set<string>();
      if (net.isIP(host)) {
        ips.add(normalizeIp(host));
      } else {
        const found = await dns.promises.lookup(host, { all: true });
        for (const entry of found) ips.add(normalizeIp(entry.address.replace(/%.*$/, '')));
      }
      if (!ips.size) throw new Error(`Could not resolve camera host ${host}`);
      const route: PushRoute = { ips, onConnection: (sock) => this.onPushConnection(sock) };
      await registry.register(this.deps.pushPort, route);
      if (this.disposed) {
        registry.unregister(this.deps.pushPort, route);
        return;
      }
      this.route = route;
      this.advertiseHost =
        this.deps.advertiseHostOverride || (host === 'localhost' || host === '127.0.0.1' ? '127.0.0.1' : (await detectLocalAddress(host)) || '127.0.0.1');
      this.started = true;
      this.deps.log(`camera ${this.config.cameraId} (${host}): using controller address ${this.advertiseHost}:${this.deps.mgmtPort}, push port ${this.deps.pushPort}`);
      this.tickTimer = setInterval(() => this.tick(), 2000);
      this.tickTimer.unref?.();
      this.kickTick();
    } catch (err) {
      this.error = `UniFi setup failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  /** Called by the manager when the controller sees this MAC complete the handshake. */
  onControllerOnline(mac: string) {
    if (this.disposed) return;
    this.mac = normalizeMac(mac);
    this.error = null;
    this.adoptedAt = 0;
    this.backoff = 4000;
    this.kickTick();
  }

  onControllerOffline(mac: string) {
    if (this.disposed) return;
    if (this.mac && normalizeMac(mac) !== this.mac) return;
    this.kickTick();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = undefined;
    this.resetPush(true);
    if (this.stream && !this.stream.destroyed) this.stream.destroy();
    this.stream = null;
    if (this.route && this.registry) this.registry.unregister(this.deps.pushPort, this.route);
    this.route = undefined;
    if (this.controller && this.mac) {
      try {
        if (this.controller.isOnline(this.mac)) this.controller.stopStream(this.mac, 'video1');
      } catch {
        /* ignore */
      }
    }
  }

  private kickTick() {
    if (this.disposed) return;
    setImmediate(() => this.tick());
  }

  private tick() {
    if (this.disposed || !this.started || !this.controller || !this.stream) return;
    const now = Date.now();

    if (this.candidate && now - this.candidateLastDataAt > 3500) this.discardCandidate();

    if (this.mac && this.controller.isOnline(this.mac)) {
      // Camera is connected to our controller. Command the push when we have a
      // consumer and no push connection has arrived yet.
      if (!this.candidate && !this.lockedSocket && now >= this.nextCommandAt) this.commandStream();
      if (this.pairing) return;
      return;
    }

    if (this.pairing) return;
    if (now >= this.nextPairAt) void this.attemptPair();
  }

  private commandStream() {
    if (this.disposed || !this.controller || !this.mac || !this.advertiseHost || !this.stream) return;
    if (!this.controller.isOnline(this.mac)) return;
    const now = Date.now();
    this.nextCommandAt = now + 12_000;
    try {
      this.controller.startStream(this.mac, 'video1', this.advertiseHost, this.deps.pushPort, 'h264');
      this.deps.log(`camera ${this.mac}: requested video1 -> ${this.advertiseHost}:${this.deps.pushPort}`);
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.nextCommandAt = now + 3000;
    }
  }

  private credentialCandidates(): [string, string][] {
    const { username, password } = this.config;
    if (username || password) return [[username, password]];
    return [
      ['ui', 'ui'],
      ['ubnt', 'ubnt'],
    ];
  }

  private async attemptPair(): Promise<void> {
    if (this.pairing || this.disposed || !this.controller || !this.advertiseHost) return;
    this.pairing = true;
    this.pairAttempts++;
    let lastError: Error | undefined;
    try {
      const { host } = parseCameraAddress(this.config.host);
      const candidates = this.credentialCandidates();
      for (const [username, password] of candidates) {
        if (this.disposed) return;
        const api = new CameraApiClient(this.config.host, username, password);
        try {
          let status;
          try {
            status = await api.login();
          } catch (err) {
            lastError = err instanceof Error ? err : new Error(String(err));
            if (err instanceof CameraAuthError && candidates.length > 1) continue;
            throw err;
          }
          const mac = api.getMacFromStatus(status);
          if (!/^[0-9A-F]{12}$/.test(mac)) throw new CameraApiError('Camera did not report a valid MAC address.');
          this.mac = mac;

          if (this.controller.isOnline(mac)) {
            this.error = null;
            this.adoptedAt = 0;
            return;
          }

          // Status on an already-adopted camera points at its controller. If that is us,
          // just wait for the camera to finish reconnecting instead of re-adopting.
          const ctrlHost = typeof status.controller?.host === 'string' ? status.controller.host.replace(/:\d+$/, '') : '';
          const ctrlUri = typeof status.controller?.uri === 'string' ? status.controller.uri : '';
          const adoptedByUs =
            status.controller?.state !== 'WAITING_FOR_CONTROLLER_ADDRESS' &&
            Boolean(this.advertiseHost) &&
            (ctrlHost === this.advertiseHost || (ctrlUri !== '' && ctrlUri.includes(this.advertiseHost!)));
          let needsWait = adoptedByUs;
          if (needsWait) {
            this.adoptedAt = this.adoptedAt || Date.now();
            this.deps.log(`camera ${mac}: already pointed at Vigil; waiting for reconnect`);
          } else {
            try {
              await api.manage({
                username,
                password,
                mgmt: {
                  username,
                  password,
                  hosts: [`${this.advertiseHost}:${this.deps.mgmtPort}`],
                  token: crypto.randomBytes(16).toString('hex'),
                  protocol: 'wss',
                  mode: 0,
                  nvr: 'Vigil',
                  controller: 'Protect',
                  consoleId: this.deps.consoleId,
                  consoleName: 'Vigil',
                },
              });
              needsWait = true;
              this.adoptedAt = Date.now();
              this.deps.log(`camera ${mac}: adoption request accepted`);
            } catch (err) {
              if (err instanceof CameraAlreadyAdoptedError || err instanceof CameraUnsupportedError) {
                // Fall back to the plain controller-address setting used by older firmware.
                try {
                  await api.setControllerAddr(this.advertiseHost);
                } catch {
                  throw new Error('The camera is already adopted by another controller. Remove it in UniFi Protect (or factory reset it) and try again.');
                }
                needsWait = true;
                this.deps.log(`camera ${mac}: controller address set via local settings`);
              } else {
                throw err;
              }
            }
          }

          if (needsWait) {
            const deadline = Date.now() + 8000;
            while (Date.now() < deadline && !this.disposed) {
              if (this.controller.isOnline(mac)) break;
              await sleep(250);
            }
          }
          if (this.controller.isOnline(mac)) {
            this.error = null;
            this.adoptedAt = 0;
            this.pairAttempts = 0;
            this.deps.log(`camera ${mac}: online with Vigil`);
            this.kickTick();
            return;
          }
          if (this.adoptedAt) {
            throw new Error(
              `Camera accepted adoption but has not connected to Vigil at ${this.advertiseHost}:${this.deps.mgmtPort}. Check that TCP ${this.deps.mgmtPort} is reachable from the camera.`,
            );
          }
          throw new Error('The camera is already adopted by another controller. Remove it in UniFi Protect (or factory reset it) and try again.');
        } catch (err) {
          lastError = err instanceof Error ? err : new Error(String(err));
          if (lastError instanceof CameraAuthError && candidates.length > 1) continue;
          break;
        } finally {
          api.destroy();
        }
      }
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    } finally {
      this.pairing = false;
    }

    if (this.disposed) return;
    if (lastError) {
      this.error =
        lastError instanceof CameraAuthError
          ? `Could not sign in to camera at ${this.config.host}. Use the camera's local credentials (ui/ui or ubnt/ubnt after a factory reset).`
          : lastError.message;
      this.nextPairAt = Date.now() + this.backoff;
      this.backoff = Math.min(Math.round(this.backoff * 1.5), 60_000);
      this.deps.log(`camera ${this.config.cameraId} pairing failed: ${this.error}`);
    } else {
      this.nextPairAt = Date.now() + 10_000;
    }
  }

  // ---------- camera extended-FLV push receiver ----------

  private resetPush(destroyStream: boolean) {
    if (this.candidateSettleTimer) clearTimeout(this.candidateSettleTimer);
    this.candidateSettleTimer = undefined;
    const sockets = new Set<net.Socket>();
    if (this.candidate) sockets.add(this.candidate);
    if (this.lockedSocket) sockets.add(this.lockedSocket);
    this.candidate = null;
    this.candidateDetrailer = null;
    this.candidatePending = [];
    this.candidatePendingBytes = 0;
    this.candidateLastDataAt = 0;
    this.lockedSocket = null;
    this.lockedDetrailer = null;
    this.pausedSocket = null;
    for (const sock of sockets) {
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
    }
    if (destroyStream && this.stream && !this.stream.destroyed) {
      try {
        this.stream.end();
      } catch {
        /* ignore */
      }
    }
  }

  private discardCandidate() {
    if (this.candidateSettleTimer) clearTimeout(this.candidateSettleTimer);
    this.candidateSettleTimer = undefined;
    const sock = this.candidate;
    this.candidate = null;
    this.candidateDetrailer = null;
    this.candidatePending = [];
    this.candidatePendingBytes = 0;
    this.candidateLastDataAt = 0;
    if (sock && !sock.destroyed) sock.destroy();
  }

  private onPushConnection(sock: net.Socket) {
    if (this.disposed || !this.stream || this.lockedSocket) {
      sock.destroy();
      return;
    }
    try {
      sock.setKeepAlive(true, 10_000);
      sock.setNoDelay(true);
    } catch {
      /* ignore */
    }
    let probe: Buffer = Buffer.alloc(0);
    let classified = false;
    let active = false;

    sock.on('data', (chunk: Buffer) => {
      if (this.disposed) {
        sock.destroy();
        return;
      }
      if (!classified) {
        probe = probe.length ? Buffer.concat([probe, chunk]) : Buffer.from(chunk);
        const window = probe.subarray(0, Math.min(probe.length, 64));
        const idx = window.indexOf('FLV');
        if (idx < 0) {
          if (probe.length >= 64) sock.destroy();
          return;
        }
        classified = true;
        const data = probe.subarray(idx);
        probe = Buffer.alloc(0);
        if (!this.startCandidate(sock)) return;
        active = true;
        this.feed(data, sock);
        return;
      }
      if (!active) return;
      if (this.candidate === sock) this.feedCandidate(chunk, sock);
      else if (this.lockedSocket === sock) this.feedLocked(chunk, sock);
    });
    const onGone = () => {
      if (this.lockedSocket === sock) this.onLockedClose(sock);
      else if (this.candidate === sock) this.discardCandidate();
    };
    sock.on('close', onGone);
    sock.on('error', onGone);
  }

  private startCandidate(sock: net.Socket): boolean {
    if (this.disposed || !this.stream || this.lockedSocket) {
      sock.destroy();
      return false;
    }
    if (this.candidate && this.candidate !== sock) this.discardCandidate();
    this.candidate = sock;
    this.candidateDetrailer = makeDetrailer();
    this.candidatePending = [];
    this.candidatePendingBytes = 0;
    this.candidateLastDataAt = Date.now();
    if (this.candidateSettleTimer) clearTimeout(this.candidateSettleTimer);
    this.candidateSettleTimer = setTimeout(() => this.promoteCandidate(), SETTLE_MS);
    this.candidateSettleTimer.unref?.();
    return true;
  }

  private feed(data: Buffer, sock: net.Socket) {
    if (this.candidate === sock) this.feedCandidate(data, sock);
    else if (this.lockedSocket === sock) this.feedLocked(data, sock);
  }

  private feedCandidate(chunk: Buffer, sock: net.Socket) {
    if (!this.candidateDetrailer) return;
    this.candidateLastDataAt = Date.now();
    const parts = this.candidateDetrailer(chunk);
    for (const part of parts) {
      this.candidatePendingBytes += part.length;
      if (this.candidatePendingBytes > MAX_PENDING_RAW) {
        this.discardCandidate();
        return;
      }
      this.candidatePending.push(part);
    }
  }

  private promoteCandidate() {
    this.candidateSettleTimer = undefined;
    const sock = this.candidate;
    if (!sock || sock.destroyed || !this.stream || this.stream.destroyed) {
      this.discardCandidate();
      return;
    }
    if (Date.now() - this.candidateLastDataAt > 1500) {
      this.discardCandidate();
      return;
    }
    this.lockedSocket = sock;
    this.lockedDetrailer = this.candidateDetrailer;
    this.candidate = null;
    this.candidateDetrailer = null;
    const pending = this.candidatePending;
    this.candidatePending = [];
    this.candidatePendingBytes = 0;
    for (const part of pending) this.writeToStream(part, sock);
    this.deps.log(`camera ${this.mac ?? '?'}: video push connected`);
  }

  private feedLocked(chunk: Buffer, sock: net.Socket) {
    if (!this.lockedDetrailer) return;
    const parts = this.lockedDetrailer(chunk);
    for (const part of parts) this.writeToStream(part, sock);
  }

  private writeToStream(part: Buffer, sock: net.Socket) {
    const stream = this.stream;
    if (!stream || stream.destroyed) {
      sock.destroy();
      return;
    }
    const ok = stream.write(part);
    if (!ok && !this.pausedSocket && this.lockedSocket === sock) {
      this.pausedSocket = sock;
      sock.pause();
      stream.once('drain', () => {
        if (this.pausedSocket !== sock) return;
        this.pausedSocket = null;
        if (this.lockedSocket === sock && !sock.destroyed) sock.resume();
      });
    }
  }

  private onLockedClose(sock: net.Socket) {
    if (this.lockedSocket !== sock) return;
    this.lockedSocket = null;
    this.lockedDetrailer = null;
    if (this.pausedSocket === sock) this.pausedSocket = null;
    const stream = this.stream;
    if (stream && !stream.destroyed) {
      try {
        stream.end();
      } catch {
        /* ignore */
      }
    }
    this.deps.log(`camera ${this.mac ?? '?'}: video push ended; stream closed for restart`);
  }
}
