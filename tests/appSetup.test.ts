import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDashboard, type StartRun } from '../src/api/dashboard.js';
import { AuthService } from '../src/auth/service.js';
import { MemoryMailer } from '../src/auth/mailer.js';
import { CompiledTestStore } from '../src/compiler/store.js';
import type { Db } from '../src/db/index.js';
import { RunStore } from '../src/orchestrator/runStore.js';
import { TenantRegistry, type Role } from '../src/registry/service.js';
import { ScenarioStore } from '../src/scenarios/store.js';
import { matchSuite } from '../src/api/appSetup.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

const HOST = '127.0.0.1:4200';
const PW = 'correct horse battery';
let db: Db;
let dash: ReturnType<typeof createDashboard>;
let tenantId = '';
let vault: ReturnType<typeof testVault>;
const cookies: Record<string, string> = {};
let other = '';
const started: any[] = [];
const fetched: string[] = [];
const n = Math.random().toString(36).slice(2, 8);
const get = (url: string, as = cookies.owner!) => request(dash).get(url).set('Host', HOST).set('Cookie', as);
const send = (m: 'post' | 'put' | 'patch' | 'delete', url: string, body: unknown = {}, as = cookies.owner!) =>
  request(dash)[m](url).set('Host', HOST).set('Cookie', as).set('X-QA-Dashboard', '1').send(body as object);

beforeAll(async () => {
  db = await freshDb();
  vault = testVault();
  const t = await twoTenants(db);
  tenantId = t.a.tenantId;
  const startRun: StartRun = async (req) => {
    started.push(req);
    const rs = new RunStore(db, req.tenantId);
    const runId = await rs.createRun(req.applicationId, req.trigger ?? 'dashboard', req.meta);
    await rs.markFinished(runId, 'completed');
    return { runId, summary: { counts: {} } as any, seedLog: [], ignoredDependencies: [], parallel: { workers: 1, alone: [] } };
  };
  const fetchImpl = (async (url: string) => {
    fetched.push(url);
    if (url.includes('down')) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    if (url.includes('locked')) return new Response('', { status: 401 });
    return new Response('<html>ok</html>', { status: 200 });
  }) as unknown as typeof fetch;
  const auth = new AuthService(db, new MemoryMailer(), { publicUrl: `http://${HOST}`, allowRegistration: false });
  dash = createDashboard({ db, vault, auth, startRun, allowedHosts: [HOST], rateLimitScale: 100, fetchImpl });
  for (const role of ['owner', 'admin', 'qa_lead', 'qa_engineer', 'tester', 'viewer'] as Role[]) {
    const email = `setup-${role}-${n}@a.test`;
    await t.admin.addUser(tenantId, email, role);
    await auth.setPasswordByEmail(email, PW);
    cookies[role] = String((await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email, password: PW }).expect(200)).headers['set-cookie']![0]).split(';')[0]!;
  }
  const oe = `setup-other-${n}@b.test`;
  await t.admin.addUser(t.b.tenantId, oe, 'owner');
  await auth.setPasswordByEmail(oe, PW);
  other = String((await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email: oe, password: PW })).headers['set-cookie']![0]).split(';')[0]!;
});
afterAll(async () => { await db.close(); });

