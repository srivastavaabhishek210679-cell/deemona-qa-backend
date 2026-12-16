import { createHmac } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDashboard, type StartRun } from '../src/api/dashboard.js';
import { AuthService } from '../src/auth/service.js';
import { MemoryMailer } from '../src/auth/mailer.js';
import type { Db } from '../src/db/index.js';
import { RunStore } from '../src/orchestrator/runStore.js';
import { TenantRegistry, type Role } from '../src/registry/service.js';
import { ScenarioStore } from '../src/scenarios/store.js';
import { IntegrationService } from '../src/integrations/service.js';
import { redact } from '../src/integrations/providers.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

const HOST = '127.0.0.1:4200';
const PW = 'correct horse battery';
const JIRA_TOKEN = 'ATATT3xFfGF0secretjiratoken1234567890abcdef';
let db: Db;
let dash: ReturnType<typeof createDashboard>;
let svc: IntegrationService;
let tenantId = '', otherTenant = '', appId = '', prodApp = '';
const cookies: Record<string, string> = {};
let other = '';
const calls: { url: string; method: string; headers: Record<string, string>; body: any }[] = [];
const started: any[] = [];
let jiraStatus = 'To Do';
let jiraDone = false;
const n = Math.random().toString(36).slice(2, 8);

const fakeFetch = (async (url: string, init: any) => {
  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
  const body = typeof init?.body === 'string' ? (() => { try { return JSON.parse(init.body); } catch { return init.body; } })() : init?.body;
  calls.push({ url, method: init?.method ?? 'GET', headers, body });
  const j = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
  if (url.includes('bad.atlassian.net')) return j({ errorMessages: ['Client must be authenticated'] }, 401);
  if (url.endsWith('/rest/api/3/myself')) return j({ displayName: 'QA Bot' });
  if (url.includes('/rest/api/3/project/')) return j({ key: 'FIN' });
  if (url.endsWith('/rest/api/3/issue')) return j({ key: 'FIN-' + (100 + calls.filter((c) => c.url.endsWith('/rest/api/3/issue')).length) }, 201);
  if (url.includes('/attachments')) return j([{ id: '1' }]);
  if (url.includes('/comment')) return j({ id: 'c1' }, 201);
  if (url.includes('/transitions') && (init?.method ?? 'GET') === 'GET') return j({ transitions: [{ id: '31', name: 'Ready for QA', to: { name: 'Ready for QA' } }] });
  if (url.includes('/transitions')) return new Response(null, { status: 204 });
  if (url.includes('?fields=status')) return j({ fields: { status: { name: jiraStatus, statusCategory: { key: jiraDone ? 'done' : 'indeterminate' } } } });
  if (url.includes('/search/jql')) return j({ issues: [{ key: 'FIN-7', fields: { summary: 'Approve invoices', description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'As a manager I approve invoices over 1 lakh.' }] }] } } }] });
  if (url.includes('testrail.io') && url.includes('get_project')) return j({ name: 'Finance' });
  if (url.includes('add_run')) return j({ id: 55 });
  if (url.includes('add_results_for_cases')) return j([]);
  if (url.includes('hooks.example.com')) return new Response('ok');
  if (url.includes('redirect.example.com')) return new Response('', { status: 302, headers: { Location: 'http://169.254.169.254/' } });
  return j({ message: 'not mocked: ' + url }, 404);
}) as unknown as typeof fetch;

const get = (url: string, as = cookies.owner!) => request(dash).get(url).set('Host', HOST).set('Cookie', as);
const send = (m: 'post' | 'put' | 'delete', url: string, body: unknown = {}, as = cookies.owner!) => request(dash)[m](url).set('Host', HOST).set('Cookie', as).set('X-QA-Dashboard', '1').send(body as object);

