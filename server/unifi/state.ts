import crypto, { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const forge = require('node-forge') as any;

export interface UnifiIdentity {
  /** Stable controller UUID advertised in the avclient hello. */
  consoleId: string;
  cert: string;
  key: string;
}

function validIdentity(v: unknown): v is UnifiIdentity {
  if (!v || typeof v !== 'object') return false;
  const id = v as Partial<UnifiIdentity>;
  if (typeof id.consoleId !== 'string' || !/^[0-9a-f-]{36}$/i.test(id.consoleId)) return false;
  if (typeof id.cert !== 'string' || !id.cert.includes('BEGIN CERTIFICATE')) return false;
  if (typeof id.key !== 'string' || !id.key.includes('BEGIN PRIVATE KEY')) return false;
  try {
    const cert = new X509Certificate(id.cert);
    const key = crypto.createPrivateKey(id.key);
    if (!cert.checkPrivateKey(key)) return false;
    // Never keep an expired or nearly-expired identity: cameras may pin it.
    if (Date.parse(cert.validTo) < Date.now() + 30 * 24 * 60 * 60 * 1000) return false;
    return true;
  } catch {
    return false;
  }
}

function generateRsaPair(): Promise<{ publicKey: string; privateKey: string }> {
  return new Promise((resolve, reject) => {
    crypto.generateKeyPair(
      'rsa',
      {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      },
      (error, publicKey, privateKey) => (error ? reject(error) : resolve({ publicKey, privateKey })),
    );
  });
}

async function generateIdentity(): Promise<UnifiIdentity> {
  const pair = await generateRsaPair();
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.publicKeyFromPem(pair.publicKey);
  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  if (!serial.some(Boolean)) serial[serial.length - 1] = 1;
  cert.serialNumber = serial.toString('hex');
  cert.validity.notBefore = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const notAfter = new Date();
  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + 10);
  cert.validity.notAfter = notAfter;
  const attrs = [{ name: 'commonName', value: 'UniFiVideo' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames: [{ type: 2, value: 'UniFiVideo' }] },
    { name: 'subjectKeyIdentifier' },
  ]);
  cert.sign(forge.pki.privateKeyFromPem(pair.privateKey), forge.md.sha256.create());
  return {
    consoleId: crypto.randomUUID(),
    cert: forge.pki.certificateToPem(cert),
    key: pair.privateKey,
  };
}

/**
 * Load the persistent controller identity (console UUID + self-signed TLS cert).
 * Cameras may pin the certificate during adoption, so it must stay stable across
 * restarts. Stored with owner-only permissions in the data directory.
 */
export async function loadOrCreateUnifiIdentity(statePath: string): Promise<UnifiIdentity> {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (validIdentity(parsed)) return parsed;
  } catch {
    /* first run or unreadable state */
  }
  const identity = await generateIdentity();
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(identity, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, statePath);
  try {
    fs.chmodSync(statePath, 0o600);
  } catch {
    /* best effort on filesystems without POSIX modes */
  }
  return identity;
}
