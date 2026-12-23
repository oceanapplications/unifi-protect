import { withBindings, type Characteristic, type Noble, type Peripheral } from '@stoprocent/noble';
import { normalizeMac } from './camera-api.ts';
import {
  BleCameraRefusedError,
  BleProtocolError,
  BleTimeoutError,
  PROTOCOL_API,
  PROTOCOL_AUTH,
  READ_CHARACTERISTIC_UUID,
  WRITE_CHARACTERISTIC_UUID,
  DEFAULT_KEY,
  deriveSharedKey,
  generateKeypair,
  packAuthOk,
  packDhPublicKey,
  packPacket,
  packRequest,
  packetSize,
  unpackAuthOk,
  unpackDhPublicKey,
  unpackPacket,
  unpackResponse,
  type BleMethod,
  type BleResponse,
} from './ble-protocol.ts';

export class BleError extends Error {}

export interface BleCameraInfo {
  /** Opaque identifier used to connect: CoreBluetooth UUID on macOS, address on Linux. */
  id: string;
  name: string;
  model: string | null;
  /** Camera MAC address as 12 uppercase hex characters, when advertised. */
  mac: string | null;
  rssi: number | null;
}

export interface BleWifiNetwork {
  ssid: string;
  signal: number | null;
  encryption: string | null;
}

interface CameraAd {
  localName?: string | null;
  serviceUuids?: string[] | null;
  serviceData?: unknown;
  rssi?: number | null;
}

interface CachedPeripheral {
  peripheral: Peripheral;
  info: BleCameraInfo;
  seenAt: number;
}

const MAC_SERVICE_DATA_UUID = '0000252a-0000-1000-8000-00805f9b34fb';
const SIG_UUID_SUFFIX = '00001000800000805f9b34fb';

const KNOWN_MODELS: { prefix: string; model: string }[] = [
  { prefix: 'G3 Instant-', model: 'G3 Instant' },
  { prefix: 'G3 Micro-', model: 'G3 Micro' },
  { prefix: 'G4 Instant-', model: 'G4 Instant' },
  { prefix: 'G4 Doorbell Pro-', model: 'G4 Doorbell Pro' },
  { prefix: 'G4 Doorbell-', model: 'G4 Doorbell' },
  { prefix: 'G6 Instant-', model: 'G6 Instant' },
  // Short advertisement names seen on macOS.
  { prefix: 'G3I-', model: 'G3 Instant' },
  { prefix: 'G4I-', model: 'G4 Instant' },
  { prefix: 'G6I-', model: 'G6 Instant' },
];

// Service UUIDs from the official app's device table, used only for nameless
// advertisements that also carry the six-byte MAC service data.
const MODEL_SERVICE_UUIDS: Record<string, string> = {
  '7fd442734eb547248c61ecea476f172a': 'G3 Instant',
  '0c430d0c00ef4367bc6fca7c51e6b61f': 'G3 Instant',
  '7932561891844039a4f2af8c202dd60d': 'G3 Micro',
  '021470b2cf8640c79267f1c16a1f23dc': 'G3 Micro',
  'd3cb945e60aa4498af28f630263611b1': 'G4 Instant',
  '799b84eb1fa54f80bb6911d5acbf6f7c': 'G4 Instant',
  '04313ed38c7e4e2e9771a415cd2b4623': 'G4 Instant',
  '738d9bad947741c48d8d60a40df0d302': 'G4 Doorbell',
  '0f83bda70dd34448a332b7c37ad175be': 'G4 Doorbell',
  '048c75b4af8a499184b6dc7fc3858d3f': 'G4 Doorbell Pro',
  '772479ec60f44996886048165e18ea55': 'G4 Doorbell Pro',
  '0b478f1a7b254557a6922b25488f1985': 'G4 Doorbell Pro',
  'cbb4914dc74847e6bae2dc2e847443fd': 'G4 Doorbell Pro',
  '79fdd0a130a448f39ad23fc155e2ba15': 'G4 Doorbell Pro',
  'b64f2ca800a1d81436cb52e878d1fd27': 'G6 Instant',
};

