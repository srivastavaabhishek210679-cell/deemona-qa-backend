import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { createDashboard } from '../src/api/dashboard.js';
import { AuthService } from '../src/auth/service.js';
import { MemoryMailer } from '../src/auth/mailer.js';
import { ScriptedLlm } from '../src/compiler/llm.js';
import { CompiledTestStore } from '../src/compiler/store.js';
import { idCode, parseGenerated } from '../src/compiler/generate.js';
import type { Db } from '../src/db/index.js';
import { MissingInbox } from '../src/inbox/resendInbox.js';
import { TenantRegistry } from '../src/registry/service.js';
import type { Engine } from '../src/run/jobs.js';
import { RunManager } from '../src/run/manager.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

const HOST = 'qa.gen.test';
const PASSWORD = 'gen test password 123';
const ANSWER = JSON.stringify({
  requirements: [{ id: 'R1', text: 'Sign in with email and password' }, { id: 'R2', text: 'Reset a forgotten password' }],
  cases: [
    { title: 'Sign in with valid credentials', module: 'Authentication', type: 'functional', priority: 'high', preconditions: 'A test user exists',
      steps: [{ action: 'Open the sign-in page', data: '', expected: 'The form shows' }, { action: 'Enter <test user email> and <valid password>', data: '', expected: '' }],
      expected: 'The dashboard opens', covers: ['R1'] },
    { title: 'Reset password link is emailed', module: 'Authentication', type: 'security', priority: 'critical',
      steps: ['Open Forgot password', 'Enter the email'], expected: 'A reset email arrives', covers: ['R2'] },
    { title: 'x', module: '', type: 'nonsense', steps: [], expected: '' },
  ],
});

describe('parsing what the AI wrote', () => {
  it('keeps complete cases when the answer was cut short', () => {
    const cut = ANSWER.slice(0, ANSWER.indexOf('{"title":"Reset') + 12);
    const r = parseGenerated(cut, { types: ['functional'], modules: [], existingTitles: [] });
    expect(r.truncated).toBe(true);
    expect(r.cases.map((c) => c.title)).toEqual(['Sign in with valid credentials']);
  });
  it('drops unusable cases, fixes unknown types and flags duplicates of existing cases', () => {
    const r = parseGenerated(ANSWER, { types: ['functional'], modules: [], existingTitles: ['Sign in with VALID credentials!'] });
    expect(r.cases).toHaveLength(2);
    expect(r.cases[0]!.duplicateOf).toBe('Sign in with VALID credentials!');
    expect(r.cases[1]!.testType).toBe('security');
    expect(r.cases[1]!.steps[0]!.action).toBe('Open Forgot password');
    expect(r.requirements).toHaveLength(2);
  });
  it('makes short ID codes', () => {
    expect(idCode('Finance OS', 3)).toBe('FIN');
    expect(idCode('Authentication')).toBe('AUTH');
    expect(idCode('UI')).toBe('UI');
  });
});