beforeAll(async () => {
  db = await freshDb();
  const vault = testVault();
  const t = await twoTenants(db);
  tenantId = t.a.tenantId; otherTenant = t.b.tenantId;
  const reg = new TenantRegistry(db, vault, tenantId);
  appId = (await reg.createApplication({ name: 'Finance OS', baseUrl: 'https://staging.finance.example.com', environment: 'staging', code: 'FINANCEOS' })).id;
  prodApp = (await reg.createApplication({ name: 'Finance Live', baseUrl: 'https://finance.example.com', environment: 'production', code: 'FINLIVE' })).id;
  const store = new ScenarioStore(db, tenantId);
  await store.create(appId, 'TC-001', { title: 'Sign in', section: 'Auth', steps: 'Open the page', expected: 'Works', tags: ['c1201'] }, 'seed');
  await store.create(appId, 'TC-002', { title: 'Export', section: 'Reports', steps: 'Export a file', expected: 'Downloads' }, 'seed');
  for (const a of [appId, prodApp]) {
    const { CompiledTestStore } = await import('../src/compiler/store.js');
    const cs = new CompiledTestStore(db, tenantId);
    if (a === prodApp) await store.create(a, 'TC-001', { title: 'Home', section: 'Main', steps: 'Open home', expected: 'Works' }, 'seed');
    for (const cid of a === appId ? ['TC-001', 'TC-002'] : ['TC-001']) {
      const sc = await store.get(a, cid);
      await cs.save(a, { scenarioId: cid, sourceHash: sc!.sourceHash, code: 'x', model: 'm', attempts: 1 });
      await cs.setStatus(a, [cid], 'approved', 'seed');
    }
  }
  svc = new IntegrationService(db, vault, { fetch: fakeFetch, blockPrivate: true, publicUrl: 'https://qa.example.com', jiraOAuth: { clientId: 'cid123', clientSecret: 'csecret', redirectUri: 'https://qa.example.com/api/integrations/oauth/jira/callback' } });
  const startRun: StartRun = async (req) => {
    started.push(req);
    const rs = new RunStore(db, req.tenantId);
    const runId = await rs.createRun(req.applicationId, req.trigger ?? 'dashboard', req.meta);
    await rs.markFinished(runId, 'completed');
    return { runId, summary: { counts: {} } as any, seedLog: [], ignoredDependencies: [], parallel: { workers: 1, alone: [] } };
  };
  const auth = new AuthService(db, new MemoryMailer(), { publicUrl: `http://${HOST}`, allowRegistration: false });
  dash = createDashboard({ db, vault, auth, startRun, allowedHosts: [HOST], rateLimitScale: 100, integrations: svc, publicUrl: 'https://qa.example.com' });
  for (const role of ['owner', 'admin', 'qa_lead', 'tester', 'viewer'] as Role[]) {
    const email = `int-${role}-${n}@a.test`;
    await t.admin.addUser(tenantId, email, role);
    await auth.setPasswordByEmail(email, PW);
    cookies[role] = String((await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email, password: PW }).expect(200)).headers['set-cookie']![0]).split(';')[0]!;
  }
  const oe = `int-other-${n}@b.test`;
  await t.admin.addUser(otherTenant, oe, 'owner');
  await auth.setPasswordByEmail(oe, PW);
  other = String((await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email: oe, password: PW })).headers['set-cookie']![0]).split(';')[0]!;
});
afterAll(async () => { await db.close(); });

