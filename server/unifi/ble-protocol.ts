/**
 * Wire protocol for UniFi cameras in Bluetooth setup mode.
 *
 * The framing, fixed bootstrap key, X25519 key exchange, MessagePack auth
 * messages and JSON-over-MessagePack API layer follow the protocol documented
 * by the open-source unifi-camera-setup / unifi-ble-client projects.
 */
import { deflateSync, inflateSync } from 'node:zlib';
import { decode, encode } from '@msgpack/msgpack';
import sodium from 'libsodium-wrappers';

export const READ_CHARACTERISTIC_UUID = 'd587c47fac6e4388a31ce6cd380ba043';
export const WRITE_CHARACTERISTIC_UUID = '9280f26ca56f43eab769d5d732e1ac67';
export const SETUP_SERVICE_UUID = '035dc230befb4ca19d45d9f68159104d';

/** Used in both directions until the X25519 exchange completes. */
export const DEFAULT_KEY = Buffer.from(
  'a781f8a4a627373b70745738cdffdd1de9ae352517c374ca9afc215c39c62637',
  'hex',
);

export const PROTOCOL_AUTH = 0;
export const PROTOCOL_API = 3;

export const MAX_PACKET_SIZE = 1024 * 1024;

export type BleMethod = 'GET' | 'POST' | 'PATCH' | 'COMMAND' | 'DELETE';

export interface BleResponse {
  header: Record<string, unknown>;
  body: any;
  status: number | undefined;
}

export class BleProtocolError extends Error {}
export class BleTimeoutError extends Error {}
/** The camera answered the request with a non-200 status (e.g. bad Wi-Fi details). */
export class BleCameraRefusedError extends Error {}

await sodium.ready;

export function createNonce(seqno: number): Buffer {
  const nonce = Buffer.alloc(24);
  nonce.writeUInt16BE(seqno & 0xffff, 0);
  return nonce;
}

function encrypt(plaintext: Buffer, seqno: number, key: Buffer): Buffer {
  return Buffer.from(sodium.crypto_secretbox_easy(plaintext, createNonce(seqno), key));
}

function decrypt(ciphertext: Buffer, seqno: number, key: Buffer): Buffer {
  try {
    return Buffer.from(sodium.crypto_secretbox_open_easy(ciphertext, createNonce(seqno), key));
  } catch {
    throw new BleProtocolError('could not decrypt packet');
  }
}

export function generateKeypair(): { privateKey: Buffer; publicKey: Buffer } {
  const pair = sodium.crypto_box_keypair();
  return { privateKey: Buffer.from(pair.privateKey), publicKey: Buffer.from(pair.publicKey) };
}

/** BLAKE2b over the X25519 shared secret and both public keys, in that order. */
export function deriveSharedKey(
  privateKey: Buffer,
  ownPublicKey: Buffer,
  peerPublicKey: Buffer,
  authKey?: Buffer | null,
): Buffer {
  if (peerPublicKey.length !== 32) throw new BleProtocolError('unexpected peer public key length');
  const keymix = Buffer.from(sodium.crypto_scalarmult(privateKey, peerPublicKey));
  const parts = [keymix, ownPublicKey, peerPublicKey];
  if (authKey) parts.push(authKey);
  return Buffer.from(sodium.crypto_generichash(32, Buffer.concat(parts), null));
}

export function packPacket(payload: Buffer, protocol: number, seqno: number, key: Buffer): Buffer {
  const plaintext = Buffer.alloc(3 + payload.length);
  plaintext.writeUInt16BE(seqno & 0xffff, 0);
  plaintext[2] = protocol;
  payload.copy(plaintext, 3);
  const ciphertext = encrypt(plaintext, seqno, key);
  const out = Buffer.alloc(2 + ciphertext.length);
  out.writeUInt16BE(out.length, 0);
  ciphertext.copy(out, 2);
  return out;
}

export function packetSize(buffer: Buffer): number {
  if (buffer.length < 2) throw new BleProtocolError('need at least 2 bytes to read a packet size');
  return buffer.readUInt16BE(0);
}