describe('AI test generation in the dashboard', () => {
  let db: Db; let dash: ReturnType<typeof createDashboard>; let cookie: string; let appId: string; let tenantId: string; let otherCookie: string;
  let llm: ScriptedLlm;
  beforeAll(async () => {
    db = await freshDb();
    const vault = testVault();
    const t = await twoTenants(db);
    tenantId = t.a.tenantId;
    appId = (await new TenantRegistry(db, vault, tenantId).createApplication({ name: 'Finance OS', baseUrl: 'https://finance.example.com' })).id;
    const auth = new AuthService(db, new MemoryMailer(), { publicUrl: `http://${HOST}`, allowRegistration: false });
    const engine: Engine = {
      model: 'claude-haiku-4-5', aiConfigured: true, canUseBrowser: false, makeLlm: () => (llm = new ScriptedLlm([ANSWER])),
      makeTrial: (async () => { throw new Error('no'); }) as unknown as Engine['makeTrial'], explore: async () => null, record: async () => '',
      inbox: () => new MissingInbox(), workDir: '/tmp/g', debugDir: '/tmp/g', browserOpts: () => ({ noSandbox: true }),
    };
    dash = createDashboard({ db, vault, auth, allowedHosts: [HOST], manager: new RunManager(async () => { throw new Error('no runs'); }), engine, rateLimitScale: 1000 });
    const signIn = async (tid: string, email: string) => {
      await t.admin.addUser(tid, email, 'owner');
      await auth.setPasswordByEmail(email, PASSWORD);
      const r = await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email, password: PASSWORD }).expect(200);
      return String(r.headers['set-cookie']![0]).split(';')[0]!;
    };
    cookie = await signIn(tenantId, 'gen-owner@a.test');
    otherCookie = await signIn(t.b.tenantId, 'gen-other@b.test');
  });
  const H = (r: any, c = cookie) => r.set('Host', HOST).set('Cookie', c).set('X-QA-Dashboard', '1');
  const settings = { text: 'Users sign in with email and password. They can reset a forgotten password by email.', types: ['functional', 'security'], coverage: 'standard' };

  it('estimates, generates, and saves cases as drafts with no test', async () => {
    const base = '/api/apps/' + appId;
    const est = (await H(request(dash).post(base + '/generate/estimate')).send(settings).expect(200)).body;
    expect(est.estimate.usd).toBeGreaterThan(0);
    await H(request(dash).post(base + '/generate')).send(settings).expect(400); // needs confirm
    const g = (await H(request(dash).post(base + '/generate')).send({ ...settings, confirm: true }).expect(200)).body;
    expect(g.cases.map((c: any) => c.id)).toEqual(['FIN-AUTH-001', 'FIN-AUTH-002']);
    expect(llm.requests[0]!.messages[0]!.content).toContain('reset a forgotten password');
    const list = (await H(request(dash).get(base + '/generate/batches')).expect(200)).body.batches;
    expect(list[0]).toMatchObject({ id: g.id, cases: 2, saved: 0 });
    const toSave = g.cases.map((c: any) => ({ key: c.key, id: c.id, title: c.title, module: c.module, testType: c.testType, priority: c.priority, preconditions: c.preconditions, steps: c.steps.map((s: any) => ({ ...s, data: s.data || '', expected: s.expected || '' })), expected: c.expected }));
    toSave[1].id = 'bad';
    const sv = (await H(request(dash).post(base + '/generate/' + g.id + '/save')).send({ cases: toSave }).expect(200)).body;
    expect(sv.saved).toBe(1);
    expect(sv.skipped[0].reason).toMatch(/ID must look like/);
    const cases = (await H(request(dash).get(base + '/cases')).expect(200)).body.cases;
    const c = cases.find((x: any) => x.id === 'FIN-AUTH-001');
    expect(c).toMatchObject({ state: 'not_compiled', origin: 'ai', testType: 'functional', priority: 'high' });
    expect(c.tags).toContain('ai-generated');
    expect((await new CompiledTestStore(db, tenantId).currentFor(appId)).size).toBe(0);
    const d = (await H(request(dash).get(base + '/cases/FIN-AUTH-001')).expect(200)).body;
    expect(d.stepRows[0].action).toMatch(/^Preconditions: A test user exists/);
    // Saving the same case again is refused, not overwritten.
    toSave[1].id = 'FIN-AUTH-002';
    const again = (await H(request(dash).post(base + '/generate/' + g.id + '/save')).send({ cases: toSave }).expect(200)).body;
    expect(again.saved).toBe(1);
    expect(again.skipped[0].reason).toMatch(/already exists/);
    const x = await H(request(dash).get(base + '/generate/' + g.id + '/export.xlsx')).expect(200);
    expect(x.headers['content-type']).toMatch(/spreadsheetml/);
    // Another workspace sees nothing.
    await H(request(dash).get(base + '/generate/' + g.id), otherCookie).expect(404);
  });
  it('reads requirement text from an uploaded document', async () => {
    const r = await H(request(dash).post('/api/apps/' + appId + '/generate/extract')).set('Content-Type', 'application/octet-stream').set('X-File-Name', 'reqs.md')
      .send(Buffer.from('# Login\n\nUsers must sign in with email and password before seeing the dashboard.\n')).expect(200);
    expect(r.body.text).toContain('Users must sign in');
  });
});
