import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDashboard, type StartRun } from '../src/api/dashboard.js';
import { CompiledTestStore } from '../src/compiler/store.js';
import { RecordingStore } from '../src/compiler/recordings.js';
import type { Db } from '../src/db/index.js';
import { RunStore } from '../src/orchestrator/runStore.js';
import { TenantRegistry } from '../src/registry/service.js';
import { ScenarioStore } from '../src/scenarios/store.js';
import { AuthService } from '../src/auth/service.js';
import { MemoryMailer } from '../src/auth/mailer.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

const HOST = '127.0.0.1:4200';
let db: Db;
let tenantId: string;
let otherTenantId: string;
let appId: string;
let otherAppId: string;
let started: Parameters<StartRun>[0][] = [];
let release: (() => void) | null = null;
let startRun: StartRun;
let dash: ReturnType<typeof createDashboard>;
let cookie = '';
let viewerCookie = '';
let otherCookie = '';
const PASSWORD = 'correct horse battery';

const sc = (id: string, title: string) => ({ id, section: 'Smoke', title, steps: 'Do it', expected: 'It works', dependsOn: [] as string[], sourceHash: `h-${id}` });

beforeAll(async () => {
  db = await freshDb();
  const vault = testVault();
  const { a, b, admin } = await twoTenants(db);
  tenantId = a.tenantId;
  otherTenantId = b.tenantId;
  const reg = new TenantRegistry(db, vault, tenantId);
  appId = (await reg.createApplication({ name: 'Finance OS', baseUrl: 'https://finance.example.com' })).id;
  otherAppId = (await new TenantRegistry(db, vault, otherTenantId).createApplication({ name: 'Secret App', baseUrl: 'https://secret.example.com' })).id;
  await new ScenarioStore(db, tenantId).importScenarios(appId, [sc('SMOKE-01', 'Health'), sc('SMOKE-02', 'Pages'), sc('SMOKE-03', 'Invoice')]);
  const compiled = new CompiledTestStore(db, tenantId);
  await compiled.save(appId, { scenarioId: 'SMOKE-02', sourceHash: 'h-SMOKE-02', code: "await login('A-owner');", model: 'm', attempts: 1, note: 'trial passed' });
  await compiled.save(appId, { scenarioId: 'SMOKE-03', sourceHash: 'h-SMOKE-03', code: "await login('A-owner');", model: 'human', attempts: 1 });
  await compiled.setStatus(appId, ['SMOKE-03'], 'approved', 'test');
  await new RecordingStore(db, tenantId).save(appId, { scenarioId: 'SMOKE-03', steps: "await page.goto('/memory');", mustProve: 'Total is Rs 1.18 L', loginLabel: 'A-owner' });

  startRun = (req) => {
    started.push(req);
    return new Promise(async (resolve) => {
      const rs = new RunStore(db, req.tenantId);
      const runId = await rs.createRun(req.applicationId, 'dashboard');
      await rs.markStarted(runId);
      const r = { scenarioId: 'SMOKE-03', title: 'Invoice', status: 'pass' as const, message: '', durationMs: 5, evidence: [] };
      await rs.sinkFor(runId).record(r);
      req.onResult(r);
      release = async () => {
        await rs.markFinished(runId, 'completed');
        resolve({ runId, summary: { counts: { pass: 1, fail: 0, blocked: 0, not_run: 0, needs_review: 0 } } as any, seedLog: [], ignoredDependencies: [], parallel: { workers: req.concurrency ?? 1, alone: [] } });
      };
    });
  };
  const auth = new AuthService(db, new MemoryMailer(), { publicUrl: `http://${HOST}`, allowRegistration: false });
  dash = createDashboard({ db, vault, auth, startRun, allowedHosts: [HOST] });
  const n = Math.random().toString(36).slice(2, 8);
  const signIn = async (tenant: string, email: string, role: 'owner' | 'viewer') => {
    await admin.addUser(tenant, email, role);
    await auth.setPasswordByEmail(email, PASSWORD);
    const res = await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email, password: PASSWORD }).expect(200);
    return String(res.headers['set-cookie']![0]).split(';')[0]!;
  };
  cookie = await signIn(tenantId, `dash-owner-${n}@a.test`, 'owner');
  viewerCookie = await signIn(tenantId, `dash-viewer-${n}@a.test`, 'viewer');
  otherCookie = await signIn(otherTenantId, `dash-owner-${n}@b.test`, 'owner');
});
afterAll(async () => {
  await db.close();
});

