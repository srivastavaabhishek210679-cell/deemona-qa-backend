import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { createDashboard } from '../src/api/dashboard.js';
import { AuthService } from '../src/auth/service.js';
import { MemoryMailer } from '../src/auth/mailer.js';
import { ScriptedLlm } from '../src/compiler/llm.js';
import { classifyFailure, RepairStore, weakened, checkedValues } from '../src/compiler/repair.js';
import { CompiledTestStore } from '../src/compiler/store.js';
import type { Db } from '../src/db/index.js';
import { MissingInbox } from '../src/inbox/resendInbox.js';
import { RunStore } from '../src/orchestrator/runStore.js';
import { TenantRegistry } from '../src/registry/service.js';
import { runRepairJob, type Engine } from '../src/run/jobs.js';
import { RunManager, type JobContext } from '../src/run/manager.js';
import { ScenarioStore } from '../src/scenarios/store.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

const OLD = "await login('A-owner');\nawait page.goto('/invoices');\nawait page.getByRole('button', { name: 'Create invoice' }).click();\nawait expect(page.getByText('Invoice created', { exact: true })).toBeVisible();";
const FIXED = "await login('A-owner');\nawait page.goto('/invoices');\nawait page.getByRole('button', { name: 'Create new invoice' }).click();\nawait expect(page.getByText('Invoice created', { exact: true })).toBeVisible();";
const WEAK = "await login('A-owner');\nawait page.goto('/invoices');\nawait page.getByRole('button', { name: 'Create new invoice' }).click();\nawait expect(page.locator('body')).toBeVisible();";
const LOCATOR_FAIL = "locator.click: Timeout 30000ms exceeded. Call log: waiting for getByRole('button', { name: 'Create invoice' })";

describe('classifying a failure', () => {
  it('separates things a test change can fix from app problems', () => {
    expect(classifyFailure(LOCATOR_FAIL)).toBe('locator');
    expect(classifyFailure('Error: expect(locator).toBeVisible() failed. element(s) not found')).toBe('locator');
    expect(classifyFailure('The test steps passed, but the app returned 1 server error(s): 500 POST /api/x')).toBe('app_error');
    expect(classifyFailure('The test steps passed, but the browser Console showed 2 error(s): x')).toBe('app_error');
    expect(classifyFailure('expect(locator).toHaveText(expected) Expected string: "Paid" Received string: "Draft"')).toBe('assertion');
    expect(classifyFailure('something odd')).toBe('other');
  });
});

describe('a fix may not weaken the test', () => {
  it('lists the values a test checks for', () => {
    expect(checkedValues("await expect(page.getByText('Row')).toHaveText('Paid');\nawait expect(x).toBe(5);")).toEqual(['Paid']);
  });
  it('accepts a change of locators only', () => {
    expect(weakened(OLD, FIXED)).toEqual([]);
  });
  it('rejects a removed check or a dropped expected value', () => {
    expect(weakened(OLD, WEAK).join(' ')).toMatch(/specific/);
    const old2 = "await expect(page.getByRole('cell')).toHaveText('Paid');\nawait expect(page.getByRole('heading')).toBeVisible();";
    expect(weakened(old2, "await expect(page.getByRole('cell')).toHaveText('Draft');\nawait expect(page.getByRole('heading')).toBeVisible();").join(' ')).toMatch(/"Paid"/);
    expect(weakened(old2, "await expect(page.getByRole('heading')).toBeVisible();").join(' ')).toMatch(/fewer/);
  });
});

let db: Db;
let tenantId: string;
let otherTenantId: string;
let appId: string;
let admin: Awaited<ReturnType<typeof twoTenants>>['admin'];
let calls: string[] = [];
let reports: { id: string; status: string }[] = [];
const vault = testVault();
const ctx = (signal = new AbortController().signal): JobContext => ({ signal, report: (i) => reports.push(i), note: () => undefined });
const ids = () => ({ db, vault, tenantId, applicationId: appId });

