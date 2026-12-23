import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SessionUser } from './auth.ts';

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  query: URLSearchParams;
  user: SessionUser | null;
  body: <T = Record<string, unknown>>() => Promise<T>;
}

export type Handler = (ctx: Ctx) => unknown | Promise<unknown>;

interface Route {
  method: string;
  re: RegExp;
  keys: string[];
  handler: Handler;
  public: boolean;
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class Router {
  private routes: Route[] = [];

  add(method: string, pattern: string, handler: Handler, opts: { public?: boolean } = {}) {
    const keys: string[] = [];
    const re = new RegExp(
      '^' +
        pattern.replace(/:(\w+)/g, (_m, k: string) => {
          keys.push(k);
          return '([^/]+)';
        }) +
        '$',
    );
    this.routes.push({ method, re, keys, handler, public: Boolean(opts.public) });
  }
  get(p: string, h: Handler, o?: { public?: boolean }) {
    this.add('GET', p, h, o);
  }
  post(p: string, h: Handler, o?: { public?: boolean }) {
    this.add('POST', p, h, o);
  }
  patch(p: string, h: Handler, o?: { public?: boolean }) {
    this.add('PATCH', p, h, o);
  }
  delete(p: string, h: Handler, o?: { public?: boolean }) {
    this.add('DELETE', p, h, o);
  }

  match(method: string, pathname: string) {
    for (const r of this.routes) {
      if (r.method !== method && !(method === 'HEAD' && r.method === 'GET')) continue;
      const m = r.re.exec(pathname);
      if (!m) continue;
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
      return { route: r, params };
    }
    return null;
  }
}

export function readBody<T>(req: IncomingMessage, limit = 1024 * 1024): Promise<T> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({} as T);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T);
      } catch {
        reject(new HttpError(400, 'Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

export function sendJson(res: ServerResponse, status: number, data: unknown) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.mp4': 'video/mp4',
  '.woff2': 'font/woff2',
};

/** Serve a file with HTTP Range support (required for seeking in <video>). */
export function sendFile(
  req: IncomingMessage,
  res: ServerResponse,
  file: string,
  opts: { cache?: string; downloadName?: string } = {},
) {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error('not a file');
  } catch {
    throw new HttpError(404, 'Not found');
  }
  const headers: Record<string, string | number> = {
    'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': opts.cache ?? 'no-cache',
    'Last-Modified': stat.mtime.toUTCString(),
  };
  if (opts.downloadName) headers['Content-Disposition'] = `attachment; filename="${opts.downloadName}"`;

  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!m) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      return res.end();
    }
    let start = m[1] ? parseInt(m[1], 10) : stat.size - parseInt(m[2], 10);
    let end = m[1] && m[2] ? parseInt(m[2], 10) : stat.size - 1;
    if (!m[1]) end = stat.size - 1;
    start = Math.max(0, start);
    end = Math.min(end, stat.size - 1);
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      return res.end();
    }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

/** Serve the built single-page app, falling back to index.html for client routes. */
export function serveStatic(req: IncomingMessage, res: ServerResponse, distDir: string, pathname: string) {
  const index = path.join(distDir, 'index.html');
  if (!fs.existsSync(index)) {
    res.writeHead(503, { 'Content-Type': 'text/plain' });
    res.end('Web UI not built. Run `npm run build`, or use `npm run dev` during development.');
    return;
  }
  const safe = path.normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '');
  const file = path.join(distDir, safe);
  if (file.startsWith(distDir) && fs.existsSync(file) && fs.statSync(file).isFile()) {
    const immutable = safe.startsWith(`${path.sep}assets${path.sep}`) || safe.startsWith('/assets/');
    return sendFile(req, res, file, { cache: immutable ? 'public, max-age=31536000, immutable' : 'no-cache' });
  }
  return sendFile(req, res, index, { cache: 'no-cache' });
}