const get = (url: string, as = () => cookie) => request(dash).get(url).set('Host', HOST).set('Cookie', as());
const post = (url: string, body: unknown = {}, as = () => cookie) => request(dash).post(url).set('Host', HOST).set('Cookie', as()).set('X-QA-Dashboard', '1').send(body as object);

describe('safety', () => {
  it('refuses other host names', async () => {
    await request(dash).get('/api/apps').set('Host', 'evil.example.com').expect(403);
  });
  it('refuses changes that do not come from the dashboard page', async () => {
    await request(dash).post(`/api/apps/${appId}/cases/status`).set('Host', HOST).set('Cookie', cookie).send({ ids: ['SMOKE-02'], status: 'approved' }).expect(403);
    await request(dash).post(`/api/apps/${appId}/cases/status`).set('Host', HOST).set('Cookie', cookie).set('X-QA-Dashboard', '1').set('Origin', 'http://evil.example.com').send({ ids: ['SMOKE-02'], status: 'approved' }).expect(403);
  });
  it('needs a signed-in person for every page of data', async () => {
    for (const url of ['/api/apps', `/api/apps/${appId}/cases`, '/api/active', '/api/team', '/report/00000000-0000-4000-8000-000000000000']) {
      await request(dash).get(url).set('Host', HOST).expect(401);
    }
    await request(dash).post(`/api/apps/${appId}/runs`).set('Host', HOST).set('X-QA-Dashboard', '1').send({}).expect(401);
  });
  it('sends security headers with the page', async () => {
    const res = await request(dash).get('/').set('Host', HOST).expect(200);
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  });
  it('lets a viewer read but not run or approve', async () => {
    await get('/api/apps', () => viewerCookie).expect(200);
    await post(`/api/apps/${appId}/runs`, { ids: ['SMOKE-03'] }, () => viewerCookie).expect(403);
    await post(`/api/apps/${appId}/cases/status`, { ids: ['SMOKE-03'], status: 'rejected' }, () => viewerCookie).expect(403);
  });
  it('keeps another workspace out of reports and runs', async () => {
    await post(`/api/apps/${appId}/runs`, { ids: ['SMOKE-03'] }, () => otherCookie).expect(404);
    await get(`/api/apps/${appId}/cases`, () => otherCookie).expect(404);
  });
  it('does not show another workspace\'s application', async () => {
    const list = await get('/api/apps').expect(200);
    expect(JSON.stringify(list.body)).not.toContain('Secret App');
    await get(`/api/apps/${otherAppId}/cases`).expect(404);
  });
});

describe('overview and cases', () => {
  it('summarises each app by test state', async () => {
    const { body } = await get('/api/apps').expect(200);
    const a = body.apps.find((x: any) => x.name === 'Finance OS');
    expect(a).toMatchObject({ cases: 3, approved: 1, pending_review: 1, rejected: 0, notCompiled: 1 });
  });
  it('lists every case with its state and whether it was recorded', async () => {
    const { body } = await get(`/api/apps/${appId}/cases`).expect(200);
    const by = Object.fromEntries(body.cases.map((c: any) => [c.id, c]));
    expect(by['SMOKE-01'].state).toBe('not_compiled');
    expect(by['SMOKE-02'].state).toBe('pending_review');
    expect(by['SMOKE-03']).toMatchObject({ state: 'approved', recorded: true });
  });
  it('shows the code, the note and the recording of one case', async () => {
    const { body } = await get(`/api/apps/${appId}/cases/SMOKE-03`).expect(200);
    expect(body.code).toContain('login');
    expect(body.recording.mustProve).toBe('Total is Rs 1.18 L');
    const pending = await get(`/api/apps/${appId}/cases/SMOKE-02`).expect(200);
    expect(pending.body.note).toBe('trial passed');
    await get(`/api/apps/${appId}/cases/NOPE-1`).expect(404);
  });
});

describe('review decisions', () => {
  it('approves and rejects, and only counts tests that exist', async () => {
    const a = await post(`/api/apps/${appId}/cases/status`, { ids: ['SMOKE-02', 'SMOKE-01'], status: 'approved' }).expect(200);
    expect(a.body.changed).toBe(1);
    expect((await get(`/api/apps/${appId}/cases/SMOKE-02`)).body.state).toBe('approved');
    await post(`/api/apps/${appId}/cases/status`, { ids: ['SMOKE-02'], status: 'rejected' }).expect(200);
    expect((await get(`/api/apps/${appId}/cases/SMOKE-02`)).body.state).toBe('rejected');
  });
  it('rejects an invalid status', async () => {
    await post(`/api/apps/${appId}/cases/status`, { ids: ['SMOKE-02'], status: 'deleted' }).expect(400);
  });
});

