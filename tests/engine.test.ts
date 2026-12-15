import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDashboard } from '../src/api/dashboard.js';
import { AuthService } from '../src/auth/service.js';
import { MemoryMailer } from '../src/auth/mailer.js';
import { ScriptedLlm } from '../src/compiler/llm.js';
import { RecordingStore } from '../src/compiler/recordings.js';
import { CompiledTestStore } from '../src/compiler/store.js';
import type { Db } from '../src/db/index.js';
import { MissingInbox } from '../src/inbox/resendInbox.js';
import { TenantRegistry } from '../src/registry/service.js';
import { estimateCompile, PendingRecordings, runCompileJob, runExploreJob, runRecordJob, type Engine } from '../src/run/jobs.js';
import { RunManager, type JobContext } from '../src/run/manager.js';
import { ScenarioStore } from '../src/scenarios/store.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

const GOOD_TEST = "await login('A-owner');\nawait page.goto('/invoices');\nawait expect(page.getByRole('heading', { name: /invoices/i })).toBeVisible();";
const RECORDED = `import { test, expect } from '@playwright/test';
test('test', async ({ page }) => {
  await page.goto('https://finance.example.com/');
  await page.getByRole('link', { name: 'Accounting' }).click();
  await page.getByLabel('Password').fill('hunter2');
  await page.getByRole('button', { name: 'Create invoice' }).click();
});`;
const sc = (id: string) => ({ id, section: 'Smoke', title: `Case ${id}`, steps: 'Open the invoices page', expected: 'The invoice list shows', dependsOn: [] as string[], sourceHash: `h-${id}` });

let db: Db;
let tenantId: string;
let appId: string;
let reg: TenantRegistry;
let admin: Awaited<ReturnType<typeof twoTenants>>['admin'];
let otherTenantId: string;
const calls: string[] = [];
let ctxReports: { id: string; status: string; message: string }[];
let ctxNotes: string[];
const ctx = (signal = new AbortController().signal): JobContext => ({ signal, report: (i) => ctxReports.push(i), note: (t) => ctxNotes.push(t) });

const engine = (o: Partial<Engine> = {}): Engine => ({
  model: 'claude-haiku-4-5', aiConfigured: true, canUseBrowser: true,
  makeLlm: () => new ScriptedLlm([GOOD_TEST]),
  makeTrial: (async () => ({ dryRun: async () => ({ ok: true }), close: async () => { calls.push('trial closed'); } })) as unknown as Engine['makeTrial'],
  explore: async (e) => { calls.push('explore'); e.onPage?.('/invoices'); e.onPage?.('/customers'); return 'PAGE /invoices\nheadings: Invoices\nPAGE /customers\nheadings: Customers'; },
  record: async () => RECORDED,
  inbox: () => new MissingInbox(),
  workDir: '/tmp/qa-test-rec', debugDir: '/tmp/qa-test-debug', browserOpts: () => ({ noSandbox: true }),
  ...o,
});

beforeAll(async () => {
  db = await freshDb();
  const vault = testVault();
  const t = await twoTenants(db);
  admin = t.admin;
  tenantId = t.a.tenantId;
  otherTenantId = t.b.tenantId;
  reg = new TenantRegistry(db, vault, tenantId);
  appId = (await reg.createApplication({ name: 'Finance OS', baseUrl: 'https://finance.example.com' })).id;
  await reg.saveCredential(appId, 'A-owner', { username: 'a@qa.test', password: 'never-shown' });
  await new ScenarioStore(db, tenantId).importScenarios(appId, ['E-1', 'E-2', 'E-3'].map(sc));
  (globalThis as any).__vault = vault;
});
const vault = () => (globalThis as any).__vault;
const ids = () => ({ db, vault: vault(), tenantId, applicationId: appId });
const reset = () => { ctxReports = []; ctxNotes = []; calls.length = 0; };