describe('connecting', () => {
  let jira = '';
  it('only owners and admins connect, secrets are sealed and never returned or logged', async () => {
    const body = { provider: 'jira', name: 'Jira Cloud', authMethod: 'token', settings: { baseUrl: 'https://deemona.atlassian.net', email: 'qa-bot@deemona.test', projectKey: 'FIN', doneTransition: 'Ready for QA' }, secret: { token: JIRA_TOKEN } };
    await send('post', '/api/integrations', body, cookies.qa_lead).expect(403);
    await send('post', '/api/integrations', { ...body, settings: { ...body.settings, baseUrl: 'http://deemona.atlassian.net' } }).expect(400);
    await send('post', '/api/integrations', { ...body, settings: { ...body.settings, baseUrl: 'https://10.0.0.5' } }).expect(400);
    await send('post', '/api/integrations', { ...body, settings: { ...body.settings, projectKey: '' } }).expect(400);
    const r = await send('post', '/api/integrations', body, cookies.admin).expect(201);
    jira = r.body.integration.id;
    expect(r.body.integration).toMatchObject({ status: 'setup', secretSet: true, secretHint: '…cdef' });
    expect(JSON.stringify(r.body)).not.toContain(JIRA_TOKEN);
    const row = (await db.query(`SELECT secret_sealed, config FROM integrations WHERE id = $1`, [jira])).rows[0] as any;
    expect(row.secret_sealed).not.toContain(JIRA_TOKEN);
    expect(JSON.stringify(row.config)).not.toContain(JIRA_TOKEN);
    const list = (await get('/api/integrations', cookies.viewer).expect(200)).body;
    expect(JSON.stringify(list)).not.toContain(JIRA_TOKEN);
    expect(list.catalog.map((p: any) => p.id)).toEqual(expect.arrayContaining(['jira', 'github', 'gitlab', 'jenkins', 'azure', 'slack', 'teams', 'testrail', 'twilio', 'email', 'rest_api', 'webhook']));
    expect(list.kpi).toMatchObject({ setup: 1, available: 12 });
  });

  it('tests the connection with basic auth and records only safe log lines', async () => {
    const t = (await send('post', `/api/integrations/${jira}/test`).expect(200)).body;
    expect(t).toMatchObject({ ok: true });
    expect(t.message).toMatch(/QA Bot.*FIN found/);
    const call = calls.find((c) => c.url.endsWith('/myself'))!;
    expect(call.headers.authorization).toBe('Basic ' + Buffer.from('qa-bot@deemona.test:' + JIRA_TOKEN).toString('base64'));
    const act = (await get(`/api/integrations/${jira}/activity`).expect(200)).body;
    expect(act.logs.map((l: any) => l.action)).toContain('test');
    expect(JSON.stringify(act)).not.toContain(JIRA_TOKEN);
    expect((await get('/api/integrations')).body.integrations[0]).toMatchObject({ status: 'connected', tokenAgeDays: 0 });
    // A wrong token is explained, and the integration is not marked connected.
    const bad = (await send('post', '/api/integrations', { provider: 'jira', name: 'Bad', settings: { baseUrl: 'https://bad.atlassian.net', email: 'x@y.z', projectKey: 'FIN' }, secret: { token: 'wrong-token-1' } }).expect(201)).body.integration.id;
    const f = (await send('post', `/api/integrations/${bad}/test`).expect(200)).body;
    expect(f).toMatchObject({ ok: false });
    expect(f.message).toMatch(/refused \(401\)/);
    await send('delete', `/api/integrations/${bad}`).expect(200);
  });

  it('does not follow redirects and refuses private targets', async () => {
    const w = (await send('post', '/api/integrations', { provider: 'webhook', name: 'Redirector', settings: { url: 'https://redirect.example.com/x' } }).expect(201)).body;
    expect(w.signingSecret).toMatch(/^whsec_/);
    const t = (await send('post', `/api/integrations/${w.integration.id}/test`).expect(200)).body;
    expect(t.ok).toBe(false);
    expect(t.message).toMatch(/redirect/);
    expect(calls.some((c) => c.url.includes('169.254'))).toBe(false);
    await send('delete', `/api/integrations/${w.integration.id}`).expect(200);
  });

  it('rotates and disconnects, and keeps workspaces apart', async () => {
    await send('post', `/api/integrations/${jira}/secret`, { token: 'new-token-' + 'x'.repeat(20) + 'abcd' }, cookies.qa_lead).expect(403);
    await send('post', `/api/integrations/${jira}/secret`, { token: JIRA_TOKEN }).expect(200);
    let row = (await get('/api/integrations')).body.integrations.find((x: any) => x.id === jira);
    expect(row.status).toBe('setup'); // must pass a test again
    expect(row.rotatedAt).toBeTruthy();
    await send('post', `/api/integrations/${jira}/test`).expect(200);
    await get(`/api/integrations/${jira}/activity`, other).expect(404);
    await send('post', `/api/integrations/${jira}/test`, {}, other).expect(404);
    expect((await get('/api/integrations', other)).body.integrations).toEqual([]);
    const ev = (await get('/api/access/audit?q=Jira')).body.events.map((e: any) => e.action);
    expect(ev).toEqual(expect.arrayContaining(['integration.added', 'integration.connected', 'integration.rotated']));
    row = (await get('/api/integrations')).body.integrations.find((x: any) => x.id === jira);
    expect(row.status).toBe('connected');
  });
});