describe('runs', () => {
  it('starts one run at a time, reports progress, then the finished run', async () => {
    await post(`/api/apps/${appId}/runs`, { ids: ['SMOKE-03'] }).expect(202);
    await new Promise((r) => setTimeout(r, 200));
    const running = (await get('/api/active')).body.active;
    expect(running).toMatchObject({ state: 'running', total: 1 });
    expect(running.done[0]).toMatchObject({ id: 'SMOKE-03', status: 'pass' });
    const second = await post(`/api/apps/${appId}/runs`, { ids: ['SMOKE-03'] }).expect(409);
    expect(second.body.error).toMatch(/already in progress/);
    release!();
    await new Promise((r) => setTimeout(r, 200));
    const done = (await get('/api/active')).body.active;
    expect(done.state).toBe('finished');
    expect(done.runId).toBeTruthy();
    const runs = (await get(`/api/apps/${appId}/runs`)).body.runs;
    expect(runs[0]).toMatchObject({ status: 'completed', counts: { pass: 1 } });
    const page = await get(`/report/${done.runId}`).expect(200);
    expect(page.text).toContain('SMOKE-03');
    expect(started[0]).toMatchObject({ ids: ['SMOKE-03'], headless: false });
  });
  it('passes the number of browsers to the runner and caps it', async () => {
    await post(`/api/apps/${appId}/runs`, { ids: ['SMOKE-03'], parallel: 99 }).expect(400);
    const res = await post(`/api/apps/${appId}/runs`, { ids: ['SMOKE-03'], parallel: 3 }).expect(202);
    expect(res.body).toMatchObject({ started: true, queued: false, workers: 3 });
    await new Promise((r) => setTimeout(r, 100));
    expect(started[started.length - 1]).toMatchObject({ concurrency: 3 });
    expect((await get('/api/active')).body.maxParallel).toBe(4);
    release!();
    await new Promise((r) => setTimeout(r, 200));
  });
  it('refuses a run with no matching cases', async () => {
    await post(`/api/apps/${appId}/runs`, { ids: ['NOPE-9'] }).expect(400);
  });
  it('shows the last result of a case afterwards', async () => {
    const { body } = await get(`/api/apps/${appId}/cases`);
    expect(body.cases.find((c: any) => c.id === 'SMOKE-03').last).toMatchObject({ status: 'pass' });
  });
});

describe('application health', () => {
  it('judges each approved test by its own latest result', async () => {
    const { body } = await get('/api/apps').expect(200);
    const a = body.apps.find((x: any) => x.name === 'Finance OS');
    expect(a.health).toEqual({ failing: 0, passing: 1, neverRun: 0 });
  });
});