describe('registration and the six steps', () => {
  let id = '';
  it('registers a draft with a unique code; a draft cannot run or be activated by hand', async () => {
    const r = await send('post', '/api/apps', { name: 'Finance OS', baseUrl: 'https://staging.finance.example.com', environment: 'staging', code: 'financeos', appType: 'web', tech: { frontend: 'React', backend: 'Node.js', database: 'PostgreSQL' }, tags: ['Finance', 'P&L', 'finance'], draft: true }, cookies.qa_lead).expect(201);
    id = r.body.id;
    expect(r.body).toMatchObject({ code: 'FINANCEOS', status: 'setup' });
    await send('post', '/api/apps', { name: 'Finance OS 2', baseUrl: 'https://x.example.com', code: 'FINANCEOS' }).expect(409);
    await send('post', '/api/apps', { name: 'Bad', baseUrl: 'https://y.example.com', code: 'no spaces!' }).expect(400);
    await send('post', '/api/apps', { name: 'Nexus', baseUrl: 'https://nexus.example.com' }, cookies.qa_engineer).expect(403);
    const reg = (await get('/api/app-registry').expect(200)).body;
    expect(reg.kpi).toMatchObject({ total: 1, setup: 1, active: 0, web: 1 });
    expect(reg.apps[0]).toMatchObject({ code: 'FINANCEOS', tags: ['finance', 'p&l'], percent: expect.any(Number) });
    await send('post', `/api/apps/${id}/runs`, { suite: 'all' }).expect(409);
    await send('patch', `/api/apps/${id}`, { status: 'active' }).expect(409);
  });

  it('shows progress and refuses to publish until the required steps are done', async () => {
    let s = (await get(`/api/apps/${id}/setup`).expect(200)).body;
    expect(s.progress.steps.map((x: any) => [x.id, x.done])).toEqual([['basic', false], ['environments', true], ['integrations', false], ['test', false], ['data', false], ['team', false]]);
    const pub = await send('post', `/api/apps/${id}/publish`).expect(409);
    expect(pub.body.error).toMatch(/Basic Details, Test Setup/);
    await send('put', `/api/apps/${id}/setup/basic`, { name: 'Finance OS', code: 'FINANCEOS', description: 'Enterprise finance OS for P&L and budgeting.', appType: 'web', tech: { frontend: 'React', backend: 'Node.js', database: 'PostgreSQL' }, tags: ['finance', 'enterprise'] }, cookies.qa_engineer).expect(403);
    await send('put', `/api/apps/${id}/setup/basic`, { name: 'Finance OS', code: 'FINANCEOS', description: 'Enterprise finance OS for P&L and budgeting.', appType: 'web', tech: { frontend: 'React', backend: 'Node.js', database: 'PostgreSQL' }, tags: ['finance', 'enterprise'] }, cookies.qa_lead).expect(200);
    await send('put', `/api/apps/${id}/setup/test`, { noLogin: false, loginPath: '/signin', successUrlContains: '/dashboard' }, cookies.qa_lead).expect(200);
    s = (await get(`/api/apps/${id}/setup`)).body;
    expect(s.progress.steps.find((x: any) => x.id === 'test').done).toBe(false); // no login yet
    await send('post', `/api/apps/${id}/logins`, { label: 'A-owner', username: 'qa@finance.test', password: 'pw-123456' }, cookies.qa_lead).expect(201);
    s = (await get(`/api/apps/${id}/setup`)).body;
    expect(s.progress.canPublish).toBe(true);
    expect(s.progress.percent).toBe(50);
    expect(s.app).toMatchObject({ loginPath: '/signin', successUrlContains: '/dashboard', tech: { frontend: 'React' } });
    expect(JSON.stringify(s)).not.toContain('pw-123456');
  });

  it('records integrations, test data and team steps, with checks', async () => {
    await send('put', `/api/apps/${id}/setup/integrations`, { jiraProject: 'fin', githubRepo: 'not a repo' }).expect(400);
    await send('put', `/api/apps/${id}/setup/integrations`, { jiraProject: 'fin', githubRepo: 'deemona/finance-os' }).expect(200);
    await send('put', `/api/apps/${id}/setup/test-data`, { seedPlan: '{not json' }).expect(400);
    await send('put', `/api/apps/${id}/setup/test-data`, { seedPlan: { steps: [{ name: 'x', path: 'no-slash' }] } }).expect(400);
    await send('put', `/api/apps/${id}/setup/test-data`, { seedBeforeRuns: true }).expect(400);
    await send('put', `/api/apps/${id}/setup/test-data`, { notes: 'Use the QA company only.', seedPlan: { steps: [{ name: 'Create a customer', path: '/api/customers', body: { name: 'QA {{uniq}}' } }] }, seedBeforeRuns: true }).expect(200);
    // Only owners and admins choose who sees it; a test lead can confirm.
    const people = (await get(`/api/apps/${id}/setup`)).body.access.people;
    expect(people.length).toBeGreaterThan(0);
    await send('put', `/api/apps/${id}/setup/team`, { userIds: [people[0].id] }, cookies.qa_lead).expect(403);
    await send('put', `/api/apps/${id}/setup/team`, {}, cookies.qa_lead).expect(200);
    await send('put', `/api/apps/${id}/setup/team`, { userIds: [people[0].id] }, cookies.admin).expect(200);
    const s = (await get(`/api/apps/${id}/setup`)).body;
    expect(s.progress.percent).toBe(100);
    expect(s.setup.integrations).toMatchObject({ jiraProject: 'FIN', githubRepo: 'deemona/finance-os', confirmed: true });
    expect(s.setup.testData.seedPlan.steps).toHaveLength(1);
    expect(s.access.userIds).toEqual([people[0].id]);
    // Another workspace cannot see or change any of it.
    await get(`/api/apps/${id}/setup`, other).expect(404);
    await send('put', `/api/apps/${id}/setup/basic`, { name: 'XYZ', code: 'XX', appType: 'web' }, other).expect(404);
  });

  it('publishes without granting access, adding logins or starting runs', async () => {
    const grantsBefore = (await db.query(`SELECT count(*)::int AS n FROM app_grants WHERE application_id = $1`, [id])).rows[0] as any;
    const runsBefore = started.length;
    await send('post', `/api/apps/${id}/publish`, {}, cookies.qa_engineer).expect(403);
    await send('post', `/api/apps/${id}/publish`, {}, cookies.qa_lead).expect(200);
    await send('post', `/api/apps/${id}/publish`, {}, cookies.qa_lead).expect(409);
    expect((await db.query(`SELECT count(*)::int AS n FROM app_grants WHERE application_id = $1`, [id])).rows[0]).toEqual(grantsBefore);
    expect(started.length).toBe(runsBefore);
    const s = (await get(`/api/apps/${id}/setup`)).body;
    expect(s.app.status).toBe('active');
    expect(s.setup.publishedBy).toMatch(/setup-qa_lead/);
    const ev = (await get('/api/access/audit?q=Finance').expect(200)).body.events.map((e: any) => e.action);
    expect(ev).toEqual(expect.arrayContaining(['application.registered', 'application.updated', 'application.published', 'login.saved']));
  });
});

