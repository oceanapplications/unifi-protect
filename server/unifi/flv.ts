import net from 'node:net';

/** FIFO byte accumulator backed by one reusable buffer (adapted from UniFi Direct, Unlicense). */
export class ByteQueue {
  private store: Buffer;
  private head = 0;
  private tail = 0;
  private readonly initialCapacity: number;

  constructor(initialCapacity = 1 << 20) {
    if (!Number.isSafeInteger(initialCapacity) || initialCapacity < 64) throw new Error('ByteQueue initialCapacity must be >= 64');
    this.initialCapacity = initialCapacity;
    this.store = Buffer.allocUnsafe(initialCapacity);
  }

  get length() {
    return this.tail - this.head;
  }

  push(chunk: Buffer) {
    if (this.tail + chunk.length > this.store.length) {
      const len = this.length;
      if (len + chunk.length > this.store.length) {
        let size = this.store.length * 2;
        while (size < len + chunk.length) size *= 2;
        const next = Buffer.allocUnsafe(size);
        this.store.copy(next, 0, this.head, this.tail);
        this.store = next;
      } else {
        this.store.copy(this.store, 0, this.head, this.tail);
      }
      this.head = 0;
      this.tail = len;
    }
    chunk.copy(this.store, this.tail);
    this.tail += chunk.length;
  }

  view(): Buffer {
    return this.store.subarray(this.head, this.tail);
  }

  consume(n: number) {
    this.head = Math.min(this.head + n, this.tail);
    if (this.head === this.tail) {
      this.head = this.tail = 0;
      if (this.store.length > this.initialCapacity * 4) this.store = Buffer.allocUnsafe(this.initialCapacity);
    }
  }
}

const MAX_TAG = 4 * 1024 * 1024;
const MAX_TRAILER_SCAN = 1 << 16;
const EMPTY: readonly Buffer[] = Object.freeze([]);
// Standard FLV header + PreviousTagSize0. UniFi's flags byte (often 7) is normalised to 5.
const CLEAN_HEADER = Buffer.from([0x46, 0x4c, 0x56, 0x01, 0x05, 0x00, 0x00, 0x00, 0x09, 0x00, 0x00, 0x00, 0x00]);

/**
 * Convert UniFi "extendedFlv" to standard FLV.
 *
 * UniFi appends a variable-length proprietary trailer after each FLV tag
 * (16 bytes for small tags, hundreds after large video tags). A fixed-size
 * skip desyncs on the first keyframe, so instead we resync structurally: emit
 * each well-formed tag and locate the next valid tag header whose own
 * PreviousTagSize back-reference matches, skipping whatever trailer sits in
 * between. One tag is held back until the following tag confirms where the
 * trailer ends.
 */