describe('cost estimate', () => {
  const app = { name: 'X', baseUrl: 'https://x.example.com', stack: '', notes: '', siteMap: 'PAGE /a\nheadings: A', loginRecipe: {}, environment: 'staging', id: 'i', createdAt: '', description: '', status: 'active' as const, code: 'APP', appType: 'web' as const, tech: {}, tags: [], setup: {} };
  const scenarios = ['A', 'B', 'C', 'D'].map((i) => ({ ...sc(i), id: i }) as any);
  const base = { app, scenarios, existing: new Set<string>(['A']), force: false, trial: true, loginLabels: ['A-owner'], recordings: new Map(), model: 'claude-haiku-4-5' };

  it('counts only the cases that still need a test, and prices the known model', () => {
    const e = estimateCompile(base);
    expect(e).toMatchObject({ toCompile: 3, upToDate: 1, hasMap: true });
    expect(e.typical.inputTokens).toBeGreaterThan(3 * 1000);
    expect(e.most.inputTokens).toBeGreaterThan(e.typical.inputTokens);
    expect(e.typical.usd).toBeGreaterThan(0);
    expect(e.most.usd!).toBeGreaterThan(e.typical.usd!);
  });
  it('includes every case when asked to redo them, and shows no price for an unknown model', () => {
    const e = estimateCompile({ ...base, force: true, model: 'some-other-model' });
    expect(e.toCompile).toBe(4);
    expect(e.typical.usd).toBeNull();
  });
  it('does not grow when there is nothing to do', () => {
    const e = estimateCompile({ ...base, existing: new Set(['A', 'B', 'C', 'D']) });
    expect(e.toCompile).toBe(0);
    expect(e.typical.inputTokens).toBe(0);
  });
});

describe('the compile job', () => {
  it('writes tests for the cases that have none, leaves them waiting for review, and says what it used', async () => {
    reset();
    const summary = await runCompileJob(ids(), engine(), ctx(), { force: false, trial: true });
    expect(summary).toMatch(/3 ready for review/);
    expect(summary).toMatch(/input and .* output tokens/);
    expect(ctxReports.map((r) => r.status)).toEqual(['compiled', 'compiled', 'compiled']);
    expect(calls).toContain('trial closed');
    const rows = await new CompiledTestStore(db, tenantId).currentFor(appId);
    expect([...rows.values()].map((r) => r.status)).toEqual(['pending_review', 'pending_review', 'pending_review']);
    expect(rows.get('E-1')!.code).toContain("login('A-owner')");
  });
  it('skips cases that already have a test unless told to redo them', async () => {
    reset();
    expect(await runCompileJob(ids(), engine(), ctx(), { force: false, trial: false })).toMatch(/3 already up to date/);
    expect(ctxReports).toEqual([]);
  });
  it('stops starting new cases when cancelled', async () => {
    reset();
    const ac = new AbortController();
    const e = engine({ makeLlm: () => ({ model: 'x', complete: async () => { ac.abort(); return { text: GOOD_TEST, inputTokens: 1, outputTokens: 1 }; } }) });
    await runCompileJob(ids(), e, ctx(ac.signal), { force: true, trial: true });
    expect(ctxReports.length).toBe(1);
    expect(calls).toContain('trial closed');
  });
  it('explains when no login is saved yet', async () => {
    const bare = (await reg.createApplication({ name: 'No Login App', baseUrl: 'https://nologin.example.com' })).id;
    await new ScenarioStore(db, tenantId).importScenarios(bare, [sc('Z-1')]);
    await expect(runCompileJob({ ...ids(), applicationId: bare }, engine(), ctx(), { force: false, trial: false })).rejects.toThrow(/Save a test login first/);
  });
});

describe('the map job', () => {
  it('saves the map of pages on the application', async () => {
    reset();
    const msg = await runExploreJob(ids(), engine(), ctx(), { loginLabel: 'A-owner', maxPages: 10 });
    expect(msg).toMatch(/map of 2 pages/);
    expect((await reg.getApplication(appId)).siteMap).toContain('PAGE /customers');
    expect(ctxReports.map((r) => r.id)).toEqual(['/invoices', '/customers']);
  });
  it('refuses a login that is not saved, and an empty result', async () => {
    await expect(runExploreJob(ids(), engine(), ctx(), { loginLabel: 'B-owner', maxPages: 10 })).rejects.toThrow(/no saved test login/);
    await expect(runExploreJob(ids(), engine({ explore: async () => null }), ctx(), { loginLabel: 'A-owner', maxPages: 10 })).rejects.toThrow(/Nothing was found/);
  });
});