describe('onboarding: register application, test logins, import', () => {
  const doc = '## Notes (NTE)\n\n| ID | Steps | Expected |\n|---|---|---|\n| NTE-01 | Open the notes page. | The list shows. |\n| NTE-02 | Add a note called hello. | The note appears. |\n';
  const upload = (url: string, body: Buffer | string, name: string, as = () => cookie) =>
    request(dash).post(url).set('Host', HOST).set('Cookie', as()).set('X-QA-Dashboard', '1').set('Content-Type', 'application/octet-stream').set('X-File-Name', encodeURIComponent(name)).send(Buffer.from(body));
  let newId = '';

  it('registers an application and rejects bad or duplicate input', async () => {
    const ok = await post('/api/apps', { name: 'Notes App', baseUrl: 'https://notes.example.com', environment: 'staging', loginPath: '/signin' }).expect(201);
    newId = ok.body.id;
    const listed = (await get('/api/apps')).body.apps.find((a: any) => a.id === newId);
    expect(listed).toMatchObject({ name: 'Notes App', baseUrl: 'https://notes.example.com', cases: 0 });
    const full = await get(`/api/apps/${newId}/cases`).expect(200);
    expect(full.body.application.name).toBe('Notes App');
    await post('/api/apps', { name: 'Notes App', baseUrl: 'https://other.example.com' }).expect(409);
    await post('/api/apps', { name: 'X', baseUrl: 'https://x.example.com' }).expect(400);
    await post('/api/apps', { name: 'Bad Url', baseUrl: 'ftp://files.example.com' }).expect(400);
    await post('/api/apps', { name: 'Bad Path', baseUrl: 'https://p.example.com', loginPath: 'signin' }).expect(400);
  });
  it('lets only people who can approve register applications', async () => {
    await post('/api/apps', { name: 'Viewer App', baseUrl: 'https://v.example.com' }, () => viewerCookie).expect(403);
  });
  it('can refuse private addresses on a hosted copy', async () => {
    const hosted = createDashboard({ db, vault: testVault(), auth: new AuthService(db, new MemoryMailer(), { publicUrl: `http://${HOST}`, allowRegistration: false }), allowedHosts: [HOST], blockPrivateTargets: true, startRun });
    for (const u of ['http://localhost:3000', 'http://127.0.0.1', 'http://10.1.2.3', 'http://192.168.0.5', 'http://169.254.169.254/latest', 'http://[::1]/', 'http://intranet/', 'http://db.internal']) {
      await request(hosted).post('/api/apps').set('Host', HOST).set('Cookie', cookie).set('X-QA-Dashboard', '1').send({ name: 'Private ' + u.length, baseUrl: u }).expect(400);
    }
    await request(hosted).post('/api/apps').set('Host', HOST).set('Cookie', cookie).set('X-QA-Dashboard', '1').send({ name: 'Public One', baseUrl: 'https://app.example.org' }).expect(201);
    // on a local copy private addresses are fine
    await post('/api/apps', { name: 'Local Dev', baseUrl: 'http://localhost:3000' }).expect(201);
  });

  it('stores a test login, lists the label only, and never returns the password', async () => {
    const res = await post(`/api/apps/${newId}/logins`, { label: 'A-owner', username: 'qa-owner@example.com', password: 'Sup3r-secret-pw' }).expect(201);
    expect(JSON.stringify(res.body)).not.toContain('Sup3r');
    const list = await get(`/api/apps/${newId}/logins`).expect(200);
    expect(list.body.logins.map((l: any) => l.label)).toEqual(['A-owner']);
    expect(JSON.stringify(list.body)).not.toMatch(/Sup3r|qa-owner/);
    const raw = await db.query('SELECT ciphertext FROM credentials WHERE application_id = $1', [newId]);
    expect(JSON.stringify(raw.rows)).not.toContain('Sup3r');
    // the same label overwrites
    await post(`/api/apps/${newId}/logins`, { label: 'A-owner', username: 'qa-owner@example.com', password: 'another-pw-9' }).expect(201);
    expect((await get(`/api/apps/${newId}/logins`)).body.logins).toHaveLength(1);
  });
  it('checks login labels and roles, and keeps workspaces apart', async () => {
    await post(`/api/apps/${newId}/logins`, { label: 'bad label!', username: 'u', password: 'p' }).expect(400);
    await post(`/api/apps/${newId}/logins`, { label: 'B-owner', username: 'u@example.com', password: '' }).expect(400);
    await post(`/api/apps/${newId}/logins`, { label: 'V-owner', username: 'u@example.com', password: 'pw' }, () => viewerCookie).expect(403);
    expect((await get(`/api/apps/${newId}/logins`, () => viewerCookie).expect(200)).body.logins).toHaveLength(1); // viewers see labels
    await get(`/api/apps/${newId}/logins`, () => otherCookie).expect(404);
    await post(`/api/apps/${newId}/logins`, { label: 'X-owner', username: 'u@example.com', password: 'pw' }, () => otherCookie).expect(404);
  });
  it('deletes a login', async () => {
    await request(dash).delete(`/api/apps/${newId}/logins/A-owner`).set('Host', HOST).set('Cookie', cookie).set('X-QA-Dashboard', '1').expect(200);
    expect((await get(`/api/apps/${newId}/logins`)).body.logins).toHaveLength(0);
    await request(dash).delete(`/api/apps/${newId}/logins/A-owner`).set('Host', HOST).set('Cookie', cookie).set('X-QA-Dashboard', '1').expect(404);
  });

  it('imports a scenario document and reports new, changed and unchanged cases', async () => {
    const first = await upload(`/api/apps/${newId}/import`, doc, 'plan.md').expect(200);
    expect(first.body).toMatchObject({ read: 2, added: 2, changed: 0, unchanged: 0 });
    const again = await upload(`/api/apps/${newId}/import`, doc.replace('The list shows.', 'The list shows with a heading.'), 'plan.md').expect(200);
    expect(again.body).toMatchObject({ added: 0, changed: 1, unchanged: 1 });
    const cases = (await get(`/api/apps/${newId}/cases`)).body.cases;
    expect(cases.map((c: any) => c.id)).toEqual(['NTE-01', 'NTE-02']);
  });
  it('refuses wrong, fake, empty, huge and unauthorised uploads', async () => {
    await upload(`/api/apps/${newId}/import`, doc, 'plan.exe').expect(400);
    await upload(`/api/apps/${newId}/import`, 'this is not a pdf', 'plan.pdf').expect(400);
    await upload(`/api/apps/${newId}/import`, 'plain text, not a zip', 'plan.docx').expect(400);
    await upload(`/api/apps/${newId}/import`, '# nothing here\n\njust words', 'plan.md').expect(400);
    await upload(`/api/apps/${newId}/import`, doc, 'plan.md', () => viewerCookie).expect(403);
    await upload(`/api/apps/${newId}/import`, doc, 'plan.md', () => otherCookie).expect(404);
    await upload(`/api/apps/${newId}/import`, Buffer.alloc(16 * 1024 * 1024, 65), 'big.md').expect(413);
  });
});

