import { randomBytes } from 'node:crypto';
import { openPglite, type Db } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';
import { Vault } from '../src/crypto/vault.js';
import { TenantAdmin } from '../src/registry/service.js';

export async function freshDb(): Promise<Db> {
  const db = await openPglite();
  await migrate(db);
  return db;
}

export function testVault(): Vault {
  return new Vault(randomBytes(32).toString('base64'));
}

export async function twoTenants(db: Db) {
  const admin = new TenantAdmin(db);
  // One email is one account across the whole system, so every call needs its own addresses.
  const n = randomBytes(4).toString('hex');
  const a = await admin.createTenant('Tenant A', `owner-a-${n}@example.com`);
  const b = await admin.createTenant('Tenant B', `owner-b-${n}@example.com`);
  return { admin, a, b };
}