describe('the record job', () => {
  it('keeps the recorded steps in memory, with the password hidden', async () => {
    const pending = new PendingRecordings();
    const msg = await runRecordJob(ids(), engine(), ctx(), pending, { caseId: 'E-1', loginLabel: 'A-owner' });
    expect(msg).toMatch(/Recorded 4 steps for E-1/);
    const p = pending.get(tenantId, appId, 'e-1')!;
    expect(p.steps).toContain("page.goto('/')");
    expect(p.steps).toContain(".fill('***')");
    expect(p.steps).not.toContain('hunter2');
    expect(pending.get(otherTenantId, appId, 'E-1')).toBeUndefined();
  });
  it('forgets an old recording', () => {
    const pending = new PendingRecordings(10);
    pending.put('t', 'a', { caseId: 'C', steps: 's', loginLabel: 'l', at: Date.now() - 1000 });
    expect(pending.get('t', 'a', 'C')).toBeUndefined();
  });
  it('keeps nothing when cancelled', async () => {
    const pending = new PendingRecordings();
    const ac = new AbortController();
    const e = engine({ record: async () => { ac.abort(); return ''; } });
    expect(await runRecordJob(ids(), e, ctx(ac.signal), pending, { caseId: 'E-2', loginLabel: 'A-owner' })).toMatch(/cancelled/);
    expect(pending.get(tenantId, appId, 'E-2')).toBeUndefined();
  });
});

