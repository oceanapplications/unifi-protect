import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import { inflateSync } from 'node:zlib';
import { WebSocketServer, type WebSocket } from 'ws';
import { normalizeMac } from './camera-api.ts';

export interface ControllerTls {
  cert: string;
  key: string;
}

export interface SessionInfo {
  mac: string;
  ip?: string;
  model?: string;
  firmware?: string;
  deviceId?: string;
  adopted?: boolean;
  headers: Record<string, string>;
}

interface PendingReply {
  resolve: (payload: unknown) => void;
  timer: NodeJS.Timeout;
}

interface CameraSession {
  mac: string;
  ws: WebSocket;
  info: SessionInfo;
  authenticated: boolean;
  send: (fn: string, payload: unknown, responseExpected?: boolean, inResponseTo?: number) => number;
  handshakeTimer?: NodeJS.Timeout;
  paramAgreementId?: number;
  keepalive?: NodeJS.Timeout;
  pending: Map<number, PendingReply>;
}

const ACCEPT_PATHS = new Set(['/camera/1.0/ws', '/camera/1.0/ws/']);

/**
 * Emulates the UniFi Protect controller side of the camera avclient protocol:
 * a TLS WebSocket server on :7442 with the `secure_transfer` subprotocol.
 * Cameras pointed at this server send `ubnt_avclient_hello`, complete the
 * paramAgreement handshake, then accept management commands such as
 * ChangeVideoSettings and time sync over the same connection.
 */
export class UnifiController extends EventEmitter {
  private server: https.Server | undefined;
  private wss: WebSocketServer | undefined;
  private starting: Promise<void> | undefined;
  private stopping: Promise<void> | undefined;
  private sessions = new Map<string, CameraSession>();
  private msgId = 1;
  private port: number;
  private consoleId: string;
  private tlsIdentity: ControllerTls;
  private log: (...args: unknown[]) => void;

  constructor(port: number, consoleId: string, tlsIdentity: ControllerTls, log: (...args: unknown[]) => void = () => {}) {
    super();
    this.port = port;
    this.consoleId = consoleId;
    this.tlsIdentity = tlsIdentity;
    this.log = log;
  }

  get boundPort(): number | undefined {
    const address = this.server?.address();
    return typeof address === 'object' && address ? address.port : undefined;
  }

  isOnline(mac: string): boolean {
    return Boolean(this.sessions.get(normalizeMac(mac))?.authenticated);
  }

  onlineMacs(): string[] {
    return [...this.sessions.values()].filter((s) => s.authenticated).map((s) => s.mac);
  }

  sessionInfo(mac: string): SessionInfo | undefined {
    return this.sessions.get(normalizeMac(mac))?.info;
  }

