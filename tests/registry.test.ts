import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/index.js';
import { ConflictError, NotFoundError, TenantRegistry } from '../src/registry/service.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

let db: Db;
const vault = testVault();

beforeAll(async () => {
  db = await freshDb();
});
afterAll(async () => {
  await db.close();
});

describe('tenant isolation', () => {
  it('keeps applications private to their tenant', async () => {
    const { a, b } = await twoTenants(db);
    const regA = new TenantRegistry(db, vault, a.tenantId);
    const regB = new TenantRegistry(db, vault, b.tenantId);

    const app = await regA.createApplication({ name: 'Finance OS', baseUrl: 'https://finance.example.com' });

    expect(await regB.listApplications()).toEqual([]);
    await expect(regB.getApplication(app.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(regB.updateApplication(app.id, { name: 'hijacked' })).rejects.toBeInstanceOf(NotFoundError);
    await expect(regB.deleteApplication(app.id)).rejects.toBeInstanceOf(NotFoundError);
    expect((await regA.getApplication(app.id)).name).toBe('Finance OS');
  });

  it('does not let one tenant attach credentials to another tenant\'s app', async () => {
    const { a, b } = await twoTenants(db);
    const regA = new TenantRegistry(db, vault, a.tenantId);
    const regB = new TenantRegistry(db, vault, b.tenantId);
    const app = await regA.createApplication({ name: 'App', baseUrl: 'https://a.example.com' });

    await expect(regB.saveCredential(app.id, 'x', { username: 'u', password: 'p' })).rejects.toBeInstanceOf(NotFoundError);
    await expect(regB.loadLoginsForRun(app.id)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('allows the same application name in different tenants', async () => {
    const { a, b } = await twoTenants(db);
    await new TenantRegistry(db, vault, a.tenantId).createApplication({ name: 'Nexus', baseUrl: 'https://n.example.com' });
    await expect(
      new TenantRegistry(db, vault, b.tenantId).createApplication({ name: 'Nexus', baseUrl: 'https://n.example.com' }),
    ).resolves.toBeTruthy();
  });

  it('rejects a duplicate name inside one tenant', async () => {
    const { a } = await twoTenants(db);
    const reg = new TenantRegistry(db, vault, a.tenantId);
    await reg.createApplication({ name: 'Rasoi', baseUrl: 'https://r.example.com' });
    await expect(reg.createApplication({ name: 'Rasoi', baseUrl: 'https://r2.example.com' })).rejects.toBeInstanceOf(ConflictError);
  });
});

describe('credentials', () => {
  it('stores logins encrypted, lists labels only, and decrypts for the runner', async () => {
    const { a } = await twoTenants(db);
    const reg = new TenantRegistry(db, vault, a.tenantId);
    const app = await reg.createApplication({ name: 'Finance OS', baseUrl: 'https://f.example.com' });

    await reg.saveCredential(app.id, 'A-owner', { username: 'owner@qa.test', password: 'S3cret!pass' });
    await reg.saveCredential(app.id, 'A-viewer', { username: 'viewer@qa.test', password: 'An0ther!pass' });

    const listed = await reg.listCredentials(app.id);
    expect(listed.map((c) => c.label)).toEqual(['A-owner', 'A-viewer']);
    expect(JSON.stringify(listed)).not.toContain('S3cret');

    const raw = await db.query('SELECT * FROM credentials WHERE application_id = $1', [app.id]);
    expect(JSON.stringify(raw.rows)).not.toContain('S3cret!pass');
    expect(JSON.stringify(raw.rows)).not.toContain('owner@qa.test');

    const logins = await reg.loadLoginsForRun(app.id);
    expect(logins['A-owner']).toEqual({ username: 'owner@qa.test', password: 'S3cret!pass' });
  });

  it('overwrites a credential with the same label', async () => {
    const { a } = await twoTenants(db);
    const reg = new TenantRegistry(db, vault, a.tenantId);
    const app = await reg.createApplication({ name: 'X', baseUrl: 'https://x.example.com' });
    await reg.saveCredential(app.id, 'A-owner', { username: 'u', password: 'old' });
    await reg.saveCredential(app.id, 'A-owner', { username: 'u', password: 'new' });
    expect((await reg.listCredentials(app.id)).length).toBe(1);
    expect((await reg.loadLoginsForRun(app.id))['A-owner']!.password).toBe('new');
  });

  it('removes credentials when the application is deleted', async () => {
    const { a } = await twoTenants(db);
    const reg = new TenantRegistry(db, vault, a.tenantId);
    const app = await reg.createApplication({ name: 'Y', baseUrl: 'https://y.example.com' });
    await reg.saveCredential(app.id, 'A-owner', { username: 'u', password: 'p' });
    await reg.deleteApplication(app.id);
    const left = await db.query('SELECT 1 FROM credentials WHERE application_id = $1', [app.id]);
    expect(left.rows).toHaveLength(0);
  });
});
