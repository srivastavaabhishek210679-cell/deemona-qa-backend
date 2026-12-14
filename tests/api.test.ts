import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/api/app.js';
import type { Db } from '../src/db/index.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

let db: Db;
let app: ReturnType<typeof createApp>;
let ownerA: string;
let ownerB: string;
let viewerA: string;
let testerA: string;
let leadA: string;

beforeAll(async () => {
  db = await freshDb();
  app = createApp({ db, vault: testVault() });
  const { admin, a, b } = await twoTenants(db);
  ownerA = a.token;
  ownerB = b.token;
  viewerA = (await admin.addUser(a.tenantId, 'viewer@a.test', 'viewer')).token;
  testerA = (await admin.addUser(a.tenantId, 'tester@a.test', 'tester')).token;
  leadA = (await admin.addUser(a.tenantId, 'lead@a.test', 'qa_lead')).token;
});
afterAll(async () => {
  await db.close();
});

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

describe('authentication', () => {
  it('serves /health without a token', async () => {
    await request(app).get('/health').expect(200, { status: 'ok' });
  });
  it('rejects missing and bogus tokens', async () => {
    await request(app).get('/api/applications').expect(401);
    await request(app).get('/api/applications').set(auth('qa_not-a-real-token')).expect(401);
  });
});

describe('applications', () => {
  it('lets an owner create and read an application', async () => {
    const created = await request(app)
      .post('/api/applications')
      .set(auth(ownerA))
      .send({ name: 'Finance OS', baseUrl: 'https://finance.example.com', environment: 'staging' })
      .expect(201);
    const got = await request(app).get(`/api/applications/${created.body.id}`).set(auth(ownerA)).expect(200);
    expect(got.body.name).toBe('Finance OS');
  });

  it('validates input', async () => {
    const res = await request(app)
      .post('/api/applications')
      .set(auth(ownerA))
      .send({ name: '', baseUrl: 'javascript:alert(1)' })
      .expect(400);
    expect(res.body.details.length).toBeGreaterThan(0);
  });

  it('enforces roles', async () => {
    await request(app).post('/api/applications').set(auth(viewerA)).send({ name: 'V', baseUrl: 'https://v.example.com' }).expect(403);
    await request(app).post('/api/applications').set(auth(testerA)).send({ name: 'T', baseUrl: 'https://t.example.com' }).expect(403);
    await request(app).post('/api/applications').set(auth(leadA)).send({ name: 'L', baseUrl: 'https://l.example.com' }).expect(201);
    await request(app).get('/api/applications').set(auth(viewerA)).expect(200);
  });

  it('hides one tenant\'s applications from another', async () => {
    const created = await request(app)
      .post('/api/applications')
      .set(auth(ownerA))
      .send({ name: 'Private to A', baseUrl: 'https://a.example.com' })
      .expect(201);
    await request(app).get(`/api/applications/${created.body.id}`).set(auth(ownerB)).expect(404);
    await request(app).delete(`/api/applications/${created.body.id}`).set(auth(ownerB)).expect(404);
    const list = await request(app).get('/api/applications').set(auth(ownerB)).expect(200);
    expect(list.body.applications).toEqual([]);
  });

  it('returns 409 for a duplicate name and 400 for a malformed id', async () => {
    await request(app).post('/api/applications').set(auth(ownerA)).send({ name: 'Dup', baseUrl: 'https://d.example.com' }).expect(201);
    await request(app).post('/api/applications').set(auth(ownerA)).send({ name: 'Dup', baseUrl: 'https://d.example.com' }).expect(409);
    await request(app).get('/api/applications/not-a-uuid').set(auth(ownerA)).expect(400);
  });
});

describe('credentials', () => {
  it('never returns a secret, and only owners and admins can manage them', async () => {
    const created = await request(app)
      .post('/api/applications')
      .set(auth(ownerA))
      .send({ name: 'With creds', baseUrl: 'https://c.example.com' })
      .expect(201);
    const id = created.body.id;

    const saved = await request(app)
      .post(`/api/applications/${id}/credentials`)
      .set(auth(ownerA))
      .send({ label: 'A-owner', username: 'owner@qa.test', password: 'Sup3rSecret!' })
      .expect(201);
    expect(JSON.stringify(saved.body)).not.toContain('Sup3rSecret');

    const listed = await request(app).get(`/api/applications/${id}/credentials`).set(auth(ownerA)).expect(200);
    expect(JSON.stringify(listed.body)).not.toContain('Sup3rSecret');
    expect(listed.body.credentials[0].label).toBe('A-owner');

    await request(app).get(`/api/applications/${id}/credentials`).set(auth(leadA)).expect(403);
    await request(app).post(`/api/applications/${id}/credentials`).set(auth(testerA)).send({ label: 'x', username: 'u', password: 'p' }).expect(403);
    await request(app).get(`/api/applications/${id}/credentials`).set(auth(ownerB)).expect(404);
  });
});
