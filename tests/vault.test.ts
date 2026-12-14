import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Vault } from '../src/crypto/vault.js';

const key = () => randomBytes(32).toString('base64');

describe('Vault', () => {
  it('round-trips a secret', () => {
    const v = new Vault(key());
    const sealed = v.seal('tenant-1', 'hunter2');
    expect(sealed.ciphertext).not.toContain('hunter2');
    expect(v.open('tenant-1', sealed)).toBe('hunter2');
  });

  it('uses a fresh IV each time', () => {
    const v = new Vault(key());
    expect(v.seal('t', 'x').iv).not.toBe(v.seal('t', 'x').iv);
  });

  it('refuses to decrypt for a different tenant', () => {
    const v = new Vault(key());
    const sealed = v.seal('tenant-1', 'secret');
    expect(() => v.open('tenant-2', sealed)).toThrow('Could not decrypt');
  });

  it('detects tampering', () => {
    const v = new Vault(key());
    const sealed = v.seal('t', 'secret');
    const bytes = Buffer.from(sealed.ciphertext, 'base64');
    bytes[0] = bytes[0]! ^ 0xff;
    expect(() => v.open('t', { ...sealed, ciphertext: bytes.toString('base64') })).toThrow('Could not decrypt');
  });

  it('refuses to decrypt with a different master key', () => {
    const sealed = new Vault(key()).seal('t', 'secret');
    expect(() => new Vault(key()).open('t', sealed)).toThrow('Could not decrypt');
  });

  it('accepts a 64-character hex key and rejects bad keys', () => {
    expect(() => new Vault(randomBytes(32).toString('hex'))).not.toThrow();
    expect(() => new Vault('too-short')).toThrow('32 bytes');
    expect(() => new Vault(randomBytes(16).toString('base64'))).toThrow('32 bytes');
  });
});