describe('health check', () => {
  it('answers /health from any host, for the hosting platform', async () => {
    await request(dash).get('/health').set('Host', '10.0.0.5:10000').expect(200);
  });
});

describe('overview', () => {
  it('returns one entry per day, the latest runs with their numbers, and only this workspace\'s data', async () => {
    const rs = new RunStore(db, tenantId);
    const id = await rs.createRun(appId, 'schedule:nightly');
    await rs.markStarted(id);
    await rs.sinkFor(id).record({ scenarioId: 'SMOKE-03', title: 'Invoice', status: 'pass', message: '', durationMs: 5, evidence: [] });
    await rs.sinkFor(id).record({ scenarioId: 'SMOKE-02', title: 'Pages', status: 'fail', message: 'x', durationMs: 5, evidence: [] });
    await rs.markFinished(id, 'completed');
    const res = await request(dash).get('/api/overview?days=7&offset=330').set('Host', HOST).set('Cookie', cookie).expect(200);
    expect(res.body.days).toBe(7);
    expect(res.body.trend).toHaveLength(7);
    expect(res.body.summary.runs).toBeGreaterThanOrEqual(1);
    expect(res.body.summary.results.fail).toBeGreaterThanOrEqual(1);
    const total = res.body.trend.reduce((a: any, d: any) => ({ pass: a.pass + d.pass, fail: a.fail + d.fail }), { pass: 0, fail: 0 });
    expect(total.pass).toBeGreaterThanOrEqual(1);
    expect(total.fail).toBeGreaterThanOrEqual(1);
    const run = res.body.recent.find((r: any) => r.id === id);
    expect(run.applicationName).toBe('Finance OS');
    expect(run.trigger).toBe('schedule:nightly');
    expect(run.counts).toEqual({ pass: 1, fail: 1 });
    expect(run.number).toBeGreaterThanOrEqual(1);
    // Another workspace sees none of it.
    const other = await request(dash).get('/api/overview?days=7').set('Host', HOST).set('Cookie', otherCookie).expect(200);
    expect(other.body.recent.every((r: any) => r.id !== id)).toBe(true);
    const all = await request(dash).get('/api/runs?limit=3').set('Host', HOST).set('Cookie', cookie).expect(200);
    expect(all.body.runs.length).toBeLessThanOrEqual(3);
    await request(dash).get('/api/overview').set('Host', HOST).expect(401);
  });
});

describe('application registry', () => {
  it('edits details, changes status, refuses runs of an inactive app, and reports coverage', async () => {
    const list0 = await request(dash).get('/api/apps').set('Host', HOST).set('Cookie', cookie).expect(200);
    const a0 = list0.body.apps.find((a: any) => a.id === appId);
    expect(a0.status).toBe('active');
    expect(typeof a0.coverage).toBe('number');
    expect(Array.isArray(a0.passTrend)).toBe(true);
    await request(dash).patch('/api/apps/' + appId).set('Host', HOST).set('Cookie', cookie).set('X-QA-Dashboard', '1')
      .send({ description: 'Finance operations', status: 'inactive' }).expect(200);
    const list1 = await request(dash).get('/api/apps').set('Host', HOST).set('Cookie', cookie).expect(200);
    const a1 = list1.body.apps.find((a: any) => a.id === appId);
    expect(a1.description).toBe('Finance operations');
    expect(a1.status).toBe('inactive');
    const r = await request(dash).post('/api/apps/' + appId + '/runs').set('Host', HOST).set('Cookie', cookie).set('X-QA-Dashboard', '1').send({}).expect(409);
    expect(r.body.error).toMatch(/inactive/);
    await request(dash).patch('/api/apps/' + appId).set('Host', HOST).set('Cookie', cookie).set('X-QA-Dashboard', '1').send({ status: 'paused' }).expect(400);
    await request(dash).patch('/api/apps/' + appId).set('Host', HOST).set('Cookie', cookie).set('X-QA-Dashboard', '1').send({ status: 'active' }).expect(200);
  });
});

