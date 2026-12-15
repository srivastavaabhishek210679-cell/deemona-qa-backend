import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDashboard } from '../src/api/dashboard.js';
import { AuthService } from '../src/auth/service.js';
import { MemoryMailer } from '../src/auth/mailer.js';
import { MissingInbox } from '../src/inbox/resendInbox.js';
import { confirmedFacts, errorType } from '../src/compiler/failureAnalysis.js';
import { ScriptedLlm } from '../src/compiler/llm.js';
import type { Db } from '../src/db/index.js';
import { RunStore } from '../src/orchestrator/runStore.js';
import { TenantRegistry } from '../src/registry/service.js';
import { RunManager } from '../src/run/manager.js';
import type { Engine } from '../src/run/jobs.js';
import { ScenarioStore } from '../src/scenarios/store.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

const HOST = '127.0.0.1:4200';
const PW = 'correct horse battery';
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const ANSWER = JSON.stringify({
  probableCause: { summary: 'The reset endpoint returned 500, so no success message was shown.', category: 'application_defect', confidence: 'high', reasoning: 'The network log shows 500 POST /api/auth/reset.' },
  recommendations: ['Check the reset API logs for the 500 error.', 'Verify the email service settings.'],
  regressionSuggestions: ['Add an API test for POST /api/auth/reset.'],
  defect: { title: 'Password reset returns 500', description: 'Steps: ... Expected: message. Actual: error.', severity: 'S2' },
});

let db: Db; let dash: ReturnType<typeof createDashboard>; let dir = '';
let tenantId = ''; let appId = ''; let runId = ''; let failId = ''; let passId = ''; let owner = ''; let other = ''; let viewer = '';
let llm: ScriptedLlm | null = null;

beforeAll(async () => {
  db = await freshDb();
  dir = await mkdtemp(path.join(os.tmpdir(), 'rr-'));
  const vault = testVault();
  const t = await twoTenants(db);
  tenantId = t.a.tenantId;
  appId = (await new TenantRegistry(db, vault, tenantId).createApplication({ name: 'Finance OS', baseUrl: 'https://finance.example.com' })).id;
  const store = new ScenarioStore(db, tenantId);
  await store.create(appId, 'FIN-AUTH-003', { title: 'Verify password reset flow', section: 'Authentication', steps: '', expected: 'A reset email is sent.',
    stepRows: [{ action: 'Open the login page', data: '', expected: 'Login page is shown' }, { action: 'Click Forgot password', data: '', expected: 'Reset form is shown' },
      { action: 'Enter the email', data: 'qa@x.test', expected: 'Email accepted' }, { action: 'Click Send reset link', data: '', expected: 'Success message is shown' },
      { action: 'Check the inbox', data: '', expected: 'Reset email received' }] }, 'seed');
  await store.create(appId, 'FIN-AUTH-001', { title: 'Sign in', section: 'Authentication', steps: 'Sign in', expected: 'Dashboard' }, 'seed');
  const rs = new RunStore(db, tenantId);
  runId = await rs.createRun(appId, 'dashboard', { name: 'Regression v2.4', suite: 'all', triggeredBy: 'owner@a.test' });
  await rs.markStarted(runId);
  const shot = path.join(dir, 'shot.png');
  await writeFile(shot, PNG);
  const video = path.join(dir, 'v.webm');
  await writeFile(video, Buffer.from('1a45dfa3', 'hex'));
  await rs.sinkFor(runId).record({
    scenarioId: 'FIN-AUTH-003', title: 'Verify password reset flow', status: 'fail', durationMs: 12_000,
    message: 'expect(locator).toBeVisible() failed\nLocator: getByText("Reset link sent")\nExpected: visible\nTimeout 5000ms exceeded.',
    steps: [{ title: '1. Open the login page', status: 'pass', ms: 2100 }, { title: '2. Click Forgot password', status: 'pass', ms: 1800 },
      { title: '3. Enter the email', status: 'pass', ms: 2400 }, { title: '4. Click Send reset link', status: 'fail', ms: 5100, error: 'expect(locator).toBeVisible() failed' }],
    evidence: [{ kind: 'screenshot', path: shot }, { kind: 'video', path: video }, { kind: 'network', detail: '500 POST https://finance.example.com/api/auth/reset\n404 GET https://finance.example.com/favicon.ico' },
      { kind: 'console', detail: 'Uncaught: TypeError: cannot read reset' }, { kind: 'note', detail: 'aria:\n- heading "Reset your password"' }],
  });
  await rs.sinkFor(runId).record({ scenarioId: 'FIN-AUTH-001', title: 'Sign in', status: 'pass', durationMs: 3000, message: '', evidence: [] });
  await rs.markFinished(runId, 'completed');
  // The files are gone from disk (a redeploy): the evidence must still be served.
  await rm(dir, { recursive: true, force: true });
  const ids = (await db.query(`SELECT id, scenario_external_id FROM run_results WHERE run_id = $1`, [runId])).rows as any[];
  failId = ids.find((x) => x.scenario_external_id === 'FIN-AUTH-003').id;
  passId = ids.find((x) => x.scenario_external_id === 'FIN-AUTH-001').id;

  const auth = new AuthService(db, new MemoryMailer(), { publicUrl: `http://${HOST}`, allowRegistration: false });
  const engine: Engine = {
    model: 'claude-haiku-4-5', aiConfigured: true, canUseBrowser: false, makeLlm: () => (llm = new ScriptedLlm([ANSWER])),
    makeTrial: (async () => { throw new Error('no'); }) as unknown as Engine['makeTrial'], explore: async () => null, record: async () => '',
    inbox: () => new MissingInbox(), workDir: '/tmp/g', debugDir: '/tmp/g', browserOpts: () => ({ noSandbox: true }),
  };
  dash = createDashboard({ db, vault, auth, allowedHosts: [HOST], manager: new RunManager(async () => { throw new Error('no runs'); }), engine, rateLimitScale: 1000 });
  const signIn = async (tid: string, email: string, role: 'owner' | 'viewer' = 'owner') => {
    await t.admin.addUser(tid, email, role);
    await auth.setPasswordByEmail(email, PW);
    const r = await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email, password: PW }).expect(200);
    return String(r.headers['set-cookie']![0]).split(';')[0]!;
  };
  owner = await signIn(tenantId, 'rr-owner@a.test');
  viewer = await signIn(tenantId, 'rr-viewer@a.test', 'viewer');
  other = await signIn(t.b.tenantId, 'rr-other@b.test');
});
afterAll(async () => { await db.close(); });

