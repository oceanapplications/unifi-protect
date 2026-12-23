import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import { parseCameraAddress } from './camera-api.ts';
import { UnifiController } from './controller.ts';
import { makeDetrailer } from './flv.ts';
import { loadOrCreateUnifiIdentity } from './state.ts';

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function flvTag(type: number, timestamp: number, payload: Buffer) {
  const header = Buffer.alloc(11);
  header[0] = type;
  header[1] = (payload.length >> 16) & 0xff;
  header[2] = (payload.length >> 8) & 0xff;
  header[3] = payload.length & 0xff;
  header[4] = (timestamp >> 16) & 0xff;
  header[5] = (timestamp >> 8) & 0xff;
  header[6] = timestamp & 0xff;
  header[7] = (timestamp >> 24) & 0xff;
  const prev = Buffer.alloc(4);
  prev.writeUInt32BE(11 + payload.length, 0);
  return Buffer.concat([header, payload, prev]);
}

function randomBytes(rand: () => number, n: number, avoidTagTypes = false) {
  const out = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    let b = Math.floor(rand() * 256);
    if (avoidTagTypes) {
      const bad = [8, 9, 10, 18];
      while (bad.includes(b)) b = Math.floor(rand() * 256);
    }
    out[i] = b;
  }
  return out;
}

function flvHeader(flags = 7) {
  return Buffer.from([0x46, 0x4c, 0x56, 0x01, flags, 0x00, 0x00, 0x00, 0x09, 0x00, 0x00, 0x00, 0x00]);
}

test('detrailer reconstructs standard FLV across variable trailers and chunk boundaries', () => {
  for (let seed = 1; seed <= 4; seed++) {
    const rand = rng(seed);
    const input: Buffer[] = [flvHeader()];
    const cleanTags: Buffer[] = [];
    for (let i = 0; i < 20; i++) {
      const type = [8, 9, 10, 18][Math.floor(rand() * 4)];
      const dataSize = i % 10 === 0 ? 40_000 + Math.floor(rand() * 120_000) : Math.floor(rand() * 800);
      const tag = flvTag(type, i * 33, randomBytes(rand, dataSize));
      input.push(tag);
      cleanTags.push(tag);
      input.push(randomBytes(rand, 16 + Math.floor(rand() * 300), true));
    }
    const wire = Buffer.concat(input);
    const expected = Buffer.concat([flvHeader(5), ...cleanTags.slice(0, -1)]);
    for (const chunkSize of [13, 1400, 65_536]) {
      const detrail = makeDetrailer();
      const out: Buffer[] = [];
      for (let off = 0; off < wire.length; off += chunkSize) {
        const parts = detrail(wire.subarray(off, Math.min(wire.length, off + chunkSize)));
        for (const part of parts) out.push(Buffer.from(part));
      }
      assert.ok(Buffer.concat(out).equals(expected), `seed=${seed} chunk=${chunkSize}`);
    }
  }
});

test('detrailer tolerates a proprietary magic prefix before the FLV header', () => {
  const magic = Buffer.from('de1916154717de19167550', 'hex');
  const tag1 = flvTag(9, 0, Buffer.from([0x17, 0x00, 0, 0, 0]));
  const tag2 = flvTag(9, 40, Buffer.from([0x27, 0x01, 0, 0, 0]));
  const trailer = Buffer.alloc(16, 0x77);
  const detrail = makeDetrailer();
  const out = detrail(Buffer.concat([magic, flvHeader(), tag1, trailer, tag2, trailer]));
  assert.ok(Buffer.concat(out).equals(Buffer.concat([flvHeader(5), tag1])));
});