describe('test case repository', () => {
  const post = (path: string, body: unknown) => request(dash).post(path).set('Host', HOST).set('Cookie', cookie).set('X-QA-Dashboard', '1').send(body as any);
  it('creates, edits, duplicates, bulk-edits, keeps history, exports and deletes cases', async () => {
    const base = '/api/apps/' + appId;
    await post(base + '/cases', { id: 'tc-new-001', title: 'Create a portfolio', section: 'Portfolio', steps: 'Open portfolios. Press New. Save.', expected: 'The portfolio is listed.', priority: 'high', testType: 'ui', tags: ['smoke'] }).expect(201);
    await post(base + '/cases', { id: 'TC-NEW-001', title: 'Again', steps: 'Open it now.', expected: 'Shown.' }).expect(409);
    await post(base + '/cases', { id: 'bad id', title: 'Bad', steps: 'Open it now.', expected: 'Shown.' }).expect(400);
    let list = (await request(dash).get(base + '/cases').set('Host', HOST).set('Cookie', cookie).expect(200)).body.cases;
    let c = list.find((x: any) => x.id === 'TC-NEW-001');
    expect(c).toMatchObject({ priority: 'high', testType: 'ui', tags: ['smoke'], origin: 'manual', state: 'not_compiled' });
    // Priority-only edit keeps the wording; a steps edit changes it.
    let r = await request(dash).patch(base + '/cases/TC-NEW-001').set('Host', HOST).set('Cookie', cookie).set('X-QA-Dashboard', '1').send({ priority: 'low' }).expect(200);
    expect(r.body.wordingChanged).toBe(false);
    let one = (await request(dash).get(base + '/cases').set('Host', HOST).set('Cookie', cookie)).body.cases.find((y: any) => y.id === 'TC-NEW-001');
    expect(one).toMatchObject({ priority: 'low', testType: 'ui', tags: ['smoke'], section: 'Portfolio' });
    r = await request(dash).patch(base + '/cases/TC-NEW-001').set('Host', HOST).set('Cookie', cookie).set('X-QA-Dashboard', '1').send({ steps: 'Open portfolios. Press New. Type a name. Save.' }).expect(200);
    expect(r.body.wordingChanged).toBe(true);
    await post(base + '/cases/TC-NEW-001/duplicate', { newId: 'TC-NEW-002' }).expect(201);
    expect((await post(base + '/cases/bulk', { ids: ['TC-NEW-001', 'TC-NEW-002'], testType: 'regression', addTags: ['nightly'] }).expect(200)).body.changed).toBe(2);
    list = (await request(dash).get(base + '/cases').set('Host', HOST).set('Cookie', cookie)).body.cases;
    c = list.find((x: any) => x.id === 'TC-NEW-002');
    expect(c.testType).toBe('regression');
    expect(c.tags.sort()).toEqual(['nightly', 'smoke']);
    const v = (await request(dash).get(base + '/cases/TC-NEW-001/versions').set('Host', HOST).set('Cookie', cookie).expect(200)).body.versions;
    expect(v.map((x: any) => x.change)).toEqual(['bulk edit', 'edited', 'edited', 'created']);
    expect(v[3].priority).toBe('high');
    const x = await request(dash).get(base + '/export/cases.xlsx?ids=TC-NEW-001').set('Host', HOST).set('Cookie', cookie).buffer(true).parse((res, cb) => { const d: Buffer[] = []; res.on('data', (b: Buffer) => d.push(b)); res.on('end', () => cb(null, Buffer.concat(d))); }).expect(200);
    expect(x.headers['content-type']).toMatch(/spreadsheetml/);
    expect((x.body as Buffer).subarray(0, 2).toString()).toBe('PK');
    expect((await post(base + '/cases/delete', { ids: ['TC-NEW-001', 'TC-NEW-002'] }).expect(200)).body.deleted).toBe(2);
  });
});