describe('syncing', () => {
  let runId = '', defectId = '', jira = '';
  it('creates a Jira issue with the screenshot when a defect is raised, and links it', async () => {
    jira = (await get('/api/integrations')).body.integrations.find((x: any) => x.provider === 'jira').id;
    const rs = new RunStore(db, tenantId);
    runId = await rs.createRun(appId, 'dashboard', {});
    await rs.markFinished(runId, 'completed');
    const rr = (await db.query(`INSERT INTO run_results (tenant_id, run_id, scenario_external_id, status, message) VALUES ($1,$2,'TC-002','fail','Totals differ by 10') RETURNING id`, [tenantId, runId])).rows[0] as any;
    await db.query(`INSERT INTO evidence (tenant_id, result_id, kind, detail, data, mime, size) VALUES ($1,$2,'screenshot','shot','\\x89504e47'::bytea,'image/png',4)`, [tenantId, rr.id]);
    calls.length = 0;
    const d = (await send('post', `/api/run-results/${rr.id}/defects`, { title: 'Export totals are wrong', severity: 'S2', description: 'Seen on staging' }, cookies.tester).expect(201)).body.defect;
    defectId = d.id;
    for (let i = 0; i < 50 && !(await db.query(`SELECT 1 FROM issue_links WHERE defect_id = $1`, [defectId])).rows.length; i++) await new Promise((r) => setTimeout(r, 20));
    const create = calls.find((c) => c.url.endsWith('/rest/api/3/issue'))!;
    expect(create.body.fields).toMatchObject({ project: { key: 'FIN' }, issuetype: { name: 'Bug' }, summary: '[Finance OS] Export totals are wrong' });
    expect(JSON.stringify(create.body.fields.description)).toContain('Totals differ by 10');
    expect(calls.some((c) => c.url.includes('/attachments') && c.headers['x-atlassian-token'] === 'no-check')).toBe(true);
    const act = (await get(`/api/integrations/${jira}/activity`)).body;
    expect(act.links[0]).toMatchObject({ scenario_external_id: 'TC-002', app: 'Finance OS', number: d.number });
    expect(act.links[0].external_url).toMatch(/^https:\/\/deemona\.atlassian\.net\/browse\/FIN-/);
  });

  it('comments and moves the issue when the case passes again, and pushes TestRail results', async () => {
    const tr = (await send('post', '/api/integrations', { provider: 'testrail', name: 'TestRail', settings: { baseUrl: 'https://deemona.testrail.io', username: 'qa@x.test', projectId: '12' }, secret: { token: 'trkey-123456' } }).expect(201)).body.integration.id;
    await send('post', `/api/integrations/${tr}/test`).expect(200);
    const rs = new RunStore(db, tenantId);
    const r2 = await rs.createRun(appId, 'dashboard', {});
    await rs.markFinished(r2, 'completed');
    await db.query(`INSERT INTO run_results (tenant_id, run_id, scenario_external_id, status) VALUES ($1,$2,'TC-002','pass'),($1,$2,'TC-001','fail')`, [tenantId, r2]);
    calls.length = 0;
    await svc.afterRun(tenantId, { runId: r2, applicationId: appId, applicationName: 'Finance OS', name: 'Nightly' });
    expect(calls.some((c) => c.url.includes('/comment') && JSON.stringify(c.body).includes('passed again'))).toBe(true);
    expect(calls.find((c) => c.url.includes('/transitions') && c.method === 'POST')!.body).toEqual({ transition: { id: '31' } });
    const results = calls.find((c) => c.url.includes('add_results_for_cases'))!;
    expect(results.url).toContain('add_results_for_cases/55');
    expect(results.body.results).toEqual([expect.objectContaining({ case_id: 1201, status_id: 5 })]);
    expect(calls.find((c) => c.url.includes('add_run'))!.body).toMatchObject({ name: 'Nightly', case_ids: [1201], include_all: false });
  });

  it('opens issues for new failures only when asked, without duplicates', async () => {
    await send('put', `/api/integrations/${jira}`, { sync: { autoIssueOnFailure: true } }).expect(200);
    const rs = new RunStore(db, tenantId);
    for (let i = 0; i < 2; i++) {
      const r = await rs.createRun(appId, 'dashboard', {});
      await rs.markFinished(r, 'completed');
      await db.query(`INSERT INTO run_results (tenant_id, run_id, scenario_external_id, status, message) VALUES ($1,$2,'TC-001','fail','Login button missing')`, [tenantId, r]);
      await svc.afterRun(tenantId, { runId: r, applicationId: appId, applicationName: 'Finance OS' });
    }
    const links = (await db.query(`SELECT external_key FROM issue_links WHERE integration_id = $1 AND scenario_external_id = 'TC-001'`, [jira])).rows;
    expect(links).toHaveLength(1);
    await send('put', `/api/integrations/${jira}`, { sync: { autoIssueOnFailure: false } }).expect(200);
  });

  it('reads issue status back and closes the defect when the issue is done', async () => {
    jiraStatus = 'Done'; jiraDone = true;
    const r = (await send('post', `/api/integrations/${jira}/sync`).expect(200)).body;
    expect(r.checked).toBeGreaterThan(0);
    expect(((await db.query(`SELECT status FROM defects WHERE id = $1`, [defectId])).rows[0] as any).status).toBe('closed');
    const ev = (await get('/api/access/audit?q=DEF-')).body.events;
    expect(ev.some((e: any) => e.action === 'defect.closed_by_sync' && e.actor === 'system')).toBe(true);
  });

  it('pulls user stories for test generation', async () => {
    await send('post', `/api/integrations/${jira}/stories`, {}, cookies.tester).expect(403);
    const s = (await send('post', `/api/integrations/${jira}/stories`, {}, cookies.qa_lead).expect(200)).body.stories;
    expect(s[0]).toMatchObject({ key: 'FIN-7', title: 'Approve invoices', text: 'As a manager I approve invoices over 1 lakh.' });
    expect(calls.find((c) => c.url.includes('/search/jql'))!.url).toContain(encodeURIComponent('project = "FIN" AND issuetype = Story'));
  });

  it('signs webhook events so the receiver can check them', async () => {
    const w = (await send('post', '/api/integrations', { provider: 'webhook', name: 'Our hook', settings: { url: 'https://hooks.example.com/deemona' } }).expect(201)).body;
    calls.length = 0;
    expect((await send('post', `/api/integrations/${w.integration.id}/test`).expect(200)).body.ok).toBe(true);
    const c = calls.find((x) => x.url.includes('hooks.example.com'))!;
    const expected = createHmac('sha256', w.signingSecret).update(`${c.headers['x-deemona-timestamp']}.${JSON.stringify(c.body)}`).digest('hex');
    expect(c.headers['x-deemona-signature']).toBe('sha256=' + expected);
    // The secret is not shown again afterwards.
    expect(JSON.stringify((await get('/api/integrations')).body)).not.toContain(w.signingSecret);
  });

  it('disconnecting destroys the secret', async () => {
    await send('post', `/api/integrations/${jira}/disconnect`).expect(200);
    const row = (await db.query(`SELECT status, secret_sealed FROM integrations WHERE id = $1`, [jira])).rows[0] as any;
    expect(row).toEqual({ status: 'disconnected', secret_sealed: null });
    expect((await send('post', `/api/integrations/${jira}/test`).expect(200)).body.ok).toBe(false);
  });
});