export function unpackPacket(
  packet: Buffer,
  seqno: number,
  key: Buffer,
): { seqno: number; protocol: number; payload: Buffer } {
  const total = packetSize(packet);
  if (total > MAX_PACKET_SIZE) throw new BleProtocolError(`packet too large (${total} bytes)`);
  if (packet.length < total) throw new BleProtocolError(`packet truncated: have ${packet.length}, need ${total}`);
  const plaintext = decrypt(packet.subarray(2, total), seqno, key);
  if (plaintext.length < 3) throw new BleProtocolError('packet plaintext too short');
  return {
    seqno: plaintext.readUInt16BE(0),
    protocol: plaintext[2],
    payload: plaintext.subarray(3),
  };
}

export function packDhPublicKey(publicKey: Buffer): Buffer {
  return Buffer.from(encode(['DHPK', false, new Uint8Array(publicKey)]));
}

export function unpackDhPublicKey(payload: Buffer): Buffer {
  let message: unknown;
  try {
    message = decode(payload);
  } catch {
    throw new BleProtocolError('invalid DHPK message');
  }
  if (!Array.isArray(message) || message[0] !== 'DHPK' || !(message[2] instanceof Uint8Array)) {
    throw new BleProtocolError('expected a DHPK message');
  }
  return Buffer.from(message[2]);
}

export function packAuthOk(): Buffer {
  return Buffer.from(encode(['AUTH', 'DH']));
}

export function unpackAuthOk(payload: Buffer): void {
  let message: unknown;
  try {
    message = decode(payload);
  } catch {
    throw new BleProtocolError('invalid AUTH message');
  }
  if (!Array.isArray(message) || message[0] !== 'AUTH') throw new BleProtocolError('expected an AUTH message');
}

function packPart(type: number, data: Buffer, compressed = false): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt8(type, 0); // 1 = header, 2 = body
  header.writeUInt8(1, 1); // JSON
  header.writeUInt8(compressed ? 1 : 0, 2);
  header.writeUInt8(0, 3);
  header.writeUInt32BE(data.length, 4);
  return Buffer.concat([header, data]);
}

export function packRequest(
  requestId: number,
  method: BleMethod,
  path: string,
  payload: unknown = null,
  headers: Record<string, unknown> | null = null,
  compress = false,
): Buffer {
  const header = { requestId, type: 'request', path, method, headers };
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
  let bodyBytes = Buffer.from(JSON.stringify(payload ?? null), 'utf8');
  if (compress) bodyBytes = deflateSync(bodyBytes);
  return Buffer.concat([packPart(1, headerBytes), packPart(2, bodyBytes, compress)]);
}

function unpackPart(buffer: Buffer): { type: number; format: number; compressed: boolean; data: Buffer } {
  if (buffer.length < 8) throw new BleProtocolError('truncated message part header');
  const type = buffer.readUInt8(0);
  const format = buffer.readUInt8(1);
  const compressed = buffer.readUInt8(2) !== 0;
  const size = buffer.readUInt32BE(4);
  if (buffer.length < 8 + size) throw new BleProtocolError('truncated message part');
  return { type, format, compressed, data: buffer.subarray(8, 8 + size) };
}

function decodePart(part: { format: number; compressed: boolean; data: Buffer }): unknown {
  if (part.format !== 1) throw new BleProtocolError(`unsupported message part format ${part.format}`);
  const raw = part.compressed ? inflateSync(part.data) : part.data;
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new BleProtocolError('message part was not valid JSON');
  }
}

export function unpackResponse(buffer: Buffer): BleResponse {
  const headerPart = unpackPart(buffer);
  if (headerPart.type !== 1) throw new BleProtocolError('first message part is not a header');
  const bodyPart = unpackPart(buffer.subarray(8 + headerPart.data.length));
  if (bodyPart.type !== 2) throw new BleProtocolError('second message part is not a body');
  const header = decodePart(headerPart) as Record<string, unknown>;
  const body = decodePart(bodyPart);
  return {
    header: header && typeof header === 'object' ? header : {},
    body,
    status: header && typeof header === 'object' && typeof (header as Record<string, unknown>).status === 'number'
      ? ((header as Record<string, unknown>).status as number)
      : undefined,
  };
}