describe('test case details and approval', () => {
  const H = (r: any) => r.set('Host', HOST).set('Cookie', cookie).set('X-QA-Dashboard', '1');
  it('keeps an approved case and its test until a change is approved with its new test', async () => {
    const base = '/api/apps/' + appId;
    const compiled = new CompiledTestStore(db, tenantId);
    await H(request(dash).post(base + '/cases')).send({ id: 'DET-001', title: 'Sign in', section: 'Auth', stepRows: [{ action: 'Open the sign-in page', data: '', expected: 'The form shows' }, { action: 'Sign in', data: 'owner account', expected: '' }], expected: 'The dashboard opens.' }).expect(201);
    let d = (await H(request(dash).get(base + '/cases/DET-001')).expect(200)).body;
    expect(d.stepRows).toHaveLength(2);
    expect(d.steps).toContain('1. Open the sign-in page. Expected: The form shows.');
    const s0 = await new ScenarioStore(db, tenantId).get(appId, 'DET-001');
    await compiled.save(appId, { scenarioId: 'DET-001', sourceHash: s0!.sourceHash, code: "await login('A-owner');", model: 'human', attempts: 1 });
    await compiled.setStatus(appId, ['DET-001'], 'approved', 'lead@x.test');
    // Changing the wording of an approved case makes a revision; the approved version stays.
    let r = await H(request(dash).patch(base + '/cases/DET-001')).send({ expected: 'The dashboard opens with the user name.', priority: 'high' }).expect(200);
    expect(r.body.revision).toBeTruthy();
    d = (await H(request(dash).get(base + '/cases/DET-001')).expect(200)).body;
    expect(d.state).toBe('approved');
    expect(d.expected).toBe('The dashboard opens.');
    expect(d.priority).toBe('high');
    expect(d.revision.expected).toBe('The dashboard opens with the user name.');
    expect(d.approval.by).toBe('lead@x.test');
    // Approving with a test needs the test first.
    await H(request(dash).post(base + '/cases/DET-001/revision')).send({ revisionId: d.revision.id, decision: 'approve' }).expect(409);
    await compiled.save(appId, { scenarioId: 'DET-001', sourceHash: d.revision.sourceHash, code: "await login('A-owner'); await expect(page).toHaveURL(/x/);", model: 'human', attempts: 1 });
    d = (await H(request(dash).get(base + '/cases/DET-001')).expect(200)).body;
    expect(d.revision.test.code).toContain('toHaveURL');
    expect(d.state).toBe('approved');
    await H(request(dash).post(base + '/cases/DET-001/revision')).send({ revisionId: d.revision.id, decision: 'approve' }).expect(200);
    d = (await H(request(dash).get(base + '/cases/DET-001')).expect(200)).body;
    expect(d.expected).toBe('The dashboard opens with the user name.');
    expect(d.state).toBe('approved');
    expect(d.code).toContain('toHaveURL');
    expect(d.revision).toBeNull();
    // Comments and attachments.
    await H(request(dash).post(base + '/cases/DET-001/comments')).send({ body: 'Looks good' }).expect(201);
    const cm = (await H(request(dash).get(base + '/cases/DET-001/comments')).expect(200)).body.comments;
    expect(cm[0]).toMatchObject({ body: 'Looks good', mine: true });
    await H(request(dash).post(base + '/cases/DET-001/attachments')).set('Content-Type', 'application/octet-stream').set('X-File-Name', 'evil.html').send(Buffer.from('<script>')).expect(400);
    const up = await H(request(dash).post(base + '/cases/DET-001/attachments')).set('Content-Type', 'application/octet-stream').set('X-File-Name', 'proof.png').send(Buffer.from([137, 80, 78, 71])).expect(201);
    const dl = await H(request(dash).get(base + '/cases/DET-001/attachments/' + up.body.id)).expect(200);
    expect(dl.headers['content-disposition']).toMatch(/attachment/);
    d = (await H(request(dash).get(base + '/cases/DET-001')).expect(200)).body;
    expect(d.attachments).toHaveLength(1);
    expect(d.comments).toBe(1);
    const other = await request(dash).get(base + '/cases/DET-001/comments').set('Host', HOST).set('Cookie', otherCookie);
    expect(other.status).toBe(404);
    await H(request(dash).post(base + '/cases/delete')).send({ ids: ['DET-001'] }).expect(200);
  });
});