const engine = (o: { trial: { ok: boolean; error?: string; snapshot?: string }[]; llm: string[] }): Engine => {
  let n = 0;
  return {
    model: 'claude-haiku-4-5', aiConfigured: true, canUseBrowser: true,
    makeLlm: () => new ScriptedLlm(o.llm),
    makeTrial: (async () => ({ dryRun: async () => { calls.push('dry'); return o.trial[Math.min(n++, o.trial.length - 1)]!; }, close: async () => { calls.push('closed'); } })) as unknown as Engine['makeTrial'],
    explore: async () => null, record: async () => '', inbox: () => new MissingInbox(),
    workDir: '/tmp/x', debugDir: '/tmp/y', browserOpts: () => ({ noSandbox: true }),
  };
};

async function failingCase(id: string, code = OLD, message = LOCATOR_FAIL) {
  const hash = `h-${id}`;
  await new ScenarioStore(db, tenantId).importScenarios(appId, [{ id, section: 'Invoices', title: `Case ${id}`, steps: 'Create an invoice', expected: 'Invoice created', dependsOn: [], sourceHash: hash }]);
  const cs = new CompiledTestStore(db, tenantId);
  await cs.save(appId, { scenarioId: id, sourceHash: hash, code, model: 'm', attempts: 1 });
  await cs.setStatus(appId, [id], 'approved', 't');
  const rs = new RunStore(db, tenantId);
  const run = await rs.createRun(appId); await rs.markStarted(run);
  await rs.sinkFor(run).record({ scenarioId: id, title: `Case ${id}`, status: 'fail', message, durationMs: 1, evidence: [] });
  await rs.markFinished(run, 'completed');
}

beforeAll(async () => {
  db = await freshDb();
  const t = await twoTenants(db);
  admin = t.admin; tenantId = t.a.tenantId; otherTenantId = t.b.tenantId;
  const reg = new TenantRegistry(db, vault, tenantId);
  appId = (await reg.createApplication({ name: 'Finance OS', baseUrl: 'https://finance.example.com' })).id;
  await reg.saveCredential(appId, 'A-owner', { username: 'a@qa.test', password: 'never-shown' });
});
const reset = () => { calls = []; reports = []; };