export function makeDetrailer() {
  const q = new ByteQueue();
  let headerDone = false;
  return (chunk: Buffer): readonly Buffer[] => {
    q.push(chunk);
    let out: Buffer[] | undefined;
    for (;;) {
      const buf = q.view();
      if (!headerDone) {
        // Tolerate an optional proprietary magic prefix before the FLV signature.
        const window = buf.subarray(0, Math.min(buf.length, 64));
        const idx = window.indexOf('FLV');
        if (idx < 0) {
          if (buf.length > 64) q.consume(buf.length - 2);
          break;
        }
        if (idx > 0) {
          q.consume(idx);
          continue;
        }
        if (buf.length < 13) break;
        if (buf[3] !== 0x01) {
          q.consume(1);
          continue;
        }
        (out ??= []).push(CLEAN_HEADER);
        q.consume(13);
        headerDone = true;
        continue;
      }
      if (buf.length < 11) break;
      const type = buf[0];
      if (type !== 8 && type !== 9 && type !== 10 && type !== 18) {
        q.consume(1);
        continue;
      }
      const dataSize = (buf[1] << 16) | (buf[2] << 8) | buf[3];
      if (dataSize > MAX_TAG) {
        q.consume(1);
        continue;
      }
      const tagLen = 11 + dataSize + 4;
      if (buf.length < tagLen) break;
      if (buf.readUInt32BE(11 + dataSize) !== 11 + dataSize) {
        q.consume(1);
        continue;
      }

      let nextOff = -1;
      let pendingMore = false;
      const scanMax = Math.min(MAX_TRAILER_SCAN, buf.length - tagLen);
      for (let gap = 0; gap <= scanMax; gap++) {
        const nextPos = tagLen + gap;
        if (nextPos + 11 > buf.length) {
          pendingMore = true;
          break;
        }
        const nextType = buf[nextPos];
        if (nextType !== 8 && nextType !== 9 && nextType !== 10 && nextType !== 18) continue;
        const nextSize = (buf[nextPos + 1] << 16) | (buf[nextPos + 2] << 8) | buf[nextPos + 3];
        if (nextSize > MAX_TAG) continue;
        const nextEnd = nextPos + 11 + nextSize;
        if (nextEnd + 4 > buf.length) {
          pendingMore = true;
          continue;
        }
        if (buf.readUInt32BE(nextEnd) === 11 + nextSize) {
          nextOff = nextPos;
          break;
        }
      }
      if (nextOff < 0) {
        if (pendingMore) break;
        (out ??= []).push(Buffer.from(buf.subarray(0, tagLen)));
        q.consume(Math.min(tagLen + 16, buf.length));
        continue;
      }
      (out ??= []).push(Buffer.from(buf.subarray(0, tagLen)));
      q.consume(nextOff);
    }
    return out ?? EMPTY;
  };
}

export interface PushRoute {
  ips: Set<string>;
  onConnection(sock: net.Socket): void;
}

function normalizeIp(ip: string | undefined): string {
  return (ip ?? '').replace(/^::ffff:/, '');
}

/**
 * Shared camera push listeners. The port identifies the video track and the
 * source IP identifies the camera; each incoming connection is routed to the
 * one registered camera whose host resolves to that address.
 */
export class UnifiPushRegistry {
  private servers = new Map<number, Promise<net.Server>>();
  private routes = new Map<number, Set<PushRoute>>();
  private closed = false;

  async register(port: number, route: PushRoute): Promise<void> {
    if (this.closed) throw new Error('push registry is closed');
    let routes = this.routes.get(port);
    if (!routes) {
      routes = new Set();
      this.routes.set(port, routes);
    }
    let listening = this.servers.get(port);
    if (!listening) {
      listening = this.listen(port);
      this.servers.set(port, listening);
    }
    try {
      await listening;
      if (this.closed) throw new Error('push registry is closed');
      routes.add(route);
    } catch (err) {
      routes.delete(route);
      if (!this.routes.get(port)?.size) {
        this.routes.delete(port);
        this.servers.delete(port);
      }
      throw err;
    }
  }

  unregister(port: number, route: PushRoute) {
    const routes = this.routes.get(port);
    routes?.delete(route);
    if (routes && !routes.size) this.routes.delete(port);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.routes.clear();
    const servers = [...this.servers.values()];
    this.servers.clear();
    for (const pending of servers) {
      try {
        const server = await pending;
        await new Promise<void>((resolve) => {
          if (!server.listening) resolve();
          else server.close(() => resolve());
        });
      } catch {
        /* listener never came up */
      }
    }
  }

  private listen(port: number): Promise<net.Server> {
    return new Promise((resolve, reject) => {
      const server = net.createServer({ pauseOnConnect: true }, (sock) => this.dispatch(port, sock));
      server.once('error', reject);
      server.listen(port, '0.0.0.0', () => {
        server.removeListener('error', reject);
        server.on('error', () => {
          /* keep serving existing sockets */
        });
        resolve(server);
      });
    });
  }

  private dispatch(port: number, sock: net.Socket) {
    const ip = normalizeIp(sock.remoteAddress);
    for (const route of this.routes.get(port) ?? []) {
      if (route.ips.has(ip)) {
        try {
          route.onConnection(sock);
          if (!sock.destroyed) sock.resume();
        } catch {
          sock.destroy();
        }
        return;
      }
    }
    sock.destroy();
  }
}
