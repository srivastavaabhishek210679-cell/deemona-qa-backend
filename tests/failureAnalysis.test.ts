import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { areaFromEvidence, confidencePct, normalisePath, signature, similarity } from '../src/analysis/groups.js';
import { createDashboard, type StartRun } from '../src/api/dashboard.js';
import { AuthService } from '../src/auth/service.js';
import { MemoryMailer } from '../src/auth/mailer.js';
import { ScriptedLlm } from '../src/compiler/llm.js';
import { CompiledTestStore } from '../src/compiler/store.js';
import type { Db } from '../src/db/index.js';
import { MissingInbox } from '../src/inbox/resendInbox.js';
import { RunStore } from '../src/orchestrator/runStore.js';
import { TenantRegistry } from '../src/registry/service.js';
import { Alerter } from '../src/run/alerts.js';
import type { Engine } from '../src/run/jobs.js';
import { ScenarioStore } from '../src/scenarios/store.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

const HOST = '127.0.0.1:4200';
const PW = 'correct horse battery';
const ANSWER = JSON.stringify({
  probableCause: { summary: 'The reset API returned 500.', category: 'application_defect', confidence: 'high', reasoning: 'network log' },
  area: 'configuration', confidencePct: 96, contributingFactors: ['Email service not reachable'], recommendedFix: ['Set SMTP_HOST in production'], risk: 'high', notify: ['development'],
  recommendations: ['Check the API logs'], regressionSuggestions: [], defect: { title: 'Reset 500', description: 'x', severity: 'S2' },
});
const RESET = { msg: 'expect(locator).toBeVisible() failed\nLocator: getByText(/reset link sent/i)', net: (id: number) => `500 POST https://fin.example.com/api/auth/reset/${id}` };

let db: Db; let dash: ReturnType<typeof createDashboard>; let mailer: MemoryMailer;
let tenantId = ''; let appId = ''; let oldRun = ''; let run = ''; let owner = ''; let viewer = ''; let other = '';
const started: { ids?: string[] }[] = [];
const rid = async (runId: string, cid: string) => (await db.query(`SELECT id FROM run_results WHERE run_id = $1 AND scenario_external_id = $2`, [runId, cid])).rows[0]!.id as string;