describe('the repair job', () => {
  it('proposes a fix that passes a trial, and changes nothing yet', async () => {
    reset();
    await failingCase('R-1');
    const msg = await runRepairJob(ids(), engine({ trial: [{ ok: false, error: LOCATOR_FAIL, snapshot: '- button "Create new invoice"' }, { ok: true }], llm: [FIXED] }), ctx(), { caseId: 'R-1' });
    expect(msg).toMatch(/fix is ready/);
    expect(calls).toEqual(['dry', 'dry', 'closed']);
    const p = await new RepairStore(db, tenantId).pendingFor(appId, 'R-1');
    expect(p).toMatchObject({ verified: true, newCode: FIXED, oldCode: OLD, status: 'pending' });
    const cur = (await new CompiledTestStore(db, tenantId).currentFor(appId)).get('R-1')!;
    expect(cur.code).toBe(OLD);
    expect(cur.status).toBe('approved');
  });

  it('says so when the test passes again, and when the app is at fault', async () => {
    reset();
    await failingCase('R-2');
    expect(await runRepairJob(ids(), engine({ trial: [{ ok: true }], llm: [FIXED] }), ctx(), { caseId: 'R-2' })).toMatch(/nothing to repair/);
    expect(await new RepairStore(db, tenantId).pendingFor(appId, 'R-2')).toBeNull();
    await failingCase('R-3', OLD, 'The test steps passed, but the app returned 1 server error(s): 500 POST /api/cfo/brief');
    const llm = new ScriptedLlm([FIXED]);
    const e = engine({ trial: [{ ok: true }], llm: [FIXED] });
    expect(await runRepairJob(ids(), { ...e, makeLlm: () => llm }, ctx(), { caseId: 'R-3' })).toMatch(/problem in the app/);
    expect(llm.requests).toHaveLength(0); // no AI spent and no browser opened
  });

  it('does not touch a case that fails because a value is wrong', async () => {
    reset();
    await failingCase('R-4', OLD, 'expect(locator).toHaveText(expected) Expected string: "Paid" Received string: "Draft"');
    expect(await runRepairJob(ids(), engine({ trial: [{ ok: true }], llm: [FIXED] }), ctx(), { caseId: 'R-4' })).toMatch(/different value|real bug/);
    expect(calls).toEqual([]);
  });

  it('refuses a fix that drops a check, and tries again', async () => {
    reset();
    await failingCase('R-5');
    const llm = new ScriptedLlm([WEAK, FIXED]);
    const e = engine({ trial: [{ ok: false, error: LOCATOR_FAIL }, { ok: true }], llm: [] });
    const msg = await runRepairJob(ids(), { ...e, makeLlm: () => llm }, ctx(), { caseId: 'R-5' });
    expect(msg).toMatch(/fix is ready/);
    expect(llm.requests).toHaveLength(2);
    expect(llm.requests[1]!.messages[0]!.content).toMatch(/not allowed|Keep every check/);
    expect((await new RepairStore(db, tenantId).pendingFor(appId, 'R-5'))!.newCode).toBe(FIXED);
  });

  it('marks a fix that still fails as unverified, and passes on an app problem report', async () => {
    reset();
    await failingCase('R-6');
    const msg = await runRepairJob(ids(), engine({ trial: [{ ok: false, error: LOCATOR_FAIL }, { ok: false, error: 'still wrong' }], llm: [FIXED] }), ctx(), { caseId: 'R-6' });
    expect(msg).toMatch(/did not pass its trial/);
    expect((await new RepairStore(db, tenantId).pendingFor(appId, 'R-6'))!.verified).toBe(false);
    await failingCase('R-7');
    expect(await runRepairJob(ids(), engine({ trial: [{ ok: false, error: LOCATOR_FAIL }], llm: ['APP_PROBLEM: the invoice page returns an error'] }), ctx(), { caseId: 'R-7' })).toMatch(/app is at fault/);
    expect(await new RepairStore(db, tenantId).pendingFor(appId, 'R-7')).toBeNull();
  });

  it('closes the browser even when something throws', async () => {
    reset();
    await failingCase('R-8');
    const e = engine({ trial: [{ ok: false, error: LOCATOR_FAIL }], llm: [] });
    await expect(runRepairJob(ids(), { ...e, makeLlm: () => ({ model: 'x', complete: async () => { throw new Error('AI down'); } }) }, ctx(), { caseId: 'R-8' })).rejects.toThrow(/AI down/);
    expect(calls).toContain('closed');
  });

  it('keeps only one waiting suggestion per case', async () => {
    const store = new RepairStore(db, tenantId);
    const a = await store.create(appId, { scenarioId: 'R-9', sourceHash: 'h', oldCode: 'a', newCode: 'b', failure: '', verified: true, model: 'm', attempts: 1, note: '' });
    const b = await store.create(appId, { scenarioId: 'R-9', sourceHash: 'h', oldCode: 'a', newCode: 'c', failure: '', verified: true, model: 'm', attempts: 1, note: '' });
    expect((await store.pendingFor(appId, 'R-9'))!.id).toBe(b);
    expect((await store.get(appId, a))!.status).toBe('dismissed');
    expect(await store.decide(b, 'applied', 'x')).toBe(true);
    expect(await store.decide(b, 'dismissed', 'x')).toBe(false);
  });
});