const get = (u: string, c = owner) => request(dash).get(u).set('Host', HOST).set('Cookie', c);
const post = (u: string, b: unknown = {}, c = owner) => request(dash).post(u).set('Host', HOST).set('Cookie', c).set('X-QA-Dashboard', '1').send(b as object);

describe('confirmed facts', () => {
  it('come from the evidence, not the AI', () => {
    expect(errorType('Timeout 5000ms exceeded.')).toBe('Timeout');
    expect(errorType('expect(locator).toHaveText')).toBe('Assertion failure');
    const f = confirmedFacts({ caseId: 'X', title: 'x', status: 'fail', message: 'expect(x).toBeVisible() failed', steps: [{ title: '1. a', status: 'pass', ms: 1 }, { title: '2. b', status: 'fail', ms: 2000 }], expected: [{ action: 'a', expected: '' }, { action: 'b', expected: '' }, { action: 'c', expected: '' }], expectedResult: '', console: '', network: '500 POST /api/x\n404 GET /favicon.ico', notes: [], code: '' });
    expect(f.map((x) => x.text)).toEqual(['Step 2 "b" failed after 2.0s.', '1 later step was not executed.', 'Assertion failure: expect(x).toBeVisible() failed', 'The server answered 500 POST /api/x']);
  });
});