test('camera address parsing accepts host, host:port and bracketed IPv6', () => {
  assert.deepEqual(parseCameraAddress('192.168.1.50'), { host: '192.168.1.50', port: 443 });
  assert.deepEqual(parseCameraAddress('192.168.1.50:8443'), { host: '192.168.1.50', port: 8443 });
  assert.deepEqual(parseCameraAddress('[fe80::1]:8443'), { host: 'fe80::1', port: 8443 });
  assert.deepEqual(parseCameraAddress('camera.local'), { host: 'camera.local', port: 443 });
});

async function waitFor<T>(check: () => T | undefined, label: string, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('controller completes the avclient handshake, time sync and stream command', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-unifi-test-'));
  let controller: UnifiController | undefined;
  let ws: WebSocket | undefined;
  try {
    const identity = await loadOrCreateUnifiIdentity(path.join(dir, 'unifi.json'));
    controller = new UnifiController(0, identity.consoleId, { cert: identity.cert, key: identity.key });
    await controller.start();
    const port = controller.boundPort;
    assert.ok(port);
    const received: { fn: string; payload: Record<string, unknown>; inResponseTo?: number; messageId?: number }[] = [];
    const online = new Promise<string>((resolve) => controller!.once('online', (mac: string) => resolve(mac)));
    ws = new WebSocket(`wss://127.0.0.1:${port}/camera/1.0/ws?token=test`, ['secure_transfer'], {
      rejectUnauthorized: false,
      headers: { 'camera-mac': 'AABBCCDDEEFF', 'camera-ip': '192.0.2.50', 'adopted': 'false' },
    });
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      received.push({ fn: msg.functionName, payload: msg.payload, inResponseTo: msg.inResponseTo, messageId: msg.messageId });
    });
    await new Promise<void>((resolve, reject) => {
      ws!.once('open', () => resolve());
      ws!.once('error', reject);
    });
    assert.equal(ws.protocol, 'secure_transfer');
    ws.send(Buffer.from(JSON.stringify({ functionName: 'ubnt_avclient_hello', messageId: 7, payload: { protocolVersion: 67 } })));
    const hello = await waitFor(() => received.find((m) => m.fn === 'ubnt_avclient_hello'), 'hello reply');
    assert.equal(hello.inResponseTo, 7);
    assert.equal(hello.payload.controllerUuid, identity.consoleId);
    const agreement = await waitFor(() => received.find((m) => m.fn === 'ubnt_avclient_paramAgreement'), 'paramAgreement');
    assert.equal(agreement.payload.useHeartbeats, false);
    ws.send(
      Buffer.from(JSON.stringify({ functionName: 'ubnt_avclient_paramAgreement', inResponseTo: agreement.messageId, payload: { authToken: 'x', features: {} } })),
    );
    assert.equal(await online, 'AABBCCDDEEFF');
    assert.equal(controller.isOnline('aabbccddeeff'), true);

    controller.startStream('AABBCCDDEEFF', 'video1', '192.0.2.10', 17550, 'h264');
    const command = await waitFor(() => received.find((m) => m.fn === 'ChangeVideoSettings'), 'ChangeVideoSettings');
    const video = command.payload.video as Record<string, any>;
    assert.equal(video.video1.type, 'h264');
    assert.match(video.video1.avSerializer.destinations[0], /^tcp:\/\/192\.0\.2\.10:17550\?/);
    assert.equal(video.video1.avSerializer.parameters.withOpus, false);
    assert.equal(video.video2.avSerializer.destinations[0], 'file:///dev/null');

    ws.send(Buffer.from(JSON.stringify({ functionName: 'ubnt_avclient_timeSync', messageId: 99, payload: { timeDelta: 0 } })));
    const syncReply = await waitFor(
      () => received.find((m) => m.fn === 'ubnt_avclient_timeSync' && m.inResponseTo === 99),
      'timeSync reply',
    );
    assert.equal(typeof syncReply.payload.t1, 'number');
    assert.equal(typeof syncReply.payload.t2, 'number');
  } finally {
    try {
      ws?.terminate();
    } catch {
      /* ignore */
    }
    await controller?.stop().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