describe('the repair buttons', () => {
  const HOST = '127.0.0.1:4200';
  const PASSWORD = 'correct horse battery';
  let dash: ReturnType<typeof createDashboard>;
  let owner = '', viewer = '', otherOwner = '';
  const get = (url: string, c = () => owner) => request(dash).get(url).set('Host', HOST).set('Cookie', c());
  const post = (url: string, body: unknown = {}, c = () => owner) => request(dash).post(url).set('Host', HOST).set('Cookie', c()).set('X-QA-Dashboard', '1').send(body as object);
  const del = (url: string, c = () => owner) => request(dash).delete(url).set('Host', HOST).set('Cookie', c()).set('X-QA-Dashboard', '1');
  beforeAll(async () => {
    const auth = new AuthService(db, new MemoryMailer(), { publicUrl: `http://${HOST}`, allowRegistration: false });
    dash = createDashboard({ db, vault, auth, allowedHosts: [HOST], manager: new RunManager(async () => { throw new Error('no runs'); }), engine: engine({ trial: [{ ok: false, error: LOCATOR_FAIL }, { ok: true }], llm: [FIXED] }), rateLimitScale: 1000 });
    const n = Math.random().toString(36).slice(2, 8);
    const signIn = async (email: string, role: 'owner' | 'viewer', tenant = tenantId) => {
      await admin.addUser(tenant, email, role);
      await auth.setPasswordByEmail(email, PASSWORD);
      const res = await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email, password: PASSWORD }).expect(200);
      return String(res.headers['set-cookie']![0]).split(';')[0]!;
    };
    owner = await signIn(`rp-owner-${n}@a.test`, 'owner');
    viewer = await signIn(`rp-viewer-${n}@a.test`, 'viewer');
    otherOwner = await signIn(`rp-other-${n}@b.test`, 'owner', otherTenantId);
  });

  it('runs the job, shows the suggestion on the case, and applies it only on request', async () => {
    await failingCase('R-10');
    await post(`/api/apps/${appId}/cases/R-10/repair`, {}, () => viewer).expect(403);
    await post(`/api/apps/${appId}/cases/R-10/repair`).expect(202);
    for (let i = 0; i < 100; i++) {
      const a = (await get('/api/active')).body.active;
      if (a && a.kind === 'repair' && a.state !== 'running') { expect(a.summary).toMatch(/fix is ready/); break; }
      await new Promise((r) => setTimeout(r, 30));
    }
    const d = (await get(`/api/apps/${appId}/cases/R-10`).expect(200)).body;
    expect(d.kind).toBe('browser');
    expect(d.repair).toMatchObject({ verified: true, newCode: FIXED, oldCode: OLD });
    expect(d.code).toBe(OLD);
    const rid = d.repair.id;
    await post(`/api/apps/${appId}/repairs/${rid}/apply`, {}, () => viewer).expect(403);
    await post(`/api/apps/${appId}/repairs/${rid}/apply`, {}, () => otherOwner).expect(404);
    await post(`/api/apps/${appId}/repairs/${rid}/apply`).expect(200);
    const after = (await get(`/api/apps/${appId}/cases/R-10`)).body;
    expect(after).toMatchObject({ code: FIXED, state: 'approved', repair: null });
    expect(after.note).toMatch(/approved by/);
    await post(`/api/apps/${appId}/repairs/${rid}/apply`).expect(409); // already decided
  });

  it('will not apply a suggestion after the test changed underneath it', async () => {
    await failingCase('R-11');
    const store = new RepairStore(db, tenantId);
    const id = await store.create(appId, { scenarioId: 'R-11', sourceHash: 'h-R-11', oldCode: 'something else', newCode: FIXED, failure: '', verified: true, model: 'm', attempts: 1, note: '' });
    await post(`/api/apps/${appId}/repairs/${id}/apply`).expect(409);
    expect((await get(`/api/apps/${appId}/cases/R-11`)).body.repair).toBeNull(); // stale suggestions are not offered
  });

  it('refuses code that fails the safety check, and can dismiss', async () => {
    await failingCase('R-12');
    const store = new RepairStore(db, tenantId);
    const bad = await store.create(appId, { scenarioId: 'R-12', sourceHash: 'h-R-12', oldCode: OLD, newCode: "const fs = require('fs');\nawait expect(page).toHaveURL('/');", failure: '', verified: true, model: 'm', attempts: 1, note: '' });
    await post(`/api/apps/${appId}/repairs/${bad}/apply`).expect(409);
    await del(`/api/apps/${appId}/repairs/${bad}`).expect(200);
    expect((await get(`/api/apps/${appId}/cases/R-12`)).body.repair).toBeNull();
  });
});
