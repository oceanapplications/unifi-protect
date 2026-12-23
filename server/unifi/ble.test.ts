import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { test } from 'node:test';
import { parseBleAdvertisement } from './ble.ts';
import {
  DEFAULT_KEY,
  PROTOCOL_AUTH,
  deriveSharedKey,
  generateKeypair,
  packAuthOk,
  packDhPublicKey,
  packPacket,
  packRequest,
  unpackAuthOk,
  unpackDhPublicKey,
  unpackPacket,
  unpackResponse,
} from './ble-protocol.ts';

// First four frames of a real G6 Instant setup handshake, captured between
// the UniFi Protect iOS app and a factory-reset camera (DHPK, DHPK, AUTH, AUTH).
const CAPTURE_DHPK_PHONE =
  '003ef33e36e8ac561c94b61abd826bfd8097c830c5e8b6b487b37433f1dc68010757ebcc352686a8e0e440134345f40171bbf042b54bab0129d9d4c8e3ea';
const CAPTURE_DHPK_CAMERA =
  '003e0cc025c0365f4b12949e65b518c7ffa0c830c5e8b6b487b37432f1dc54ef3498bfdb450171c48da4cf39ba65bf093557dcd85300d179e8b4f784988a';
const CAPTURE_AUTH_CAMERA = '001ea9f8d0fae89980d5e2b2197f684085e840a219f803f07a7ed1e20ca4';
const CAPTURE_AUTH_PHONE = '001ea9f8d0fae89980d5e2b2197f684085e840a219f803f07a7ed1e20ca4';

test('BLE protocol decrypts and reproduces a real G6 Instant handshake', () => {
  const dhPhone = unpackPacket(Buffer.from(CAPTURE_DHPK_PHONE, 'hex'), 0, DEFAULT_KEY);
  assert.equal(dhPhone.seqno, 0);
  assert.equal(dhPhone.protocol, PROTOCOL_AUTH);
  const phonePublicKey = unpackDhPublicKey(dhPhone.payload);
  assert.equal(phonePublicKey.length, 32);
  assert.ok(packPacket(packDhPublicKey(phonePublicKey), PROTOCOL_AUTH, 0, DEFAULT_KEY).equals(Buffer.from(CAPTURE_DHPK_PHONE, 'hex')));

  const dhCamera = unpackPacket(Buffer.from(CAPTURE_DHPK_CAMERA, 'hex'), 0, DEFAULT_KEY);
  assert.equal(dhCamera.seqno, 0);
  assert.equal(dhCamera.protocol, PROTOCOL_AUTH);
  assert.equal(unpackDhPublicKey(dhCamera.payload).length, 32);

  const authCamera = unpackPacket(Buffer.from(CAPTURE_AUTH_CAMERA, 'hex'), 1, DEFAULT_KEY);
  assert.equal(authCamera.seqno, 1);
  assert.equal(authCamera.protocol, PROTOCOL_AUTH);
  unpackAuthOk(authCamera.payload);
  assert.ok(packPacket(packAuthOk(), PROTOCOL_AUTH, 1, DEFAULT_KEY).equals(Buffer.from(CAPTURE_AUTH_CAMERA, 'hex')));
  assert.ok(packPacket(packAuthOk(), PROTOCOL_AUTH, 1, DEFAULT_KEY).equals(Buffer.from(CAPTURE_AUTH_PHONE, 'hex')));
});

test('BLE key exchange matches the camera derivation order', () => {
  // Reference vector: X25519 with private keys 0x01..0x20 and 0x21..0x40,
  // then BLAKE2b-256 over (keymix, initiator public key, responder public key).
  const hostPrivate = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
  const devicePrivate = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 33));
  const hostPublic = Buffer.from('07a37cbc142093c8b755dc1b10e86cb426374ad16aa853ed0bdfc0b2b86d1c7c', 'hex');
  const devicePublic = Buffer.from('5869aff450549732cbaaed5e5df9b30a6da31cb0e5742bad5ad4a1a768f1a67b', 'hex');
  assert.ok(generateKeypair().publicKey.length === 32);
  const derived = deriveSharedKey(hostPrivate, hostPublic, devicePublic);
  assert.equal(derived.toString('hex'), 'b222729cc76b361b0a9f0bf1323d6c2d0602933d6c8ab980146492df70a75d71');
  assert.ok(!deriveSharedKey(hostPrivate, hostPublic, devicePublic, Buffer.from('token')).equals(derived));
  assert.ok(!deriveSharedKey(devicePrivate, devicePublic, hostPublic).equals(derived));
});