describe('Jira OAuth', () => {
  it('asks only for issue read/write and refresh, and checks the state', async () => {
    const id = (await send('post', '/api/integrations', { provider: 'jira', name: 'Jira OAuth', authMethod: 'oauth', settings: { baseUrl: 'https://deemona.atlassian.net', projectKey: 'FIN' } }).expect(201)).body.integration.id;
    const u = new URL((await send('post', `/api/integrations/${id}/oauth/start`).expect(200)).body.url);
    expect(u.origin + u.pathname).toBe('https://auth.atlassian.com/authorize');
    expect(u.searchParams.get('scope')).toBe('read:jira-work write:jira-work offline_access');
    expect(u.searchParams.get('redirect_uri')).toBe('https://qa.example.com/api/integrations/oauth/jira/callback');
    const state = u.searchParams.get('state')!;
    // Another admin's browser cannot finish it.
    const wrong = await get(`/api/integrations/oauth/jira/callback?state=${state}&code=abc`, cookies.admin).expect(302);
    expect(wrong.headers.location).toContain('oauth=expired');
  });
});

describe('REST API access tokens for CI', () => {
  let token = '', prodToken = '';
  it('creates tokens shown once, stored as hashes', async () => {
    await send('post', '/api/api-tokens', { name: 'Jenkins' }, cookies.qa_lead).expect(403);
    token = (await send('post', '/api/api-tokens', { name: 'Jenkins', appIds: [appId], days: 30 }).expect(201)).body.token;
    expect(token).toMatch(/^dqa_/);
    const list = (await get('/api/api-tokens')).body.tokens;
    expect(JSON.stringify(list)).not.toContain(token);
    expect(((await db.query(`SELECT token_hash FROM ci_tokens WHERE name = 'Jenkins'`)).rows[0] as any).token_hash).not.toContain(token);
    prodToken = (await send('post', '/api/api-tokens', { name: 'Release pipeline', allowProduction: true }).expect(201)).body.token;
  });

  it('starts a run and reports its result, within the token\'s limits', async () => {
    const ci = (m: 'post' | 'get', url: string, tok: string, body?: object) => { const r = request(dash)[m](url).set('Host', HOST).set('Authorization', 'Bearer ' + tok); return body ? r.send(body) : r; };
    await request(dash).post('/api/ci/runs').set('Host', HOST).send({ application: 'FINANCEOS' }).expect(401);
    await ci('post', '/api/ci/runs', 'dqa_' + 'x'.repeat(40), { application: 'FINANCEOS' }).expect(401);
    await ci('post', '/api/ci/runs', token, { application: 'FINLIVE' }).expect(404); // not one of its applications
    await ci('post', '/api/ci/runs', prodToken, { application: 'FINLIVE' }).expect(202);
    for (let i = 0; i < 50 && started.at(-1)?.applicationId !== prodApp; i++) await new Promise((r) => setTimeout(r, 30));
    const r = (await ci('post', '/api/ci/runs', token, { application: 'financeos', suite: 'all' }).expect(202)).body;
    expect(r.ref).toMatch(/^ci_/);
    for (let i = 0; i < 50 && started.at(-1)?.applicationId !== appId; i++) await new Promise((x) => setTimeout(x, 30));
    expect(started.at(-1).meta.triggeredBy).toBe('api-token:Jenkins');
    let st: any;
    for (let i = 0; i < 50; i++) { st = (await ci('get', r.statusUrl, token)).body; if (st.state === 'completed') break; await new Promise((x) => setTimeout(x, 30)); }
    expect(st).toMatchObject({ state: 'completed', passed: true });
    expect(st.report).toMatch(/^https:\/\/qa\.example\.com\/report\//);
    await ci('get', r.statusUrl, prodToken).expect(200); // same workspace, all applications
    // Tokens never work as a session, and revoked tokens stop at once.
    await request(dash).get('/api/apps').set('Host', HOST).set('Authorization', 'Bearer ' + token).expect(401);
    const id = ((await get('/api/api-tokens')).body.tokens.find((x: any) => x.name === 'Jenkins')).id;
    await send('delete', `/api/api-tokens/${id}`).expect(200);
    await ci('post', '/api/ci/runs', token, { application: 'FINANCEOS' }).expect(401);
    const ev = (await get('/api/access/audit?q=api-token')).body.events.map((e: any) => e.action);
    expect(ev).toContain('api_token.run_started');
  });

  it('a token without production permission cannot run production', async () => {
    const t2 = (await send('post', '/api/api-tokens', { name: 'No prod' }).expect(201)).body.token;
    const r = await request(dash).post('/api/ci/runs').set('Host', HOST).set('Authorization', 'Bearer ' + t2).send({ application: 'FINLIVE' }).expect(403);
    expect(r.body.error).toMatch(/production/);
  });
});

describe('redaction', () => {
  it('hides anything that looks like a credential', () => {
    const s = redact(`Authorization: Bearer abc.def.ghi token=ghp_${'a'.repeat(30)} password=hunter2 ${JIRA_TOKEN}`);
    expect(s).not.toContain('abc.def.ghi');
    expect(s).not.toContain('hunter2');
    expect(s).not.toContain(JIRA_TOKEN);
    expect(s).not.toContain('ghp_aaaa');
    // Plain sentences about tokens stay readable.
    expect(redact('The token was refused (401). Authorization failed.')).toBe('The token was refused (401). Authorization failed.');
  });
});
