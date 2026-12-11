// Round-trip tests for decryptAuthToken (device-token seal v:1 legacy + v:2
// PBKDF2). The test encrypts with the same noble primitives the desktop uses.
//
// Deliberately NOT covered here (verified at the main session instead, to
// keep CI fast):
//   - v:2 with missing/invalid iter falling back to the 600_000 default
//     (that would need a real 600k-iteration encryption in the test);
//   - v:2 iter above the 2_000_000 cap being clamped (a 2M-iteration encrypt
//     would take seconds).
// Only the protocol-locking cases below are asserted.

// socketService transitively imports storageService (AsyncStorage/Keychain
// native modules); mock it so the real module loads under plain node jest,
// same approach as screens-load.test.tsx.
jest.mock('../services/storageService', () => ({
  getLastServer: jest.fn().mockResolvedValue(null),
  saveLastServer: jest.fn().mockResolvedValue(undefined),
  getDeviceId: jest.fn().mockResolvedValue('test-device-id'),
  saveAuthToken: jest.fn().mockResolvedValue(undefined),
  getAuthToken: jest.fn().mockResolvedValue(null),
  clearAuthToken: jest.fn().mockResolvedValue(undefined),
  getSettings: jest.fn().mockResolvedValue(null),
  saveSettings: jest.fn().mockResolvedValue(undefined),
}));

import { describe, it, expect } from '@jest/globals';
import { gcm } from '@noble/ciphers/aes.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { pbkdf2Async } from '@noble/hashes/pbkdf2.js';
import { decryptAuthToken } from '../services/socketService';

const PAIRING_CODE = 'ABC123';
const TOKEN = 'device-token-0123456789abcdef';

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return global.btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = global.atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

// v:2 seal exactly as the desktop does it: PBKDF2-HMAC-SHA256 over the UTF-8
// pairing code with the raw 16-byte salt, then AES-256-GCM (ciphertext‖tag).
async function sealV2(plaintext: string, iter: number) {
  const salt = new Uint8Array(16);
  for (let i = 0; i < salt.length; i++) salt[i] = (i * 37 + 11) & 0xff;
  const nonce = new Uint8Array(12);
  for (let i = 0; i < nonce.length; i++) nonce[i] = (i * 53 + 7) & 0xff;
  const key = await pbkdf2Async(sha256, new TextEncoder().encode(PAIRING_CODE), salt, {
    c: iter,
    dkLen: 32,
  });
  const payload = gcm(key, nonce).encrypt(new TextEncoder().encode(plaintext));
  return {
    v: 2,
    salt: toBase64(salt),
    nonce: toBase64(nonce),
    payload: toBase64(payload),
    iter,
  };
}

// v:1 seal exactly as old desktops did it: key = SHA-256 of
// `${pairingCode}:${saltBase64String}` (salt as a base64 STRING, not bytes).
function sealV1(plaintext: string) {
  const saltBytes = new Uint8Array(16);
  for (let i = 0; i < saltBytes.length; i++) saltBytes[i] = (i * 91 + 3) & 0xff;
  const salt = toBase64(saltBytes);
  const nonce = new Uint8Array(12);
  for (let i = 0; i < nonce.length; i++) nonce[i] = (i * 29 + 5) & 0xff;
  const key = sha256(new TextEncoder().encode(`${PAIRING_CODE}:${salt}`));
  const payload = gcm(key, nonce).encrypt(new TextEncoder().encode(plaintext));
  return { v: 1, salt, nonce: toBase64(nonce), payload: toBase64(payload) };
}

describe('decryptAuthToken', () => {
  it('decrypts a v:2 PBKDF2-sealed token (iter=1000)', async () => {
    const cipher = await sealV2(TOKEN, 1000);
    await expect(decryptAuthToken(cipher, PAIRING_CODE)).resolves.toBe(TOKEN);
  });

  it('decrypts a legacy v:1-sealed token (byte-exact old scheme)', async () => {
    const cipher = sealV1(TOKEN);
    await expect(decryptAuthToken(cipher, PAIRING_CODE)).resolves.toBe(TOKEN);
  });

  it('rejects an unsupported cipher version', async () => {
    const cipher = { ...(await sealV2(TOKEN, 1000)), v: 3 };
    await expect(decryptAuthToken(cipher, PAIRING_CODE)).rejects.toThrow(
      'Unsupported authTokenCipher version: 3',
    );
  });

  it('rejects a v:2 payload with a tampered byte (GCM auth)', async () => {
    const cipher = await sealV2(TOKEN, 1000);
    const payload = fromBase64(cipher.payload);
    payload[0] ^= 0xff;
    const tampered = { ...cipher, payload: toBase64(payload) };
    await expect(decryptAuthToken(tampered, PAIRING_CODE)).rejects.toThrow();
  });
});