test('BLE encrypted packets survive a full sequence round-trip', () => {
  const key = Buffer.alloc(32, 0x42);
  const payload = Buffer.from(JSON.stringify({ hello: 'camera', n: 3 }));
  const packet = packPacket(payload, 3, 7, key);
  assert.equal(packet.readUInt16BE(0), packet.length);
  const unpacked = unpackPacket(packet, 7, key);
  assert.equal(unpacked.seqno, 7);
  assert.equal(unpacked.protocol, 3);
  assert.ok(unpacked.payload.equals(payload));
  assert.throws(() => unpackPacket(packet, 8, key));
});

function part(type: number, data: Buffer, compressed = false) {
  const header = Buffer.alloc(8);
  header.writeUInt8(type, 0);
  header.writeUInt8(1, 1);
  header.writeUInt8(compressed ? 1 : 0, 2);
  header.writeUInt8(0, 3);
  header.writeUInt32BE(data.length, 4);
  return Buffer.concat([header, data]);
}

test('BLE request and response framing', () => {
  const message = packRequest(4, 'POST', '/api/1.2/manage', { wifi: { ssid: 'Home', password: 'secret' } });
  const headerPart = message.subarray(0, 8);
  const headerLength = headerPart.readUInt32BE(4);
  const header = JSON.parse(message.subarray(8, 8 + headerLength).toString('utf8'));
  assert.deepEqual(header, {
    requestId: 4,
    type: 'request',
    path: '/api/1.2/manage',
    method: 'POST',
    headers: null,
  });
  const bodyOffset = 8 + headerLength;
  const bodyLength = message.readUInt32BE(bodyOffset + 4);
  const body = JSON.parse(message.subarray(bodyOffset + 8, bodyOffset + 8 + bodyLength).toString('utf8'));
  assert.deepEqual(body, { wifi: { ssid: 'Home', password: 'secret' } });

  const responseHeader = part(1, Buffer.from(JSON.stringify({ status: 200, type: 'response' })));
  const responseBody = part(2, Buffer.from(JSON.stringify({ apList: [{ essid: 'Home' }] })));
  const response = unpackResponse(Buffer.concat([responseHeader, responseBody]));
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { apList: [{ essid: 'Home' }] });

  const compressedBody = part(2, deflateSync(Buffer.from(JSON.stringify({ ok: true }))), true);
  const compressed = unpackResponse(Buffer.concat([responseHeader, compressedBody]));
  assert.deepEqual(compressed.body, { ok: true });
});

test('BLE advertisements identify UniFi setup-mode cameras', () => {
  const full = 'G6 Instant-AABBCCDDEEFF';
  // macOS sometimes repeats the local name in the advertisement payload.
  const repeated = parseBleAdvertisement({ localName: full.repeat(4), serviceUuids: ['035dc230-befb-4ca1-9d45-d9f68159104d'], rssi: -48 });
  assert.deepEqual(repeated, { name: full, model: 'G6 Instant', mac: 'AABBCCDDEEFF' });

  assert.deepEqual(parseBleAdvertisement({ localName: 'G6I-AABBCCDDEEFF', serviceUuids: [] }), {
    name: 'G6I-AABBCCDDEEFF',
    model: 'G6 Instant',
    mac: 'AABBCCDDEEFF',
  });
  assert.equal(parseBleAdvertisement({ localName: 'G4 Doorbell Pro-70A741123456' })?.model, 'G4 Doorbell Pro');
  assert.equal(parseBleAdvertisement({ localName: 'G4 Doorbell-70A741123456' })?.model, 'G4 Doorbell');

  const generic = parseBleAdvertisement({
    localName: 'G7 Instant-AABBCCDDEEFF',
    serviceUuids: ['11111111-2222-3333-4444-555555555555'],
  });
  assert.deepEqual(generic, { name: 'G7 Instant-AABBCCDDEEFF', model: 'G7 Instant', mac: 'AABBCCDDEEFF' });

  const byMac = parseBleAdvertisement({
    localName: '',
    serviceUuids: ['035dc230-befb-4ca1-9d45-d9f68159104d'],
    serviceData: { '0000252a-0000-1000-8000-00805f9b34fb': Buffer.from([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]) },
  });
  assert.equal(byMac?.mac, 'AABBCCDDEEFF');

  assert.equal(parseBleAdvertisement({ localName: 'Samsung Monitor', serviceUuids: ['035dc230-befb-4ca1-9d45-d9f68159104d'] }), null);
  assert.equal(parseBleAdvertisement({ localName: 'Random-Device' }), null);
});