function normalizeUuid(raw: string): string {
  return raw.toLowerCase().replace(/[^0-9a-f]/g, '');
}

function asBuffer(value: unknown): Buffer | undefined {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (Array.isArray(value)) return Buffer.from(value);
  return undefined;
}

function serviceDataEntries(serviceData: unknown): [string, Buffer][] {
  const entries: [string, Buffer][] = [];
  if (!serviceData) return entries;
  if (Array.isArray(serviceData)) {
    for (const item of serviceData) {
      if (!item || typeof item !== 'object') continue;
      const record = item as { uuid?: unknown; data?: unknown };
      if (typeof record.uuid !== 'string') continue;
      const data = asBuffer(record.data);
      if (data) entries.push([normalizeUuid(record.uuid), data]);
    }
    return entries;
  }
  if (typeof serviceData === 'object') {
    for (const [uuid, value] of Object.entries(serviceData as Record<string, unknown>)) {
      const data = asBuffer(value);
      if (data) entries.push([normalizeUuid(uuid), data]);
    }
  }
  return entries;
}

function cleanLocalName(raw: string): string {
  const text = raw.replace(/\0/g, '').trim();
  // Some macOS advertisements concatenate the local name repeatedly; take the
  // first well-formed "<model>-<12 hex>" occurrence.
  const match = /^(.+?-[0-9A-Fa-f]{12})/.exec(text);
  return match ? match[1] : text;
}

