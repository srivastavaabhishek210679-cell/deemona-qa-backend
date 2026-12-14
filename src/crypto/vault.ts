import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export interface Sealed {
  ciphertext: string; // base64
  iv: string; // base64
  authTag: string; // base64
}

/**
 * Encrypts small secrets (test logins, tokens) with AES-256-GCM.
 *
 * The tenant id is bound in as additional authenticated data, so a sealed
 * value copied from one tenant's row to another's fails to decrypt.
 */
export class Vault {
  private readonly key: Buffer;

  constructor(masterKey: string) {
    this.key = Vault.parseKey(masterKey);
  }

  static parseKey(raw: string): Buffer {
    const trimmed = raw.trim();
    const key = /^[0-9a-fA-F]{64}$/.test(trimmed)
      ? Buffer.from(trimmed, 'hex')
      : Buffer.from(trimmed, 'base64');
    if (key.length !== 32) {
      throw new Error('QA_MASTER_KEY must be 32 bytes (64 hex characters or base64 of 32 bytes).');
    }
    return key;
  }

  seal(tenantId: string, plaintext: string): Sealed {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(tenantId, 'utf8'));
    const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return {
      ciphertext: enc.toString('base64'),
      iv: iv.toString('base64'),
      authTag: cipher.getAuthTag().toString('base64'),
    };
  }

  open(tenantId: string, sealed: Sealed): string {
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(sealed.iv, 'base64'));
    decipher.setAAD(Buffer.from(tenantId, 'utf8'));
    decipher.setAuthTag(Buffer.from(sealed.authTag, 'base64'));
    try {
      return Buffer.concat([
        decipher.update(Buffer.from(sealed.ciphertext, 'base64')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      // Deliberately vague: do not reveal whether the key, tenant or data was wrong.
      throw new Error('Could not decrypt credential.');
    }
  }
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