  start(): Promise<void> {
    if (this.stopping) return this.stopping.then(() => this.start());
    if (this.starting) return this.starting;
    this.starting = new Promise<void>((resolve, reject) => {
      const server = https.createServer({ cert: this.tlsIdentity.cert, key: this.tlsIdentity.key });
      const wss = new WebSocketServer({
        noServer: true,
        perMessageDeflate: false,
        handleProtocols: (protocols) => (protocols.has('secure_transfer') ? 'secure_transfer' : false),
      });
      this.server = server;
      this.wss = wss;
      server.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket, head));
      wss.on('connection', (ws, req) => this.onConnection(ws, req));
      const onError = (error: Error) => {
        if (this.server === server) this.server = undefined;
        reject(error);
      };
      server.once('error', onError);
      server.listen(this.port, '0.0.0.0', () => {
        server.removeListener('error', onError);
        if (this.server !== server) {
          server.close(() => resolve());
          return;
        }
        server.on('error', (error) => this.log('controller server error', error.message));
        this.log(`UniFi controller emulator listening on :${this.port}`);
        resolve();
      });
    });
    this.starting.catch(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  stop(): Promise<void> {
    if (!this.stopping) {
      this.stopping = this.stopServer().finally(() => {
        this.stopping = undefined;
      });
    }
    return this.stopping;
  }

  private async stopServer() {
    for (const session of this.sessions.values()) this.cleanupSession(session, true);
    this.sessions.clear();
    const server = this.server;
    const starting = this.starting;
    this.server = undefined;
    this.wss = undefined;
    this.starting = undefined;
    if (!server) {
      await starting?.catch(() => {});
      return;
    }
    if (!server.listening) {
      await starting?.catch(() => {});
      return;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private rejectUpgrade(socket: Duplex, status = '400 Bad Request') {
    try {
      if (!socket.destroyed && !socket.writableEnded) {
        socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        return;
      }
    } catch {
      /* ignore */
    }
    try {
      socket.destroy();
    } catch {
      /* ignore */
    }
  }

  private onUpgrade(req: import('node:http').IncomingMessage, socket: Duplex, head: Buffer) {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const mac = normalizeMac(typeof req.headers['camera-mac'] === 'string' ? req.headers['camera-mac'] : '');
      const upgrade = typeof req.headers.upgrade === 'string' ? req.headers.upgrade.toLowerCase() : '';
      if (req.method !== 'GET' || upgrade !== 'websocket' || !ACCEPT_PATHS.has(url.pathname) || !/^[0-9A-F]{12}$/.test(mac)) {
        this.rejectUpgrade(socket);
        return;
      }
      const wss = this.wss;
      if (!wss) {
        this.rejectUpgrade(socket, '503 Service Unavailable');
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    } catch {
      this.rejectUpgrade(socket);
    }
  }

  private onConnection(ws: WebSocket, req: import('node:http').IncomingMessage) {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string') headers[k.toLowerCase()] = v;
    }
    const mac = normalizeMac(headers['camera-mac']);
    if (!/^[0-9A-F]{12}$/.test(mac)) {
      ws.close(1008, 'missing camera-mac');
      return;
    }
    const info: SessionInfo = {
      mac,
      ip: headers['camera-ip'],
      model: headers['camera-model'],
      firmware: headers['camera-firmware'],
      deviceId: headers['device-id'],
      adopted: headers['adopted'] === 'true',
      headers,
    };
    const prev = this.sessions.get(mac);
    if (prev && prev.ws !== ws) this.cleanupSession(prev, true);

    const send = (fn: string, payload: unknown, responseExpected = false, inResponseTo = 0): number => {
      const messageId = this.msgId++;
      const envelope = {
        from: 'UniFiVideo',
        to: 'ubnt_avclient',
        functionName: fn,
        inResponseTo,
        messageId,
        payload,
        responseExpected,
        timeStamp: new Date().toISOString(),
      };
      if (ws.readyState === ws.OPEN) ws.send(Buffer.from(JSON.stringify(envelope)));
      return messageId;
    };
    const session: CameraSession = { mac, ws, info, authenticated: false, send, pending: new Map() };
    this.sessions.set(mac, session);
    this.log(`camera connected: ${mac}${info.ip ? ` from ${info.ip}` : ''}${info.model ? ` (${info.model})` : ''}`);

    ws.on('message', (data) => {
      try {
        let raw: Buffer | string;
        if (typeof data === 'string') raw = data;
        else {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          raw = buf[0] === 0x78 ? inflateSync(buf).toString('utf8') : buf.toString('utf8');
        }
        const msg = JSON.parse(raw);
        if (msg && typeof msg === 'object') this.onMessage(session, msg);
      } catch {
        this.log(`ignored malformed camera frame from ${mac}`);
      }
    });
    ws.on('close', () => this.onClose(session));
    ws.on('error', () => {
      /* close handler performs cleanup */
    });
  }

  private cleanupSession(session: CameraSession, destroy: boolean) {
    if (session.handshakeTimer) clearTimeout(session.handshakeTimer);
    if (session.keepalive) clearInterval(session.keepalive);
    for (const pending of session.pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve(undefined);
    }
    session.pending.clear();
    if (destroy) {
      try {
        session.ws.terminate();
      } catch {
        /* ignore */
      }
    }
  }

  private onClose(session: CameraSession) {
    this.cleanupSession(session, false);
    if (this.sessions.get(session.mac) !== session) return;
    this.sessions.delete(session.mac);
    this.log(`camera disconnected: ${session.mac}`);
    this.safeEmit('offline', session.mac);
  }

  private safeEmit(event: string, ...args: unknown[]) {
    try {
      this.emit(event, ...args);
    } catch (err) {
      this.log('event handler failed', err instanceof Error ? err.message : String(err));
    }
  }

  private onMessage(session: CameraSession, msg: Record<string, unknown>) {
    const fn = typeof msg.functionName === 'string' ? msg.functionName : '';
    const payload = (msg.payload && typeof msg.payload === 'object' ? msg.payload : {}) as Record<string, unknown>;
    const messageId = typeof msg.messageId === 'number' ? msg.messageId : 0;
    const inResponseTo = typeof msg.inResponseTo === 'number' ? msg.inResponseTo : 0;

    if (inResponseTo) {
      const pending = session.pending.get(inResponseTo);
      if (pending) {
        session.pending.delete(inResponseTo);
        clearTimeout(pending.timer);
        pending.resolve(payload);
      }
    }

    if (fn === 'ubnt_avclient_hello') {
      session.send(
        'ubnt_avclient_hello',
        {
          protocolVersion: typeof payload.protocolVersion === 'number' ? payload.protocolVersion : 67,
          controllerName: 'Vigil',
          controllerUuid: this.consoleId,
          controllerVersion: '1.20.0',
          overrideUuid: true,
        },
        false,
        messageId,
      );
      if (session.handshakeTimer) clearTimeout(session.handshakeTimer);
      session.handshakeTimer = setTimeout(() => {
        session.handshakeTimer = undefined;
        if (session.ws.readyState === session.ws.OPEN) {
          session.paramAgreementId = session.send(
            'ubnt_avclient_paramAgreement',
            { enableStatusCodes: true, useHeartbeats: false, heartbeatsTimeoutMs: 60000 },
            true,
          );
        }
      }, 500);
      return;
    }

    if (fn === 'ubnt_avclient_paramAgreement' && (!inResponseTo || inResponseTo === session.paramAgreementId || inResponseTo === messageId)) {
      if (!session.authenticated) {
        session.authenticated = true;
        if (session.handshakeTimer) {
          clearTimeout(session.handshakeTimer);
          session.handshakeTimer = undefined;
        }
        // Keepalive pings detect half-open camera links without relying on app traffic.
        session.keepalive = setInterval(() => {
          try {
            if (session.ws.readyState === session.ws.OPEN) session.ws.ping();
          } catch {
            /* ignore */
          }
        }, 20_000);
        session.keepalive.unref?.();
        this.log(`camera adopted/online: ${session.mac}`);
        this.safeEmit('online', session.mac, session.info);
      }
      return;
    }

    if (fn === 'ubnt_avclient_timeSync') {
      const now = Date.now();
      session.send('ubnt_avclient_timeSync', { t1: now, t2: now }, false, messageId);
      return;
    }

    if (fn.startsWith('Event')) {
      this.safeEmit('event', session.mac, fn, payload);
    }

    if (msg.responseExpected === true && messageId) {
      // Generic acknowledgement so cameras never block on a request we do not implement.
      session.send(fn, payload, false, messageId);
    }
  }

  private requireSession(mac: string): CameraSession {
    const session = this.sessions.get(normalizeMac(mac));
    if (!session || !session.authenticated || session.ws.readyState !== session.ws.OPEN) {
      throw new Error(`UniFi camera ${mac} is not connected to the controller`);
    }
    return session;
  }

  /** Ask the camera for one of its video tracks to be pushed as extended-FLV to tcp://host:port. */
  startStream(mac: string, channel: string, destHost: string, destPort: number, videoCodec = 'h264'): void {
    const session = this.requireSession(mac);
    const streamName = crypto.randomBytes(8).toString('hex');
    const video: Record<string, unknown> = {
      [channel]: {
        type: videoCodec,
        avSerializer: {
          type: 'extendedFlv',
          parameters: { streamName, withOpus: false },
          destinations: [`tcp://${destHost}:${destPort}?retryInterval=1&connectTimeout=5`],
        },
      },
    };
    for (const other of ['video1', 'video2', 'video3']) {
      if (other === channel) continue;
      video[other] = {
        avSerializer: {
          type: 'extendedFlv',
          parameters: { withOpus: false },
          destinations: ['file:///dev/null'],
        },
      };
    }
    session.send('ChangeVideoSettings', { video }, true);
  }

  /** Tell the camera to stop pushing the given track. */
  stopStream(mac: string, channel: string): void {
    const session = this.sessions.get(normalizeMac(mac));
    if (!session || session.ws.readyState !== session.ws.OPEN) return;
    session.send(
      'ChangeVideoSettings',
      {
        video: {
          [channel]: {
            avSerializer: {
              type: 'extendedFlv',
              parameters: { withOpus: false },
              destinations: ['file:///dev/null'],
            },
          },
        },
      },
      true,
    );
  }

  /** Send an arbitrary management command to a connected camera. */
  sendCommand(mac: string, fn: string, payload: unknown, responseExpected = true): boolean {
    const session = this.sessions.get(normalizeMac(mac));
    if (!session || session.ws.readyState !== session.ws.OPEN) return false;
    session.send(fn, payload, responseExpected);
    return true;
  }

  /** Read a settings group by sending a response-expected command and awaiting the reply. */
  readSetting(mac: string, fn: string, payload: unknown = {}, timeoutMs = 6000): Promise<unknown> {
    const session = this.sessions.get(normalizeMac(mac));
    if (!session || session.ws.readyState !== session.ws.OPEN) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const id = session.send(fn, payload, true);
      const timer = setTimeout(() => {
        session.pending.delete(id);
        resolve(undefined);
      }, timeoutMs);
      session.pending.set(id, { resolve, timer });
    });
  }
}