beforeAll(async () => {
  db = await freshDb();
  const vault = testVault();
  const t = await twoTenants(db);
  tenantId = t.a.tenantId;
  appId = (await new TenantRegistry(db, vault, tenantId).createApplication({ name: 'Finance OS', baseUrl: 'https://fin.example.com' })).id;
  const ss = new ScenarioStore(db, tenantId);
  const cases: [string, string, 'high' | 'critical' | 'medium'][] = [['FIN-AUTH-003', 'Authentication', 'high'], ['FIN-NOTIF-001', 'Notifications', 'critical'], ['FIN-UI-001', 'Dashboard', 'medium'], ['FIN-AUTH-001', 'Authentication', 'medium'], ['FIN-AUTH-002', 'Authentication', 'medium'], ['FIN-AUTH-004', 'Authentication', 'medium']];
  for (const [id, sec, p] of cases) await ss.create(appId, id, { title: id + ' title', section: sec, steps: 'Do it', expected: 'Works', priority: p }, 'seed');
  const cs = new CompiledTestStore(db, tenantId);
  for (const c of await ss.list(appId)) await cs.save(appId, { scenarioId: c.id, sourceHash: c.sourceHash, code: 'await page.goto("/")', model: 'm', attempts: 1 });
  await cs.setStatus(appId, cases.map((c) => c[0]), 'approved', 'seed');
  const rs = new RunStore(db, tenantId);
  const rec = async (runId: string, id: string, status: 'pass' | 'fail', message = '', network = '') => rs.sinkFor(runId).record({ scenarioId: id, title: id, status, message, durationMs: 1000, evidence: network ? [{ kind: 'network', detail: network }] : [] });
  oldRun = await rs.createRun(appId, 'dashboard'); await rs.markStarted(oldRun);
  await rec(oldRun, 'FIN-AUTH-003', 'fail', RESET.msg, RESET.net(11));
  await rec(oldRun, 'FIN-UI-001', 'pass');
  await rs.markFinished(oldRun, 'completed');
  await db.query(`UPDATE runs SET created_at = now() - interval '2 days' WHERE id = $1`, [oldRun]);
  await db.query(`UPDATE run_results SET created_at = now() - interval '2 days' WHERE run_id = $1`, [oldRun]);
  run = await rs.createRun(appId, 'dashboard', { name: 'Regression v2.4' }); await rs.markStarted(run);
  await rec(run, 'FIN-AUTH-003', 'fail', RESET.msg, RESET.net(57));
  await rec(run, 'FIN-NOTIF-001', 'fail', 'Error: reset email not received in time', '500 POST https://fin.example.com/api/auth/reset/91');
  await rec(run, 'FIN-UI-001', 'fail', 'locator.click: Timeout 5000ms exceeded.\nwaiting for getByRole("button", { name: "Export" })');
  await rec(run, 'FIN-AUTH-001', 'pass');
  await rs.markFinished(run, 'completed');
  mailer = new MemoryMailer();
  const auth = new AuthService(db, new MemoryMailer(), { publicUrl: `http://${HOST}`, allowRegistration: false });
  const engine: Engine = {
    model: 'claude-haiku-4-5', aiConfigured: true, canUseBrowser: false, makeLlm: () => new ScriptedLlm([ANSWER]),
    makeTrial: (async () => { throw new Error('no'); }) as unknown as Engine['makeTrial'], explore: async () => null, record: async () => '',
    inbox: () => new MissingInbox(), workDir: '/tmp/g', debugDir: '/tmp/g', browserOpts: () => ({ noSandbox: true }),
  };
  const startRun: StartRun = async (req) => { started.push({ ids: req.ids }); return { runId: 'x', summary: { counts: {} } as any, seedLog: [], ignoredDependencies: [], parallel: { workers: 1, alone: [] } }; };
  dash = createDashboard({ db, vault, auth, allowedHosts: [HOST], startRun, engine, rateLimitScale: 1000, alerter: new Alerter({ db, mailer, publicUrl: 'https://qa.example.com' }) });
  const signIn = async (tid: string, email: string, role: 'owner' | 'viewer' | 'tester' = 'owner') => {
    await t.admin.addUser(tid, email, role);
    await auth.setPasswordByEmail(email, PW);
    const r = await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email, password: PW }).expect(200);
    return String(r.headers['set-cookie']![0]).split(';')[0]!;
  };
  owner = await signIn(tenantId, 'fa-owner@a.test');
  viewer = await signIn(tenantId, 'fa-viewer@a.test', 'viewer');
  await t.admin.addUser(tenantId, 'fa-tester@a.test', 'tester');
  other = await signIn(t.b.tenantId, 'fa-other@b.test');
});
afterAll(async () => { await db.close(); });
const get = (u: string, c = owner) => request(dash).get(u).set('Host', HOST).set('Cookie', c);
const post = (u: string, b: unknown = {}, c = owner) => request(dash).post(u).set('Host', HOST).set('Cookie', c).set('X-QA-Dashboard', '1').send(b as object);

describe('grouping failures', () => {
  it('treats the same error at the same place as one kind of failure', () => {
    expect(normalisePath('https://x.test/api/invoices/123/lines/9?x=1')).toBe('/api/invoices/:id/lines/:id');
    const a = signature({ message: RESET.msg, network: RESET.net(1) });
    const b = signature({ message: 'something else', network: RESET.net(2) });
    expect(a.key).toBe(b.key);
    expect(a.label).toBe('500 from POST /api/auth/reset/:id');
    expect(signature({ message: 'locator.click: Timeout', network: '' }).key).not.toBe(a.key);
    expect(similarity({ message: RESET.msg, network: RESET.net(1) }, { message: RESET.msg, network: RESET.net(2) })).toBeGreaterThanOrEqual(90);
    expect(similarity({ message: 'expect(x).toHaveText("A")', network: '' }, { message: 'net::ERR_CONNECTION_REFUSED', network: '' })).toBeLessThan(50);
    expect(areaFromEvidence({ message: 'x', network: RESET.net(1) })).toBe('api_service');
    expect(areaFromEvidence({ message: 'expect(locator).toBeVisible() failed', network: '' })).toBe('ui_validation');
    expect(confidencePct({ probableCause: { confidence: 'medium' } })).toBe(70);
  });
});