describe('environment logins', () => {
  let appId = '', prod = '', uat = '';
  it('keeps production logins separate and limited to owners and admins', async () => {
    const reg = new TenantRegistry(db, vault, tenantId);
    appId = (await reg.createApplication({ name: 'Ledger', baseUrl: 'https://uat.ledger.example.com', environment: 'uat' })).id;
    uat = ((await db.query(`SELECT id FROM app_environments WHERE application_id = $1 AND is_primary`, [appId])).rows[0] as any).id;
    prod = (await send('post', '/api/settings/environments', { applicationId: appId, name: 'Production', kind: 'production', baseUrl: 'https://ledger.example.com' }).expect(201)).body.environment.id;
    // A general login is used everywhere except production.
    await send('post', `/api/apps/${appId}/logins`, { label: 'A-owner', username: 'uat@x.test', password: 'uat-pass-1' }, cookies.qa_lead).expect(201);
    await send('post', `/api/apps/${appId}/logins`, { label: 'A-owner', username: 'prod@x.test', password: 'prod-pass-1', environmentId: prod }, cookies.qa_lead).expect(403);
    await send('post', `/api/apps/${appId}/logins`, { label: 'A-owner', username: 'prod@x.test', password: 'prod-pass-1', environmentId: prod }, cookies.admin).expect(201);
    const list = (await get(`/api/apps/${appId}/logins`)).body.logins;
    expect(list.map((l: any) => [l.label, l.environmentName])).toEqual([['A-owner', null], ['A-owner', 'Production']]);
    expect(await reg.loadLoginsForRun(appId)).toEqual({ 'A-owner': { username: 'uat@x.test', password: 'uat-pass-1' } });
    expect(await reg.loadLoginsForRun(appId, { id: prod, kind: 'production' })).toEqual({ 'A-owner': { username: 'prod@x.test', password: 'prod-pass-1' } });
    // Without its own production login, production gets none.
    await send('delete', `/api/apps/${appId}/logins/A-owner?environmentId=${prod}`, {}, cookies.qa_lead).expect(403);
    await send('delete', `/api/apps/${appId}/logins/A-owner?environmentId=${prod}`, {}, cookies.admin).expect(200);
    expect(await reg.loadLoginsForRun(appId, { id: prod, kind: 'production' })).toEqual({});
    // A login for one environment overrides the general one there.
    await send('post', `/api/apps/${appId}/logins`, { label: 'A-owner', username: 'uat2@x.test', password: 'uat-pass-2', environmentId: uat }, cookies.qa_lead).expect(201);
    expect((await reg.loadLoginsForRun(appId))['A-owner']!.username).toBe('uat2@x.test');
    await send('post', `/api/apps/${appId}/logins`, { label: 'B', username: 'b', password: 'b', environmentId: prod }, other).expect(404);
  });
});

