import crypto from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';
import type { PassThrough } from 'node:stream';
import { config } from '../config.ts';
import type { CameraRow } from '../db.ts';
import { normalizeMac, parseCameraAddress } from './camera-api.ts';
import { UnifiController, type SessionInfo } from './controller.ts';
import { UnifiPushRegistry } from './flv.ts';
import { UnifiLink, type UnifiLinkConfig } from './link.ts';
import { loadOrCreateUnifiIdentity, type UnifiIdentity } from './state.ts';

function log(...args: unknown[]) {
  if (process.env.VIGIL_DEBUG) console.log('[unifi]', ...args);
}

function linkConfigFromRow(row: CameraRow): UnifiLinkConfig {
  const fallbackHost = row.url.startsWith('unifi://') ? row.url.slice('unifi://'.length) : '';
  const host = (row.unifi_host ?? fallbackHost ?? '').trim();
  const { host: bare, port } = parseCameraAddress(host, 443);
  const hostPort = port === 443 ? bare : `${bare}:${port}`;
  return {
    cameraId: row.id,
    host: hostPort,
    username: (row.unifi_username ?? '').trim(),
    password: row.unifi_password ?? '',
  };
}

function sameConfig(a: UnifiLinkConfig, b: UnifiLinkConfig) {
  return a.host === b.host && a.username === b.username && a.password === b.password;
}