describe('the compile, map and record buttons', () => {
  const HOST = '127.0.0.1:4200';
  const PASSWORD = 'correct horse battery';
  let dash: ReturnType<typeof createDashboard>;
  let owner = '';
  let viewer = '';
  let eng: Engine;
  let release: () => void = () => {};
  const gate = () => new Promise<void>((r) => { release = r; });
  const get = (url: string, c = () => owner) => request(dash).get(url).set('Host', HOST).set('Cookie', c());
  const post = (url: string, body: unknown = {}, c = () => owner) => request(dash).post(url).set('Host', HOST).set('Cookie', c()).set('X-QA-Dashboard', '1').send(body as object);
  const wait = async (until: (a: any) => boolean) => {
    for (let i = 0; i < 100; i++) {
      const a = (await get('/api/active')).body.active;
      if (until(a)) return a;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error('timed out waiting for the job');
  };

  beforeAll(async () => {
    const auth = new AuthService(db, new MemoryMailer(), { publicUrl: `http://${HOST}`, allowRegistration: false });
    let hold: Promise<void> | null = null;
    eng = engine({ makeLlm: () => ({ model: 'x', complete: async () => { if (!hold) hold = gate(); await hold; return { text: GOOD_TEST, inputTokens: 100, outputTokens: 50 }; } }) });
    dash = createDashboard({ db, vault: vault(), auth, allowedHosts: [HOST], manager: new RunManager(async () => { throw new Error('no runs here'); }), engine: eng, rateLimitScale: 1000 });
    const n = Math.random().toString(36).slice(2, 8);
    const signIn = async (email: string, role: 'owner' | 'viewer') => {
      await admin.addUser(tenantId, email, role);
      await auth.setPasswordByEmail(email, PASSWORD);
      const res = await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email, password: PASSWORD }).expect(200);
      return String(res.headers['set-cookie']![0]).split(';')[0]!;
    };
    owner = await signIn(`eng-owner-${n}@a.test`, 'owner');
    viewer = await signIn(`eng-viewer-${n}@a.test`, 'viewer');
  });

  it('tells the Setup tab what is available', async () => {
    const r = (await get(`/api/apps/${appId}/engine`).expect(200)).body;
    expect(r).toMatchObject({ logins: ['A-owner'], aiConfigured: true, model: 'claude-haiku-4-5', canUseBrowser: true });
    expect(r.mapPages).toBeGreaterThan(0); // mapped by the job test above
  });

  it('gives an estimate, and only to people who can approve', async () => {
    const r = (await post(`/api/apps/${appId}/compile/estimate`, { force: true }).expect(200)).body;
    expect(r.estimate).toMatchObject({ toCompile: 3 });
    expect(r.estimate.typical.usd).toBeGreaterThan(0);
    await post(`/api/apps/${appId}/compile/estimate`, {}, () => viewer).expect(403);
  });

  it('will not spend AI credits without an explicit confirmation', async () => {
    await post(`/api/apps/${appId}/compile`, { force: true }).expect(400);
    await post(`/api/apps/${appId}/compile`, { force: true, confirm: false }).expect(400);
    await post(`/api/apps/${appId}/compile`, { force: true, confirm: true }, () => viewer).expect(403);
  });

  it('compiles in the background and reports progress and the result', async () => {
    const start = await post(`/api/apps/${appId}/compile`, { force: true, trial: false, confirm: true }).expect(202);
    expect(start.body).toMatchObject({ started: true });
    await post(`/api/apps/${appId}/runs`, { ids: ['E-1'] }).expect(409); // the application is busy while it compiles
    release();
    const done = await wait((a) => a && a.kind === 'compile' && a.state !== 'running');
    expect(done).toMatchObject({ state: 'finished', total: 3 });
    expect(done.summary).toMatch(/3 ready for review/);
    expect(done.done).toHaveLength(3);
  });

  it('refuses when the AI key is missing, and a trial on a copy with no screen', async () => {
    const auth = new AuthService(db, new MemoryMailer(), { publicUrl: `http://${HOST}`, allowRegistration: false });
    const noKey = createDashboard({ db, vault: vault(), auth, allowedHosts: [HOST], manager: new RunManager(async () => { throw new Error('x'); }), engine: engine({ aiConfigured: false, canUseBrowser: false }), rateLimitScale: 1000 });
    // sign in on this second instance with the same account
    const email = `eng-two-${Math.random().toString(36).slice(2, 8)}@a.test`;
    await admin.addUser(tenantId, email, 'owner');
    await auth.setPasswordByEmail(email, PASSWORD);
    const login = await request(noKey).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email, password: PASSWORD }).expect(200);
    const c = String(login.headers['set-cookie']![0]).split(';')[0]!;
    const p = (url: string, body: unknown) => request(noKey).post(url).set('Host', HOST).set('Cookie', c).set('X-QA-Dashboard', '1').send(body as object);
    expect((await p(`/api/apps/${appId}/compile`, { force: true, trial: false, confirm: true }).expect(409)).body.error).toMatch(/ANTHROPIC_API_KEY/);
    expect((await p(`/api/apps/${appId}/explore`, { loginLabel: 'A-owner' }).expect(409)).body.error).toMatch(/no screen/);
    expect((await p(`/api/apps/${appId}/cases/E-1/record`, { loginLabel: 'A-owner' }).expect(409)).body.error).toMatch(/no screen/);
  });

  it('maps the pages', async () => {
    await post(`/api/apps/${appId}/explore`, { loginLabel: 'A-owner', maxPages: 5 }).expect(202);
    const a = await wait((x) => x && x.kind === 'explore' && x.state !== 'running');
    expect(a.summary).toMatch(/map of 2 pages/);
  });

  it('records a case, asks what it must prove, and saves it', async () => {
    await post(`/api/apps/${appId}/cases/E-1/record`, { loginLabel: 'A-owner' }).expect(202);
    const a = await wait((x) => x && x.kind === 'record' && x.state !== 'running');
    expect(a).toMatchObject({ state: 'finished', caseId: 'E-1' });
    const p = (await get(`/api/apps/${appId}/cases/E-1/recording/pending`)).body.pending;
    expect(p.steps).toContain("getByRole('link', { name: 'Accounting' })");
    expect(p.steps).not.toContain('hunter2');
    await post(`/api/apps/${appId}/cases/E-1/recording`, { mustProve: 'ok' }).expect(400); // too short to mean anything
    await post(`/api/apps/${appId}/cases/E-1/recording`, { mustProve: 'The new invoice shows total Rs 1.18 L' }).expect(200);
    const saved = (await new RecordingStore(db, tenantId).all(appId)).get('E-1')!;
    expect(saved).toMatchObject({ mustProve: 'The new invoice shows total Rs 1.18 L', loginLabel: 'A-owner' });
    expect((await get(`/api/apps/${appId}/cases/E-1/recording/pending`)).body.pending).toBeNull();
    await post(`/api/apps/${appId}/cases/E-1/recording`, { mustProve: 'The new invoice shows total Rs 1.18 L' }).expect(409); // nothing waiting any more
  });

  it('does not let a viewer record, map or read a waiting recording', async () => {
    await post(`/api/apps/${appId}/cases/E-1/record`, { loginLabel: 'A-owner' }, () => viewer).expect(403);
    await post(`/api/apps/${appId}/explore`, { loginLabel: 'A-owner' }, () => viewer).expect(403);
    await get(`/api/apps/${appId}/cases/E-1/recording/pending`, () => viewer).expect(403);
  });
});