describe('connectivity and suites', () => {
  it('checks each active environment without submitting anything', async () => {
    const reg = new TenantRegistry(db, vault, tenantId);
    const a = (await reg.createApplication({ name: 'Nexus', baseUrl: 'https://nexus.example.com', environment: 'staging' })).id;
    await send('post', '/api/settings/environments', { applicationId: a, name: 'UAT', kind: 'uat', baseUrl: 'https://down.example.com' }).expect(201);
    await send('post', '/api/settings/environments', { applicationId: a, name: 'Dev', kind: 'development', baseUrl: 'https://locked.example.com' }).expect(201);
    await send('post', `/api/apps/${a}/connectivity`, {}, cookies.viewer).expect(403);
    const r = (await send('post', `/api/apps/${a}/connectivity`, {}, cookies.tester).expect(200)).body.results;
    expect(r.map((x: any) => [x.name, x.ok])).toEqual([['Staging', true], ['Dev', true], ['UAT', false]].sort((x, y) => r.findIndex((q: any) => q.name === x[0]) - r.findIndex((q: any) => q.name === y[0])));
    expect(r.find((x: any) => x.name === 'UAT').error).toBe('ENOTFOUND');
    expect(r.find((x: any) => x.name === 'Dev').note).toMatch(/sign-in/);
    await send('post', `/api/apps/${a}/connectivity`, {}, cookies.tester).expect(409); // too soon
  });

  it('saves named suites and runs exactly their cases', async () => {
    const reg = new TenantRegistry(db, vault, tenantId);
    const a = (await reg.createApplication({ name: 'Suites App', baseUrl: 'https://suites.example.com', environment: 'staging' })).id;
    const store = new ScenarioStore(db, tenantId), compiled = new CompiledTestStore(db, tenantId);
    for (const [cid, section, tags, prio] of [['TC-1', 'Auth', ['smoke'], 'high'], ['TC-2', 'Auth', [], 'low'], ['TC-3', 'Ledger', ['smoke'], 'medium']] as const) {
      await store.create(a, cid, { title: cid, section, steps: 'Open the page', expected: 'Works', tags: [...tags], priority: prio }, 'seed');
      const sc = await store.get(a, cid);
      await compiled.save(a, { scenarioId: cid, sourceHash: sc!.sourceHash, code: 'x', model: 'm', attempts: 1 });
      await compiled.setStatus(a, [cid], 'approved', 'seed');
    }
    await send('post', `/api/apps/${a}/suites`, { name: 'Smoke', filter: {} }, cookies.qa_engineer).expect(400);
    const sid = (await send('post', `/api/apps/${a}/suites`, { name: 'Smoke', filter: { tags: ['smoke'], modules: ['auth'] } }, cookies.qa_engineer).expect(201)).body.id;
    await send('post', `/api/apps/${a}/suites`, { name: 'Smoke', filter: { tags: ['x'] } }).expect(409);
    await send('post', `/api/apps/${a}/suites`, { name: 'Nope', filter: { tags: ['x'] } }, cookies.tester).expect(403);
    const su = (await get(`/api/apps/${a}/suites`)).body.saved;
    expect(su).toEqual([expect.objectContaining({ name: 'Smoke', count: 1 })]);
    await send('post', `/api/apps/${a}/runs`, { suite: 'saved:' + sid }).expect(202);
    for (let i = 0; i < 50 && started.at(-1)?.applicationId !== a; i++) await new Promise((r) => setTimeout(r, 30));
    expect(started.at(-1).ids).toEqual(['TC-1']);
    expect(started.at(-1).meta.suite).toBe('saved:Smoke');
    expect(matchSuite({ ids: ['TC-2'] }, { id: 'tc-2', section: 'x' })).toBe(true);
    await send('delete', `/api/apps/${a}/suites/${sid}`, {}, cookies.qa_engineer).expect(200);
  });
});