function hostPort(host: string, port: number) {
  return net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`;
}

/** Local IP the OS would use for an internet-bound route; sends no packets. */
function detectPrimaryAddress(): Promise<string | null> {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const done = (value: string | null) => {
      try {
        sock.close();
      } catch {
        /* ignore */
      }
      resolve(value);
    };
    sock.once('error', () => done(fallbackLanAddress()));
    try {
      sock.connect(53, '8.8.8.8', () => {
        try {
          const addr = sock.address().address;
          done(addr && addr !== '0.0.0.0' ? addr : fallbackLanAddress());
        } catch {
          done(fallbackLanAddress());
        }
      });
    } catch {
      done(fallbackLanAddress());
    }
  });
}

function fallbackLanAddress(): string | null {
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const entry of addresses ?? []) {
      if (entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('169.254.')) return entry.address;
    }
  }
  return null;
}

/**
 * Owns the single UniFi controller emulator + push listener shared by all
 * UniFi cameras, and one UnifiLink per camera.
 */
class UnifiManager {
  private identity: UnifiIdentity | undefined;
  private controller: UnifiController | undefined;
  private registry: UnifiPushRegistry | undefined;
  private starting: Promise<void> | undefined;
  private retryTimer: NodeJS.Timeout | undefined;
  private ready = false;
  private startError: string | null = null;
  private links = new Map<string, UnifiLink>();
  private linkConfigs = new Map<string, UnifiLinkConfig>();
  private startingLinks = new Set<string>();
  private stopped = false;

  /** Ensure the controller and push listener are running. Safe to call repeatedly. */
  private ensureStarted(): Promise<void> {
    if (this.ready && this.controller && this.registry) return Promise.resolve();
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const identity = await loadOrCreateUnifiIdentity(config.unifiStatePath);
      const controller = new UnifiController(config.unifiMgmtPort, identity.consoleId, { cert: identity.cert, key: identity.key }, log);
      const registry = new UnifiPushRegistry();
      controller.on('online', (mac: string, info: SessionInfo) => this.onControllerOnline(mac, info));
      controller.on('offline', (mac: string) => {
        for (const link of this.links.values()) link.onControllerOffline(mac);
      });
      controller.on('event', (mac: string, fn: string, payload: unknown) => {
        if (process.env.VIGIL_DEBUG) {
          const keys = payload && typeof payload === 'object' ? Object.keys(payload as Record<string, unknown>).slice(0, 8) : [];
          log(`event ${mac} ${fn} ${keys.join(',')}`);
        }
      });
      try {
        await controller.start();
      } catch (err) {
        controller.removeAllListeners();
        await controller.stop().catch(() => {});
        await registry.close().catch(() => {});
        throw new Error(
          `UniFi management listener on TCP ${config.unifiMgmtPort} could not start (${err instanceof Error ? err.message : String(err)}). Is another controller/proxy already using that port?`,
        );
      }
      if (this.stopped) {
        controller.removeAllListeners();
        await controller.stop().catch(() => {});
        await registry.close().catch(() => {});
        return;
      }
      this.identity = identity;
      this.controller = controller;
      this.registry = registry;
      this.ready = true;
      this.startError = null;
      // Cameras may already have reconnected while links were being created.
      for (const link of this.links.values()) this.startLink(link);
    })();
    this.starting.catch((err) => {
      this.startError = err instanceof Error ? err.message : String(err);
      this.starting = undefined;
      this.scheduleRetry();
    });
    return this.starting;
  }

  private scheduleRetry() {
    if (this.stopped || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.stopped || !this.links.size) return;
      this.ensureStarted()
        .then(() => {
          for (const link of this.links.values()) this.startLink(link);
        })
        .catch(() => {
          /* scheduleRetry already queued the next attempt */
        });
    }, 3000);
    this.retryTimer.unref?.();
  }

  private startLink(link: UnifiLink) {
    if (!this.controller || !this.registry) return;
    if (this.startingLinks.has(link.config.cameraId)) return;
    if (this.identity) link.setConsoleId(this.identity.consoleId);
    this.startingLinks.add(link.config.cameraId);
    const controller = this.controller;
    link
      .begin(controller, this.registry)
      .then(() => {
        if (this.stopped) return;
        // A camera provisioned over Bluetooth may already be connected by the
        // time its camera row and link are created. Deliver the current online
        // session to the link so it does not have to wait for a new handshake
        // (or depend on being able to sign in to the camera's local API).
        for (const mac of controller.onlineMacs()) {
          const info = controller.sessionInfo(mac);
          if (!info) continue;
          const normalized = normalizeMac(mac);
          if (link.mac === normalized || (info.ip && link.matchesSourceIp(info.ip))) {
            link.onControllerOnline(normalized);
          }
        }
      })
      .catch((err) => link.setError(err instanceof Error ? err.message : String(err)))
      .finally(() => {
        this.startingLinks.delete(link.config.cameraId);
      });
  }

  private onControllerOnline(mac: string, info: SessionInfo) {
    const normalized = normalizeMac(mac);
    let matched = false;
    for (const link of this.links.values()) {
      if (link.mac === normalized || (info.ip && link.matchesSourceIp(info.ip))) {
        link.onControllerOnline(normalized);
        matched = true;
      }
    }
    if (!matched) log(`camera ${normalized} connected but is not configured in Vigil`);
  }

  /**
   * Get the live FLV stream for a camera row, creating/updating its link as needed.
   * The returned stream emits standard FLV suitable for `ffmpeg -f flv -i pipe:0`.
   */
  attach(row: CameraRow): PassThrough {
    const cfg = linkConfigFromRow(row);
    let link = this.links.get(row.id);
    const existingCfg = this.linkConfigs.get(row.id);
    if (link && existingCfg && !sameConfig(existingCfg, cfg)) {
      link.dispose();
      this.links.delete(row.id);
      this.linkConfigs.delete(row.id);
      link = undefined;
    }
    if (!link) {
      const advertiseHostOverride = config.unifiAdvertiseHost;
      link = new UnifiLink(cfg, {
        consoleId: '',
        mgmtPort: config.unifiMgmtPort,
        pushPort: config.unifiPushPort,
        advertiseHostOverride,
        log,
      });
      this.links.set(row.id, link);
      this.linkConfigs.set(row.id, cfg);
    }
    const stream = link.attach();
    if (!this.ready) {
      this.ensureStarted()
        .then(() => {
          if (this.stopped) return;
          this.startLink(link!);
        })
        .catch((err) => {
          link!.setError(this.startError ?? (err instanceof Error ? err.message : String(err)));
        });
    } else {
      this.startLink(link);
    }
    return stream;
  }

  detach(rowId: string, stream: PassThrough) {
    this.links.get(rowId)?.detach(stream);
  }

  errorFor(rowId: string): string | null {
    return this.links.get(rowId)?.error ?? this.startError;
  }

  remove(rowId: string) {
    const link = this.links.get(rowId);
    if (!link) return;
    link.dispose();
    this.links.delete(rowId);
    this.linkConfigs.delete(rowId);
  }

  /**
   * Prepare the controller identity, listener and adoption block for a camera
   * that will join the network through Bluetooth Wi-Fi setup.
   */
  async prepareBleProvisioning(): Promise<{ host: string; management: Record<string, unknown> }> {
    await this.ensureStarted();
    if (!this.identity || !this.controller) {
      throw new Error(this.startError ?? 'The UniFi controller listener could not start.');
    }
    const host = config.unifiAdvertiseHost || (await detectPrimaryAddress());
    if (!host) {
      throw new Error('Could not determine this machine\'s LAN address. Set VIGIL_UNIFI_ADVERTISE_HOST to the IP the camera can reach.');
    }
    return {
      host,
      management: {
        username: 'ui',
        password: 'ui',
        hosts: [hostPort(host, config.unifiMgmtPort)],
        token: crypto.randomBytes(16).toString('hex'),
        protocol: 'wss',
        mode: 0,
        nvr: 'Vigil',
        controller: 'Protect',
        consoleId: this.identity.consoleId,
        consoleName: 'Vigil',
      },
    };
  }

  /** Wait for a camera's Bluetooth-provisioned controller connection to complete. */
  async waitForOnline(mac: string, timeoutMs: number): Promise<SessionInfo> {
    const target = normalizeMac(mac);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.controller?.isOnline(target)) {
        const info = this.controller.sessionInfo(target);
        if (info) return info;
      }
      if (this.stopped) throw new Error('Vigil is shutting down.');
      if (Date.now() >= deadline) {
        throw new Error(
          `The camera accepted the Wi-Fi details but did not connect to Vigil within ${Math.round(timeoutMs / 1000)} seconds. Check the Wi-Fi password, make sure TCP ${config.unifiMgmtPort} is reachable from the camera, and set VIGIL_UNIFI_ADVERTISE_HOST if auto-detection picked the wrong address.`,
        );
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
  }

  info() {
    return {
      mgmtPort: config.unifiMgmtPort,
      pushPort: config.unifiPushPort,
      advertiseHost: config.unifiAdvertiseHost || null,
      ready: this.ready,
      error: this.startError,
      online: this.controller?.onlineMacs() ?? [],
    };
  }

  async shutdown() {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    for (const link of this.links.values()) link.dispose();
    this.links.clear();
    this.linkConfigs.clear();
    const controller = this.controller;
    const registry = this.registry;
    this.controller = undefined;
    this.registry = undefined;
    this.ready = false;
    await controller?.stop().catch(() => {});
    await registry?.close().catch(() => {});
  }
}

export const unifi = new UnifiManager();