describe('run results', () => {
  it('summarises the run and lists its results', async () => {
    const d = (await get(`/api/test-runs/${runId}/detail`).expect(200)).body;
    expect(d.run).toMatchObject({ code: 'RUN-0001', name: 'Regression v2.4', status: 'completed', environment: 'staging', triggeredBy: 'owner@a.test', suiteLabel: 'Full Regression' });
    expect(d.counts).toMatchObject({ pass: 1, fail: 1 });
    expect(d.evidence).toEqual({ screenshots: 1, videos: 1, defects: 0 });
    expect(d.results.find((x: any) => x.caseId === 'FIN-AUTH-003')).toMatchObject({ status: 'fail', failedStep: 4, shots: 1, title: 'Verify password reset flow' });
    await get(`/api/test-runs/${runId}/detail`, other).expect(404);
  });

  it('matches written steps with what ran, and shows the evidence', async () => {
    const r = (await get(`/api/run-results/${failId}`).expect(200)).body;
    expect(r.steps).toHaveLength(5);
    expect(r.steps[0]).toMatchObject({ status: 'pass', expected: 'Login page is shown', actual: 'As expected' });
    expect(r.steps[3]).toMatchObject({ status: 'fail', expected: 'Success message is shown', actual: 'expect(locator).toBeVisible() failed' });
    expect(r.steps[4]).toMatchObject({ status: 'not_run', actual: '(not executed)' });
    expect(r.errorType).toBe('Assertion failure');
    expect(r.facts.map((f: any) => f.kind)).toEqual(['step', 'step', 'assertion', 'http', 'console']);
    const shot = r.evidence.find((e: any) => e.kind === 'screenshot');
    expect(shot).toMatchObject({ stored: true, step: 4 });
    expect(r.evidence.find((e: any) => e.aria).detail).toBe('');
    const img = await get(`/api/run-results/${failId}/evidence/${shot.id}`).expect(200);
    expect(img.headers['content-type']).toContain('image/png');
    expect(Buffer.compare(img.body, PNG)).toBe(0);
    const vid = r.evidence.find((e: any) => e.kind === 'video');
    expect((await get(`/api/run-results/${failId}/evidence/${vid.id}`).expect(200)).headers['content-type']).toContain('video/webm');
    await get(`/api/run-results/${failId}/evidence/${shot.id}`, other).expect(404);
    await get(`/api/run-results/${failId}`, other).expect(404);
    const media = (await get(`/api/test-runs/${runId}/media?kind=screenshot`).expect(200)).body.items;
    expect(media).toHaveLength(1);
  });

  it('keeps AI analysis separate from confirmed facts and never changes the case', async () => {
    const before = (await new ScenarioStore(db, tenantId).get(appId, 'FIN-AUTH-003'))!;
    await post(`/api/run-results/${passId}/analysis`).expect(409);
    await post(`/api/run-results/${failId}/analysis`, {}, viewer).expect(403);
    const a = (await post(`/api/run-results/${failId}/analysis`).expect(200)).body;
    expect(a.probableCause).toMatchObject({ category: 'application_defect', confidence: 'high' });
    expect(a.recommendations).toHaveLength(2);
    expect(llm!.requests[0]!.messages[0]!.content).toContain('500 POST');
    const r = (await get(`/api/run-results/${failId}`).expect(200)).body;
    expect(r.analysis.probableCause.summary).toContain('500');
    expect(r.facts.length).toBeGreaterThan(0);
    const after = (await new ScenarioStore(db, tenantId).get(appId, 'FIN-AUTH-003'))!;
    expect(after.sourceHash).toBe(before.sourceHash);
    expect(after.updatedAt).toEqual(before.updatedAt);
  });

  it('raises defects with their own numbers', async () => {
    const d1 = (await post(`/api/run-results/${failId}/defects`, { title: 'Password reset returns 500', severity: 'S2', source: 'ai' }).expect(201)).body.defect;
    const d2 = (await post(`/api/run-results/${failId}/defects`, { title: 'Second defect' }).expect(201)).body.defect;
    expect([d1.number, d2.number]).toEqual([1, 2]);
    await post(`/api/run-results/${failId}/defects`, { title: 'x' }, viewer).expect(403);
    await post(`/api/run-results/${failId}/defects`, { title: 'Nope' }, other).expect(404);
    const list = (await get(`/api/test-runs/${runId}/defects`).expect(200)).body.defects;
    expect(list.map((x: any) => x.number)).toEqual([2, 1]);
    await request(dash).patch(`/api/defects/${d1.id}`).set('Host', HOST).set('Cookie', owner).set('X-QA-Dashboard', '1').send({ status: 'fixed' }).expect(200);
    await request(dash).patch(`/api/defects/${d1.id}`).set('Host', HOST).set('Cookie', other).set('X-QA-Dashboard', '1').send({ status: 'closed' }).expect(404);
    expect((await get(`/api/test-runs/${runId}/detail`)).body.evidence.defects).toBe(2);
  });

  it('gives logs and exports', async () => {
    const l = (await get(`/api/test-runs/${runId}/logs`).expect(200)).body.lines;
    expect(l.some((x: any) => x.level === 'error' && x.text.startsWith('FAIL 4. Click Send reset link'))).toBe(true);
    expect(l.some((x: any) => x.text.startsWith('Network: 500 POST'))).toBe(true);
    expect(l.some((x: any) => x.text.includes('heading'))).toBe(false);
    const txt = await get(`/api/test-runs/${runId}/logs?format=text`).expect(200);
    expect(txt.headers['content-disposition']).toContain('RUN-0001-log.txt');
    const x = await get(`/api/test-runs/${runId}/export.xlsx`).buffer(true).parse((res, cb) => { const b: Buffer[] = []; res.on('data', (c: Buffer) => b.push(c)); res.on('end', () => cb(null, Buffer.concat(b))); }).expect(200);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(x.body);
    expect(wb.getWorksheet('Results')!.getRow(2).getCell(4).value).toBe('Failed');
    expect((await get(`/report/${runId}?download=1`).expect(200)).headers['content-disposition']).toContain('attachment');
  });
});