/** Identify a camera from its BLE advertisement. Returns null for unrelated devices. */
export function parseBleAdvertisement(ad: CameraAd): { name: string; model: string | null; mac: string | null } | null {
  const localName = cleanLocalName(ad.localName ?? '');
  const serviceData = serviceDataEntries(ad.serviceData);
  const macData = serviceData.find(([uuid]) => uuid === normalizeUuid(MAC_SERVICE_DATA_UUID))?.[1];
  const macFromServiceData = macData && macData.length === 6 ? macData.toString('hex').toUpperCase() : null;
  const advertisedServiceUuids = (ad.serviceUuids ?? []).map((u) => normalizeUuid(String(u))).filter(Boolean);
  const vendorUuids = advertisedServiceUuids.filter((u) => !u.endsWith(SIG_UUID_SUFFIX));

  let mac: string | null = null;
  if (localName) {
    const short = /-([0-9A-Fa-f]{12})$/.exec(localName);
    if (short) mac = short[1].toUpperCase();
  }
  if (!mac && macFromServiceData) mac = macFromServiceData;

  if (localName) {
    for (const entry of [...KNOWN_MODELS].sort((a, b) => b.prefix.length - a.prefix.length)) {
      if (localName.startsWith(entry.prefix)) {
        return { name: localName, model: entry.model, mac };
      }
    }
    const shape = /^(.+?)-[0-9A-Fa-f]{12}$/.exec(localName);
    if (shape && shape[1].trim() && (macFromServiceData || vendorUuids.length)) {
      return { name: localName, model: shape[1].trim(), mac };
    }
    return null;
  }

  if (macFromServiceData) {
    for (const uuid of advertisedServiceUuids) {
      const model = MODEL_SERVICE_UUIDS[uuid];
      if (model) return { name: model, model, mac: macFromServiceData };
    }
    if (vendorUuids.length) return { name: 'UniFi camera', model: null, mac: macFromServiceData };
  }
  return null;
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new BleTimeoutError(message)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

function friendlyBluetoothError(err: unknown, action: string): BleError {
  if (err instanceof BleError) return err;
  const message = errorText(err);
  if (/unauthori[sz]ed|permission|privacy|not allowed/i.test(message)) {
    return new BleError(
      'Bluetooth access was denied. Allow the application running Vigil (for example Terminal or Node) to use Bluetooth in System Settings → Privacy & Security → Bluetooth, then try again.',
    );
  }
  if (/powered off|poweredoff|unknown/i.test(message)) {
    return new BleError('Bluetooth is turned off or unavailable on this machine.');
  }
  if (/unsupported/i.test(message)) {
    return new BleError('This system does not support Bluetooth Low Energy.');
  }
  return new BleError(`Could not ${action}: ${message}`);
}

interface PendingRequest {
  resolve: (response: BleResponse) => void;
  reject: (error: Error) => void;
}

type AuthState = 'init' | 'key-sent' | 'key-received' | 'ready';

class BleCameraClient {
  private peripheral: Peripheral;
  private notifyCharacteristic: Characteristic | null = null;
  private writeCharacteristic: Characteristic | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  private incoming = Buffer.alloc(0);
  private recvSeq = 0;
  private sendSeq = 0;
  private sendKey: Buffer<ArrayBufferLike> = DEFAULT_KEY;
  private recvKey: Buffer<ArrayBufferLike> = DEFAULT_KEY;
  private privateKey: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private publicKey: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private sharedKey: Buffer<ArrayBufferLike> | null = null;
  private authState: AuthState = 'init';
  private authWaiters: { resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout } | null = null;

  private pending = new Map<number, PendingRequest>();
  private requestId = 0;
  private authenticated = false;

  constructor(peripheral: Peripheral) {
    this.peripheral = peripheral;
  }

  private onData = (data: Buffer) => {
    this.incoming = this.incoming.length ? Buffer.concat([this.incoming, Buffer.from(data)]) : Buffer.from(data);
    while (this.incoming.length >= 2) {
      let total: number;
      try {
        total = packetSize(this.incoming);
      } catch {
        this.incoming = Buffer.alloc(0);
        return;
      }
      if (total < 3 || total > 2 * 1024 * 1024) {
        this.incoming = Buffer.alloc(0);
        return;
      }
      if (this.incoming.length < total) return;
      const packet = this.incoming.subarray(0, total);
      this.incoming = this.incoming.subarray(total);
      this.handlePacket(packet);
    }
  };

  private handlePacket(packet: Buffer) {
    let unpacked: { seqno: number; protocol: number; payload: Buffer };
    try {
      unpacked = unpackPacket(packet, this.recvSeq, this.recvKey);
    } catch {
      // Leftover frame from an earlier session, or noise; ignore like the reference client.
      return;
    }
    this.recvSeq = (unpacked.seqno + 1) & 0xffff;

    if (unpacked.protocol === PROTOCOL_AUTH) {
      if (this.authState === 'key-sent') {
        try {
          const peerPublicKey = unpackDhPublicKey(unpacked.payload);
          this.sharedKey = deriveSharedKey(this.privateKey, this.publicKey, peerPublicKey, null);
          this.authState = 'key-received';
        } catch (err) {
          this.failAuth(err instanceof Error ? err : new BleError(String(err)));
        }
        return;
      }
      if (this.authState === 'key-received') {
        try {
          unpackAuthOk(unpacked.payload);
          this.recvKey = this.sharedKey!;
          this.authState = 'ready';
          this.resolveAuth();
        } catch (err) {
          this.failAuth(err instanceof Error ? err : new BleError(String(err)));
        }
      }
      return;
    }

    if (unpacked.protocol === PROTOCOL_API) {
      const waiter = this.pending.get(unpacked.seqno);
      if (!waiter) return;
      this.pending.delete(unpacked.seqno);
      try {
        waiter.resolve(unpackResponse(unpacked.payload));
      } catch (err) {
        waiter.reject(err instanceof Error ? err : new BleError(String(err)));
      }
    }
  }

  private resolveAuth() {
    const waiter = this.authWaiters;
    if (!waiter) return;
    this.authWaiters = null;
    clearTimeout(waiter.timer);
    waiter.resolve();
  }

  private failAuth(error: Error) {
    const waiter = this.authWaiters;
    if (!waiter) return;
    this.authWaiters = null;
    clearTimeout(waiter.timer);
    waiter.reject(error);
  }

  async open(): Promise<void> {
    try {
      await withTimeout(this.peripheral.connectAsync(), 20_000, 'Timed out connecting to the camera over Bluetooth.');
    } catch (err) {
      throw friendlyBluetoothError(err, 'connect to the camera over Bluetooth');
    }
    let characteristics: Characteristic[];
    try {
      const discovered = await withTimeout(
        this.peripheral.discoverAllServicesAndCharacteristicsAsync(),
        20_000,
        'Timed out discovering the camera\'s Bluetooth setup service.',
      );
      characteristics = discovered.characteristics;
    } catch (err) {
      await this.close().catch(() => {});
      throw friendlyBluetoothError(err, 'discover the camera\'s Bluetooth setup service');
    }

    const normalizedNotify = normalizeUuid(READ_CHARACTERISTIC_UUID);
    const normalizedWrite = normalizeUuid(WRITE_CHARACTERISTIC_UUID);
    const notify = characteristics.find((c) => normalizeUuid(c.uuid) === normalizedNotify);
    const write = characteristics.find((c) => normalizeUuid(c.uuid) === normalizedWrite);
    if (!notify || !write) {
      await this.close().catch(() => {});
      throw new BleError('The camera does not expose the expected Bluetooth setup characteristics. It may not be in setup mode.');
    }
    this.notifyCharacteristic = notify;
    this.writeCharacteristic = write;
    notify.on('data', this.onData);
    try {
      await withTimeout(notify.subscribeAsync(), 10_000, 'Timed out subscribing to camera notifications.');
    } catch (err) {
      await this.close().catch(() => {});
      throw friendlyBluetoothError(err, 'subscribe to the camera\'s Bluetooth notifications');
    }
  }

  async close(): Promise<void> {
    this.authenticated = false;
    this.failAuth(new BleError('Bluetooth connection closed'));
    for (const [, waiter] of this.pending) waiter.reject(new BleError('Bluetooth connection closed'));
    this.pending.clear();
    const notify = this.notifyCharacteristic;
    if (notify) {
      notify.removeListener('data', this.onData);
      try {
        await withTimeout(notify.unsubscribeAsync(), 2000, 'unsubscribe timed out');
      } catch {
        /* ignore */
      }
    }
    this.notifyCharacteristic = null;
    this.writeCharacteristic = null;
    try {
      await withTimeout(this.peripheral.disconnectAsync(), 5000, 'disconnect timed out');
    } catch {
      /* ignore */
    }
  }

  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(fn);
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async writePayload(payload: Buffer, protocol: number): Promise<number> {
    return this.enqueueWrite(async () => {
      if (!this.writeCharacteristic) throw new BleError('Bluetooth connection is not open');
      const seqno = this.sendSeq;
      const packet = packPacket(payload, protocol, seqno, this.sendKey);
      this.sendSeq = (seqno + 1) & 0xffff;
      try {
        await withTimeout(this.writeCharacteristic.writeAsync(packet, false), 15_000, 'Timed out writing to the camera.');
      } catch (err) {
        if (err instanceof BleError) throw err;
        throw friendlyBluetoothError(err, 'write to the camera over Bluetooth');
      }
      return seqno;
    });
  }

  async authenticate(timeoutMs = 30_000): Promise<void> {
    if (!this.notifyCharacteristic || !this.writeCharacteristic) throw new BleError('Bluetooth connection is not open');
    this.authState = 'init';
    this.recvSeq = 0;
    this.sendSeq = 0;
    this.sendKey = DEFAULT_KEY;
    this.recvKey = DEFAULT_KEY;
    const pair = generateKeypair();
    this.privateKey = pair.privateKey;
    this.publicKey = pair.publicKey;

    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.authWaiters) {
          this.authWaiters = null;
          reject(new BleTimeoutError('Timed out during the camera\'s Bluetooth key exchange. The camera may need a moment; try again.'));
        }
      }, timeoutMs);
      timer.unref?.();
      this.authWaiters = { resolve, reject, timer };
    });
    this.authState = 'key-sent';
    try {
      await this.writePayload(packDhPublicKey(this.publicKey), PROTOCOL_AUTH);
      await done;
      // Confirm with the bootstrap key, then switch outgoing traffic to the derived session key.
      await this.writePayload(packAuthOk(), PROTOCOL_AUTH);
      this.sendKey = this.sharedKey!;
      this.authenticated = true;
    } catch (err) {
      this.failAuth(err instanceof Error ? err : new BleError(String(err)));
      throw err instanceof BleTimeoutError ? err : friendlyBluetoothError(err, 'authenticate with the camera');
    }
  }

  async request(
    method: BleMethod,
    path: string,
    payload: unknown = null,
    timeoutMs = 30_000,
  ): Promise<BleResponse> {
    if (!this.authenticated) throw new BleError('Not authenticated with the camera');
    const requestId = this.requestId;
    this.requestId += 1;
    const message = packRequest(requestId, method, path, payload, null, false);

    return this.enqueueWrite(async () => {
      if (!this.writeCharacteristic) throw new BleError('Bluetooth connection is not open');
      const seqno = this.sendSeq;
      const packet = packPacket(message, PROTOCOL_API, seqno, this.sendKey);
      this.sendSeq = (seqno + 1) & 0xffff;
      const response = new Promise<BleResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(seqno);
          reject(new BleTimeoutError(`No response from the camera for ${method} ${path}.`));
        }, timeoutMs);
        timer.unref?.();
        this.pending.set(seqno, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
      });
      try {
        await withTimeout(this.writeCharacteristic.writeAsync(packet, false), 15_000, 'Timed out writing to the camera.');
      } catch (err) {
        const waiter = this.pending.get(seqno);
        this.pending.delete(seqno);
        waiter?.reject(err instanceof Error ? err : new BleError(String(err)));
        if (err instanceof BleError) throw err;
        throw friendlyBluetoothError(err, 'write to the camera over Bluetooth');
      }
      return response;
    });
  }

  private assertOk(response: BleResponse, what: string): void {
    if (response.status === undefined || response.status === 200) return;
    const body = response.body && typeof response.body === 'object' ? (response.body as Record<string, unknown>) : {};
    const detail =
      typeof body.error === 'string'
        ? body.error
        : typeof body.message === 'string'
          ? body.message
          : typeof response.header.error === 'string'
            ? response.header.error
            : JSON.stringify(response.body ?? response.header).slice(0, 240);
    throw new BleCameraRefusedError(`${what} (status ${response.status})${detail ? `: ${detail}` : ''}`);
  }

  async accessPoints(): Promise<BleWifiNetwork[]> {
    const response = await this.request('GET', '/api/1.2/ap', null, 25_000);
    this.assertOk(response, 'The camera could not scan Wi-Fi networks');
    const list = response.body && typeof response.body === 'object' ? (response.body as Record<string, unknown>).apList : null;
    if (!Array.isArray(list)) return [];
    const strongest = new Map<string, BleWifiNetwork>();
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const ap = item as Record<string, unknown>;
      const ssid = String(ap.essid ?? ap.ssid ?? ap.name ?? '').trim();
      if (!ssid) continue;
      const rawSignal = ap.signalLevel ?? ap.signal ?? ap.rssi;
      const signal = typeof rawSignal === 'number' && Number.isFinite(rawSignal) ? rawSignal : null;
      const encryption = typeof ap.encryption === 'string' ? ap.encryption : typeof ap.security === 'string' ? ap.security : null;
      const existing = strongest.get(ssid);
      if (!existing || (signal ?? -999) > (existing.signal ?? -999)) {
        strongest.set(ssid, { ssid, signal, encryption });
      }
    }
    return [...strongest.values()].sort((a, b) => (b.signal ?? -999) - (a.signal ?? -999));
  }

  async configureWifi(ssid: string, password: string, management: Record<string, unknown>): Promise<void> {
    const response = await this.request(
      'POST',
      '/api/1.2/manage',
      { mgmt: management, wifi: { ssid, password } },
      60_000,
    );
    this.assertOk(response, 'The camera rejected the Wi-Fi setup');
  }
}