describe('import wizard', () => {
  const H = (r: any) => r.set('Host', HOST).set('Cookie', cookie).set('X-QA-Dashboard', '1');
  it('uploads, maps, previews, imports and reports skipped rows', async () => {
    const base = '/api/apps/' + appId;
    const csv = 'Test Case ID;Title;Module;Test Steps;Expected Result;Priority;Type\n' +
      'WIZ-001;Sign in works;Auth;"Open the page; sign in";Dashboard opens;High;Functional\n' +
      'WIZ-002;Bad password;Auth;Type a wrong password;An error shows;P2;Negative\n' +
      'WIZ-002;Copy;Auth;Again;Again;Low;UI\n' +
      'bad id;No;Auth;Steps;Exp;Low;UI\n' +
      'WIZ-003;No expected;Auth;Steps here;;Low;UI\n';
    const up = await H(request(dash).post(base + '/import/upload')).set('Content-Type', 'application/octet-stream').set('X-File-Name', 'cases.csv').send(Buffer.from(csv)).expect(200);
    expect(up.body.tables).toHaveLength(1);
    const t = up.body.tables[0];
    expect(t.mapping).toMatchObject({ id: 'Test Case ID', title: 'Title', module: 'Module', steps: 'Test Steps', expected: 'Expected Result', priority: 'Priority', testType: 'Type' });
    expect(t.rowCount).toBe(5);
    const pv = await H(request(dash).post(base + '/import/preview')).send({ token: up.body.token, table: 0, mapping: t.mapping, options: { autoTags: true } }).expect(200);
    expect(pv.body.summary).toMatchObject({ rows: 5, new: 2, duplicate: 1, invalid: 2, willImport: 2 });
    expect(pv.body.records.find((r: any) => r.id === 'WIZ-001').tags).toContain('login');
    // Leaving a required field unmapped is reported.
    const pv2 = await H(request(dash).post(base + '/import/preview')).send({ token: up.body.token, mapping: { ...t.mapping, expected: '' } }).expect(200);
    expect(pv2.body.insights.missingRequired).toEqual(['expected']);
    const cm = await H(request(dash).post(base + '/import/commit')).send({ token: up.body.token, table: 0, mapping: t.mapping, options: { autoTags: true } }).expect(200);
    expect(cm.body).toMatchObject({ added: 2, updated: 0, skipped: 3 });
    expect(cm.body.skippedRows.map((r: any) => r.reason).join(' ')).toMatch(/earlier in the file/);
    // The upload is used up.
    await H(request(dash).post(base + '/import/preview')).send({ token: up.body.token, mapping: t.mapping }).expect(404);
    // Same file again, with "update existing" off: nothing changes.
    const up2 = await H(request(dash).post(base + '/import/upload')).set('Content-Type', 'application/octet-stream').set('X-File-Name', 'cases.csv').send(Buffer.from(csv.replace('Dashboard opens', 'Dashboard opens fast'))).expect(200);
    const cm2 = await H(request(dash).post(base + '/import/commit')).send({ token: up2.body.token, mapping: t.mapping, options: { updateExisting: false } }).expect(200);
    expect(cm2.body).toMatchObject({ added: 0, updated: 0 });
    expect(cm2.body.skippedRows.find((r: any) => r.id === 'WIZ-001').reason).toMatch(/Update existing/);
    // A saved mapping is offered for a file with the same headers.
    await H(request(dash).post('/api/import-mappings')).send({ name: 'Semicolon CSV', header: t.header, mapping: { ...t.mapping, title: 'Module' } }).expect(200);
    const up3 = await H(request(dash).post(base + '/import/upload')).set('Content-Type', 'application/octet-stream').set('X-File-Name', 'cases.csv').send(Buffer.from(csv)).expect(200);
    expect(up3.body.tables[0].savedMapping).toBe('Semicolon CSV');
    // Another workspace cannot use this upload.
    await request(dash).post(base + '/import/preview').set('Host', HOST).set('Cookie', otherCookie).set('X-QA-Dashboard', '1').send({ token: up3.body.token }).expect(404);
    await H(request(dash).post(base + '/cases/delete')).send({ ids: ['WIZ-001', 'WIZ-002'] }).expect(200);
  });
  it('reads every sheet of the sample template and refuses old .xls files', async () => {
    const base = '/api/apps/' + appId;
    const fs = await import('node:fs');
    const buf = fs.readFileSync(new URL('./fixtures/sample-template.xlsx', import.meta.url));
    const up = await H(request(dash).post(base + '/import/upload')).set('Content-Type', 'application/octet-stream').set('X-File-Name', 'sample.xlsx').send(buf).expect(200);
    const tc = up.body.tables.find((t: any) => t.name === 'Test Cases');
    expect(tc.rowCount).toBe(20);
    expect(tc.mapping).toMatchObject({ id: 'ID', steps: 'Steps', expected: 'Expected', module: 'Module', priority: 'Priority', testType: 'Test Type', preconditions: 'Preconditions', testData: 'Test Data' });
    const i = up.body.tables.indexOf(tc);
    const pv = await H(request(dash).post(base + '/import/preview')).send({ token: up.body.token, table: i, mapping: tc.mapping }).expect(200);
    expect(pv.body.summary.new).toBe(20);
    await H(request(dash).post(base + '/import/upload')).set('Content-Type', 'application/octet-stream').set('X-File-Name', 'old.xls').send(Buffer.from([0xd0, 0xcf])).expect(400);
  });
});