describe('the failure analysis screen', () => {
  it('lists failures, groups them and finds recurring ones', async () => {
    const d = (await get(`/api/failure-analysis?app=${appId}`).expect(200)).body;
    expect(d.run.id).toBe(run);
    expect(d.kpi).toMatchObject({ total: 4, passed: 1, failed: 3, groups: 2, rootCauses: 0, confidence: null });
    const g500 = d.groups.find((g: any) => g.endpoint === 'POST /api/auth/reset/:id');
    expect(g500.cases.sort()).toEqual(['FIN-AUTH-003', 'FIN-NOTIF-001']);
    expect(g500.recurring).toMatchObject({ occurrences: 1, runs: 1 });
    expect(g500.risk).toBe('critical');
    expect(d.insights).toEqual({ api_service: 2, ui_validation: 1 });
    expect(d.modules.find((m: any) => m.module === 'Authentication')).toMatchObject({ failed: 1, approvedTests: 4, level: 'medium' });
    expect(d.runs.map((r: any) => r.id)).toEqual([run, oldRun]);
    expect((await get(`/api/failure-analysis?app=${appId}&run=${oldRun}`).expect(200)).body.kpi.failed).toBe(1);
    await get(`/api/failure-analysis?app=${appId}`, other).expect(404);
    expect((await get('/api/failure-analysis', other).expect(200)).body.run).toBeNull();
  });

  it('uses the AI area and confidence once a case is analysed', async () => {
    await post(`/api/run-results/${await rid(run, 'FIN-AUTH-003')}/analysis`).expect(200);
    const d = (await get(`/api/failure-analysis?app=${appId}`).expect(200)).body;
    const r = d.failed.find((x: any) => x.caseId === 'FIN-AUTH-003');
    expect(r).toMatchObject({ area: 'configuration', confidence: 96, analysed: true, recommendedFix: ['Set SMTP_HOST in production'] });
    expect(d.kpi).toMatchObject({ rootCauses: 1, confidence: 96 });
  });

  it('shows impact, history and similar earlier failures', async () => {
    const i = (await get(`/api/run-results/${await rid(run, 'FIN-AUTH-003')}/insight`).expect(200)).body;
    expect(i.impact.affectedTests.sort()).toEqual(['FIN-AUTH-003', 'FIN-NOTIF-001']);
    expect(i.impact.modules.sort()).toEqual(['Authentication', 'Notifications']);
    expect(i.impact.risk).toBe('critical');
    expect(i.history).toMatchObject({ occurrences: 1, runs: 1 });
    const old = i.similar.find((x: any) => x.runCode === 'RUN-0001');
    expect(old).toMatchObject({ caseId: 'FIN-AUTH-003', sameGroup: true });
    expect(old.match).toBeGreaterThanOrEqual(90);
    expect(old.next).toMatchObject({ status: 'fail', runCode: 'RUN-0002' });
    expect(i.actions).toMatchObject({ defects: 0, regression: false, rerun: null, notified: null });
    expect(i.team).toMatchObject({ qa: 1, mail: true });
    expect(i.team.admins).toBeGreaterThanOrEqual(1);
    await get(`/api/run-results/${await rid(run, 'FIN-AUTH-003')}/insight`, other).expect(404);
  });

  it('tells chosen people and records it, without changing anything else', async () => {
    const r = await rid(run, 'FIN-AUTH-003');
    await post(`/api/run-results/${r}/notify`, { audiences: ['qa'] }, viewer).expect(403);
    await post(`/api/run-results/${r}/notify`, { audiences: ['alerts'] }).expect(409); // no alert addresses set
    const out = (await post(`/api/run-results/${r}/notify`, { audiences: ['qa'], note: 'Please check the SMTP settings' }).expect(200)).body;
    expect(out.sent).toEqual(['fa-tester@a.test']);
    const m = mailer.sent.at(-1)!;
    expect(m.subject).toContain('FIN-AUTH-003');
    expect(m.text).toContain('Probable root cause (AI, not confirmed)');
    expect(m.text).toContain('https://qa.example.com/#/run/' + run);
    expect((await get(`/api/run-results/${r}/insight`)).body.actions.notified.to).toEqual(['qa']);
    await post(`/api/run-results/${r}/notify`, { audiences: ['qa'] }, other).expect(404);
  });

  it('re-runs only the chosen failed cases', async () => {
    await post('/api/test-runs/rerun', { runIds: [run], cases: ['FIN-UI-001'] }).expect(200);
    await new Promise((res) => setTimeout(res, 50));
    expect(started.at(-1)!.ids).toEqual(['FIN-UI-001']);
  });

  it('shows trends and recurring failures', async () => {
    const t = (await get(`/api/failure-trends?app=${appId}&days=30`).expect(200)).body;
    expect(t.days).toHaveLength(30);
    expect(t.total).toBe(4);
    expect(t.recurring[0]).toMatchObject({ runs: 2, occurrences: 3, label: '500 from POST /api/auth/reset/:id' });
    await get(`/api/failure-trends?app=${appId}`, other).expect(404);
  });
});