class BleSetup {
  private busy = false;
  private noble: Noble | null = null;
  private peripherals = new Map<string, CachedPeripheral>();

  private getNoble(): Noble {
    if (!this.noble) {
      try {
        this.noble = withBindings('default');
      } catch (err) {
        throw friendlyBluetoothError(err, 'start Bluetooth');
      }
    }
    return this.noble;
  }

  private async poweredNoble(): Promise<Noble> {
    const noble = this.getNoble();
    try {
      await noble.waitForPoweredOnAsync(10_000);
    } catch (err) {
      const state = noble.state;
      if (state === 'unauthorized') {
        throw new BleError(
          'Bluetooth access was denied. Allow the application running Vigil (for example Terminal or Node) to use Bluetooth in System Settings → Privacy & Security → Bluetooth, then try again.',
        );
      }
      if (state === 'poweredOff') throw new BleError('Bluetooth is turned off on this machine.');
      if (state === 'unsupported') throw new BleError('This system does not support Bluetooth Low Energy.');
      throw friendlyBluetoothError(err, 'start Bluetooth');
    }
    if (noble.state !== 'poweredOn') {
      throw new BleError(`Bluetooth is not ready (${noble.state}).`);
    }
    return noble;
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.busy) throw new BleError('Bluetooth is busy with another scan or setup. Wait for it to finish and try again.');
    this.busy = true;
    try {
      return await fn();
    } finally {
      this.busy = false;
    }
  }

  private describePeripheral(peripheral: Peripheral): { id: string; info: Omit<BleCameraInfo, 'id'> } | null {
    const ad = peripheral.advertisement ?? ({} as CameraAd);
    const localName = ad.localName ?? (peripheral as unknown as { name?: string }).name ?? '';
    const parsed = parseBleAdvertisement({
      localName,
      serviceUuids: ad.serviceUuids,
      serviceData: ad.serviceData,
      rssi: peripheral.rssi,
    });
    if (!parsed) return null;
    const id = peripheral.id || peripheral.address;
    if (!id) return null;
    return {
      id,
      info: {
        name: parsed.name,
        model: parsed.model,
        mac: parsed.mac,
        rssi: typeof peripheral.rssi === 'number' ? peripheral.rssi : null,
      },
    };
  }

  private async scanLocked(timeoutMs: number): Promise<BleCameraInfo[]> {
    const noble = await this.poweredNoble();
    const found = new Map<string, CachedPeripheral>();
    const onDiscover = (peripheral: Peripheral) => {
      const described = this.describePeripheral(peripheral);
      if (!described) return;
      const info: BleCameraInfo = { id: described.id, ...described.info };
      found.set(described.id, { peripheral, info, seenAt: Date.now() });
    };

    noble.on('discover', onDiscover);
    try {
      await noble.startScanningAsync([], true);
    } catch (err) {
      noble.removeListener('discover', onDiscover);
      throw friendlyBluetoothError(err, 'scan for Bluetooth cameras');
    }
    try {
      await sleep(timeoutMs);
    } finally {
      noble.removeListener('discover', onDiscover);
      try {
        await noble.stopScanningAsync();
      } catch {
        /* ignore */
      }
    }

    const now = Date.now();
    for (const [id, entry] of found) this.peripherals.set(id, { ...entry, seenAt: now });
    return [...found.values()].map((entry) => entry.info).sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999));
  }

  async scanCameras(timeoutMs = 7000): Promise<BleCameraInfo[]> {
    const bounded = Math.min(15_000, Math.max(2000, Math.round(timeoutMs)));
    return this.exclusive(async () => {
      this.pruneCache();
      return this.scanLocked(bounded);
    });
  }

  private pruneCache() {
    const cutoff = Date.now() - 10 * 60_000;
    for (const [id, entry] of this.peripherals) {
      if (entry.seenAt < cutoff) this.peripherals.delete(id);
    }
  }

  private async resolvePeripheralLocked(address: string): Promise<CachedPeripheral> {
    const wanted = address.trim();
    if (!wanted) throw new BleError('Choose a camera first.');
    let entry = this.peripherals.get(wanted);
    const byMac = [...this.peripherals.values()].find((e) => e.info.mac && e.info.mac === normalizeMac(wanted));
    if (!entry && byMac) entry = byMac;
    if (!entry || Date.now() - entry.seenAt > 3 * 60_000) {
      this.pruneCache();
      await this.scanLocked(5000);
      entry = this.peripherals.get(wanted);
      if (!entry) {
        const mac = normalizeMac(wanted);
        entry = [...this.peripherals.values()].find((e) => e.info.mac && e.info.mac === mac);
      }
    }
    if (!entry) {
      throw new BleError(
        'That camera is no longer in Bluetooth setup mode. Make sure it is powered on and factory reset (its LED should be pulsing), then scan again.',
      );
    }
    return entry;
  }

  async scanNetworks(address: string): Promise<BleWifiNetwork[]> {
    return this.exclusive(async () => {
      const entry = await this.resolvePeripheralLocked(address);
      const client = new BleCameraClient(entry.peripheral);
      try {
        await client.open();
        await client.authenticate();
        return await client.accessPoints();
      } catch (err) {
        if (err instanceof BleError) throw err;
        if (err instanceof BleCameraRefusedError || err instanceof BleTimeoutError || err instanceof BleProtocolError) {
          throw new BleError(`${err.message} The camera's Wi-Fi radio may be busy or not working; you can still type the network name by hand.`);
        }
        throw friendlyBluetoothError(err, 'read Wi-Fi networks from the camera');
      } finally {
        await client.close().catch(() => {});
      }
    });
  }

  async provision(
    address: string,
    ssid: string,
    password: string,
    management: Record<string, unknown>,
  ): Promise<{ mac: string; status: 'ok' | 'no_answer' }> {
    return this.exclusive(async () => {
      const entry = await this.resolvePeripheralLocked(address);
      const mac = entry.info.mac;
      if (!mac) throw new BleError('Could not determine the camera\'s MAC address from its Bluetooth advertisement.');
      let client = new BleCameraClient(entry.peripheral);
      let lastError: Error | null = null;
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          if (attempt > 0) await sleep(2000);
          try {
            await client.open();
            await client.authenticate();
            try {
              await client.configureWifi(ssid, password, management);
              return { mac, status: 'ok' };
            } catch (err) {
              if (err instanceof BleTimeoutError) {
                // Silence usually means the camera is busy joining the network;
                // do not re-send and confuse the radio.
                return { mac, status: 'no_answer' };
              }
              throw err;
            }
          } catch (err) {
            if (err instanceof BleCameraRefusedError || err instanceof BleProtocolError) throw err;
            lastError = err instanceof Error ? err : new BleError(String(err));
          } finally {
            await client.close().catch(() => {});
          }
          if (attempt === 0) client = new BleCameraClient(entry.peripheral);
        }
        throw friendlyBluetoothError(lastError ?? new BleError('Bluetooth setup failed'), 'send Wi-Fi details to the camera');
      } finally {
        await client.close().catch(() => {});
      }
    });
  }

  stop() {
    try {
      this.noble?.stop();
    } catch {
      /* ignore */
    }
    this.noble = null;
  }
}

export const unifiBle = new BleSetup();
