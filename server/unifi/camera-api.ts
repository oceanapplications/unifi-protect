import https from 'node:https';

export interface CameraStatus {
  board?: { name?: string; mac?: string; hwaddr?: string; [k: string]: unknown };
  controller?: { adopted?: boolean; controllerName?: string; state?: string; host?: string; port?: number; uri?: string };
  fw?: { semver?: string; version?: string; protocolVer?: number };
  hostName?: string;
  features?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface CameraAddress {
  host: string;
  port: number;
}

/** Split "host", "host:port", "[v6]:port" or bare IPv6 into a connectable address. */
export function parseCameraAddress(raw: string, defaultPort = 443): CameraAddress {
  const input = raw.trim();
  const bracketed = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(input);
  if (bracketed) return { host: bracketed[1], port: bracketed[2] ? Number(bracketed[2]) : defaultPort };
  if ((input.match(/:/g) ?? []).length === 1) {
    const [host, portText] = input.split(':');
    const port = Number(portText);
    if (host && Number.isInteger(port) && port > 0 && port < 65536) return { host, port };
  }
  return { host: input.replace(/^\[|\]$/g, ''), port: defaultPort };
}

export function normalizeMac(raw: string | undefined | null): string {
  return (raw ?? '').replace(/[^0-9a-f]/gi, '').toUpperCase();
}

/** HTTPS client for a UniFi camera's local API (ubnt_ctlserver, /api/1.1 and /api/1.2). */
export class CameraApiClient {
  private cookie: string | undefined;
  private agent: https.Agent;
  readonly address: CameraAddress;
  private username: string;
  private password: string;
  private timeoutMs: number;

  constructor(host: string, username: string, password: string, timeoutMs = 10_000) {
    this.address = parseCameraAddress(host);
    this.username = username;
    this.password = password;
    this.timeoutMs = timeoutMs;
    this.agent = new https.Agent({ keepAlive: true, maxSockets: 2, rejectUnauthorized: false });
  }

  destroy() {
    this.agent.destroy();
  }

  private request(method: string, apiPath: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error, value?: { status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(value!);
      };
      const req = https.request(
        {
          host: this.address.host,
          port: this.address.port,
          method,
          path: apiPath,
          agent: this.agent,
          rejectUnauthorized: false,
          headers: {
            ...(this.cookie ? { Cookie: this.cookie } : {}),
            ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
            ...extraHeaders,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('error', (err) => finish(err));
          res.on('end', () => finish(undefined, { status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        },
      );
      const timer = setTimeout(() => {
        const err = new Error('request timed out');
        req.destroy(err);
        finish(err);
      }, this.timeoutMs);
      req.on('error', (err) => finish(err));
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  private static cookieFromHeaders(headers: Record<string, string | string[] | undefined>): string | undefined {
    const raw = headers['set-cookie'];
    const cookies = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const pairs = cookies.map((c) => c.split(';')[0].trim()).filter(Boolean);
    if (!pairs.length) return undefined;
    const preferred = pairs.find((p) => /^(authId|AIROS_SESSIONID)=/.test(p));
    return preferred ?? pairs[0];
  }

  private static parseJson<T>(body: Buffer, what: string): T {
    try {
      return JSON.parse(body.toString('utf8')) as T;
    } catch {
      throw new Error(`${what} returned an invalid response`);
    }
  }

  async login(): Promise<CameraStatus> {
    const res = await this.request('POST', '/api/1.1/login', { username: this.username, password: this.password });
    if (res.status === 401 || res.status === 403) throw new CameraAuthError('Incorrect camera username or password.');
    if (res.status !== 200) throw new CameraApiError(`Camera sign-in failed (HTTP ${res.status}).`);
    this.cookie = CameraApiClient.cookieFromHeaders(res.headers) ?? this.cookie;
    // Some firmware returns status from login; otherwise fetch it once.
    if (res.body.length) {
      try {
        const parsed = JSON.parse(res.body.toString('utf8')) as CameraStatus;
        if (parsed && typeof parsed === 'object' && (parsed.board || parsed.fw || parsed.hostName)) return parsed;
      } catch {
        /* fall through */
      }
    }
    return this.getStatus();
  }

  async getStatus(): Promise<CameraStatus> {
    const res = await this.request('GET', '/api/1.1/status');
    if (res.status !== 200) throw new CameraApiError(`Reading camera status failed (HTTP ${res.status}).`);
    return CameraApiClient.parseJson<CameraStatus>(res.body, 'Camera status');
  }

  async getSettings(): Promise<Record<string, unknown>> {
    const res = await this.request('GET', '/api/1.1/settings');
    if (res.status !== 200) throw new CameraApiError(`Reading camera settings failed (HTTP ${res.status}).`);
    return CameraApiClient.parseJson<Record<string, unknown>>(res.body, 'Camera settings');
  }

  /** Point the camera at the Vigil controller address (works on firmware that accepts a plain controller.addr). */
  async setControllerAddr(addr: string): Promise<void> {
    const res = await this.request('PUT', '/api/1.1/settings', { controller: { addr } });
    if (res.status !== 200 && res.status !== 204) throw new CameraApiError(`Setting the controller address failed (HTTP ${res.status}).`);
  }

  /**
   * Modern adoption endpoint. Authenticates with the camera's current local
   * credentials and hands over the controller WSS host list + adoption token,
   * matching what Protect itself POSTs during adoption.
   */
  async manage(body: unknown): Promise<void> {
    const res = await this.request('POST', '/api/1.2/manage', body);
    if (res.status === 200 || res.status === 201 || res.status === 204) return;
    if (res.status === 401 || res.status === 403) throw new CameraAuthError('The camera rejected the adoption request (HTTP 401).');
    if (res.status === 409) throw new CameraAlreadyAdoptedError('The camera is already adopted.');
    if (res.status === 404 || res.status === 405 || res.status === 501) throw new CameraUnsupportedError(`Adoption endpoint unavailable (HTTP ${res.status}).`);
    throw new CameraApiError(`Camera adoption failed (HTTP ${res.status}).`);
  }

  getMacFromStatus(status: CameraStatus): string {
    return normalizeMac(status.board?.mac ?? status.board?.hwaddr);
  }
}

export class CameraApiError extends Error {}
export class CameraAuthError extends CameraApiError {}
export class CameraAlreadyAdoptedError extends CameraApiError {}
export class CameraUnsupportedError extends CameraApiError {}
