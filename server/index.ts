import http from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { config } from './config.ts';
import { sessionFromRequest } from './auth.ts';
import { HttpError, readBody, sendJson, serveStatic, type Ctx } from './http.ts';
import { router } from './routes.ts';
import { cameras } from './manager.ts';
import { unifiBle } from './unifi/ble.ts';
import { hub, type HubMessage } from './hub.ts';
import type { LiveClient } from './camera.ts';

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const pathname = url.pathname;
  try {
    if (!pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      return serveStatic(req, res, config.webDist, pathname);
    }
    const match = router.match(req.method ?? 'GET', pathname);
    if (!match) throw new HttpError(404, 'Not found');
    const user = sessionFromRequest(req);
    if (!match.route.public && !user) throw new HttpError(401, 'Not signed in');
    // Basic CSRF defence for cookie-authenticated writes.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) throw new HttpError(403, 'Cross-origin request blocked');
    }
    const ctx: Ctx = {
      req,
      res,
      params: match.params,
      query: url.searchParams,
      user,
      body: <T>() => readBody<T>(req),
    };
    const result = await match.route.handler(ctx);
    if (!res.headersSent && result !== undefined) sendJson(res, 200, result);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) console.error(err);
    if (!res.headersSent) sendJson(res, status, { error: err instanceof Error ? err.message : 'Internal error' });
    else res.end();
  }
});

// ---------- websockets ----------

const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const user = sessionFromRequest(req);
  if (!user) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  const live = /^\/api\/cameras\/([^/]+)\/live$/.exec(url.pathname);
  if (live) {
    const worker = cameras.get(live[1]);
    if (!worker) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => attachLive(ws, live[1]));
    return;
  }
  if (url.pathname === '/api/ws') {
    wss.handleUpgrade(req, socket, head, (ws) => attachUpdates(ws));
    return;
  }
  socket.destroy();
});

function attachLive(ws: WebSocket, cameraId: string) {
  const worker = cameras.get(cameraId);
  if (!worker) return ws.close();
  const client: LiveClient = {
    send: (data) => {
      if (ws.readyState === ws.OPEN) ws.send(data);
    },
    bufferedAmount: () => ws.bufferedAmount,
    waitingForKeyframe: true,
  };
  worker.addClient(client);
  ws.on('close', () => cameras.get(cameraId)?.removeClient(client));
  ws.on('error', () => ws.close());
}

function attachUpdates(ws: WebSocket) {
  const listener = (msg: HubMessage) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };
  hub.on('message', listener);
  const ping = setInterval(() => ws.readyState === ws.OPEN && ws.ping(), 25_000);
  ws.on('close', () => {
    hub.off('message', listener);
    clearInterval(ping);
  });
  ws.on('error', () => ws.close());
}

// ---------- lifecycle ----------

await cameras.boot();
server.listen(config.port, config.host, () => {
  console.log(`Vigil NVR ${config.version} listening on http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`);
  console.log(`Data directory: ${config.dataDir}`);
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('Shutting down…');
  server.close();
  for (const ws of wss.clients) ws.terminate();
  unifiBle.stop();
  await cameras.shutdown();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
