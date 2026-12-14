import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDashboard, suiteLabel, type StartRun } from '../src/api/dashboard.js';
import { AuthService } from '../src/auth/service.js';
import { MemoryMailer } from '../src/auth/mailer.js';
import { CompiledTestStore } from '../src/compiler/store.js';
import type { Db } from '../src/db/index.js';
import { RunStore } from '../src/orchestrator/runStore.js';
import { TenantRegistry } from '../src/registry/service.js';
import { ScenarioStore } from '../src/scenarios/store.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

const HOST = '127.0.0.1:4200';
const PW = 'correct horse battery';
let db: Db;
let dash: ReturnType<typeof createDashboard>;
let tenantId = '';
let stagingId = '';
let prodId = '';
let owner = '';
let tester = '';
let otherOwner = '';
/** Which cases each started run asked for, and what they "fail". */
const started: { appId: string; ids?: string[]; meta: any }[] = [];
const failing = new Set(['FIN-AUTH-002']);

beforeAll(async () => {
  db = await freshDb();
  const vault = testVault();
  const { a, b, admin } = await twoTenants(db);
  tenantId = a.tenantId;
  const reg = new TenantRegistry(db, vault, tenantId);
  stagingId = (await reg.createApplication({ name: 'Finance OS', baseUrl: 'https://finance.example.com', environment: 'staging' })).id;
  prodId = (await reg.createApplication({ name: 'Finance Live', baseUrl: 'https://live.example.com', environment: 'production' })).id;
  const store = new ScenarioStore(db, tenantId);
  const compiled = new CompiledTestStore(db, tenantId);
  for (const [appIdV, prefix] of [[stagingId, 'FIN'], [prodId, 'LIVE']] as const) {
    const cases = [
      { id: `${prefix}-AUTH-001`, testType: 'functional' as const, tags: ['smoke'], section: 'Authentication' },
      { id: `${prefix}-AUTH-002`, testType: 'functional' as const, tags: [], section: 'Authentication' },
      { id: `${prefix}-UI-001`, testType: 'ui' as const, tags: ['smoke'], section: 'Dashboard' },
      { id: `${prefix}-API-001`, testType: 'api' as const, tags: [], section: 'Reports' },
    ];
    for (const c of cases) {
      await store.create(appIdV, c.id, { title: c.id, section: c.section, steps: 'Do it', expected: 'It works', testType: c.testType, tags: c.tags }, 'seed');
    }
    const list = await store.list(appIdV);
    for (const c of list.filter((x) => x.id !== `${prefix}-API-001`)) {
      await compiled.save(appIdV, { scenarioId: c.id, sourceHash: c.sourceHash, code: 'await page.goto("/")', model: 'm', attempts: 1 });
    }
    await compiled.setStatus(appIdV, list.filter((x) => x.id !== `${prefix}-API-001`).map((x) => x.id), 'approved', 'test');
  }
  const startRun: StartRun = async (req) => {
    started.push({ appId: req.applicationId, ids: req.ids, meta: req.meta });
    const rs = new RunStore(db, req.tenantId);
    const runId = await rs.createRun(req.applicationId, req.trigger ?? 'dashboard', req.meta);
    await rs.markStarted(runId);
    const ids = req.ids ?? (await new ScenarioStore(db, req.tenantId).list(req.applicationId)).map((s) => s.id);
    const counts = { pass: 0, fail: 0, blocked: 0, not_run: 0, needs_review: 0 };
    for (const id of ids) {
      const status = failing.has(id) ? 'fail' as const : 'pass' as const;
      counts[status]++;
      const r = { scenarioId: id, title: id, status, message: '', durationMs: 5, evidence: [] };
      await rs.sinkFor(runId).record(r);
      req.onResult(r);
    }
    await rs.markFinished(runId, 'completed');
    return { runId, summary: { counts } as any, seedLog: [], ignoredDependencies: [], parallel: { workers: 1, alone: [] } };
  };
  const auth = new AuthService(db, new MemoryMailer(), { publicUrl: `http://${HOST}`, allowRegistration: false });
  dash = createDashboard({ db, vault, auth, startRun, allowedHosts: [HOST] });
  const n = Math.random().toString(36).slice(2, 8);
  const signIn = async (tenant: string, email: string, role: 'owner' | 'tester') => {
    await admin.addUser(tenant, email, role);
    await auth.setPasswordByEmail(email, PW);
    const res = await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email, password: PW }).expect(200);
    return String(res.headers['set-cookie']![0]).split(';')[0]!;
  };
  owner = await signIn(tenantId, `runs-owner-${n}@a.test`, 'owner');
  tester = await signIn(tenantId, `runs-tester-${n}@a.test`, 'tester');
  otherOwner = await signIn(b.tenantId, `runs-owner-${n}@b.test`, 'owner');
});
afterAll(async () => { await db.close(); });

const get = (url: string, as = owner) => request(dash).get(url).set('Host', HOST).set('Cookie', as);
const post = (url: string, body: unknown = {}, as = owner) => request(dash).post(url).set('Host', HOST).set('Cookie', as).set('X-QA-Dashboard', '1').send(body as object);
/** Runs finish on their own; wait until the line is empty. */
const settle = async () => {
  for (let i = 0; i < 100; i++) {
    const a = (await get('/api/active')).body.active;
    if (!a || (a.state !== 'running' && !(a.queued ?? []).length)) return;
    await new Promise((r) => setTimeout(r, 30));
  }
};

describe('suites', () => {
  it('names suites and lists what an application offers', async () => {
    expect(suiteLabel('all')).toBe('Full Regression');
    expect(suiteLabel('type:api')).toBe('API');
    expect(suiteLabel('tag:smoke')).toBe('Smoke');
    expect(suiteLabel('module:Invoices')).toBe('Invoices');
    const s = (await get(`/api/apps/${stagingId}/suites`).expect(200)).body;
    expect(s.all).toBe(3); // the API case has no approved test
    expect(s.types).toContainEqual({ value: 'functional', count: 2 });
    expect(s.tags).toContainEqual({ value: 'smoke', count: 2 });
  });

  it('runs only the approved cases of a suite and records what the run was', async () => {
    const p = (await post(`/api/apps/${stagingId}/runs/preview`, { suite: 'tag:smoke' }).expect(200)).body;
    expect(p.count).toBe(2);
    expect(p.production).toBe(false);
    await post(`/api/apps/${stagingId}/runs`, { suite: 'type:api' }).expect(400);
    const r = await post(`/api/apps/${stagingId}/runs`, { suite: 'tag:smoke', name: 'Nightly smoke' }).expect(202);
    expect(r.body.total).toBe(2);
    await settle();
    expect(started.at(-1)!.ids!.sort()).toEqual(['FIN-AUTH-001', 'FIN-UI-001']);
    const row = (await db.query(`SELECT name, suite, environment, triggered_by, plan FROM runs WHERE application_id = $1 ORDER BY created_at DESC LIMIT 1`, [stagingId])).rows[0]!;
    expect(row).toMatchObject({ name: 'Nightly smoke', suite: 'tag:smoke', environment: 'staging' });
    expect(row.triggered_by).toMatch(/^runs-owner-/);
    expect(row.plan.ids.sort()).toEqual(['FIN-AUTH-001', 'FIN-UI-001']);
  });
});

describe('production safeguard', () => {
  it('needs a senior role and the application name typed back', async () => {
    await post(`/api/apps/${prodId}/runs`, { suite: 'all', confirmProduction: 'Finance Live' }, tester).expect(403);
    const r = await post(`/api/apps/${prodId}/runs`, { suite: 'all' }).expect(428);
    expect(r.body.confirmProduction).toEqual(['Finance Live']);
    await post(`/api/apps/${prodId}/runs`, { suite: 'all', confirmProduction: 'Finance' }).expect(428);
    await post(`/api/apps/${prodId}/runs`, { suite: 'all', confirmProduction: 'finance live' }).expect(202);
    await settle();
    // Staging needs neither.
    await post(`/api/apps/${stagingId}/runs`, { suite: 'all' }, tester).expect(202);
    await settle();
  });
});

describe('the Test Runs list', () => {
  it('counts, filters, pages and shows coming schedules', async () => {
    await post(`/api/apps/${stagingId}/schedules`, { name: 'Every morning', kind: 'daily', timeOfDay: '06:00', timezone: 'Asia/Kolkata' }).expect(201);
    const d = (await get('/api/test-runs?days=30').expect(200)).body;
    expect(d.kpi.total).toBe(3);
    expect(d.kpi.failed).toBe(1); // FIN-AUTH-002 fails in the full staging run; smoke and production pass
    expect(d.kpi.passed).toBe(2);
    expect(d.kpi.scheduled).toBe(1);
    expect(d.counts.scheduled).toBe(1);
    expect(d.rows[0]).toMatchObject({ code: 'RUN-0003', environment: 'staging', suiteLabel: 'Full Regression', status: 'completed', result: 'failed' });
    expect(d.lastRun.code).toBe('RUN-0003');
    expect(d.trend).toHaveLength(7);
    expect(d.trend.at(-1).rate).toBeGreaterThan(0);
    const mine = (await get('/api/test-runs?tab=mine', tester)).body;
    expect(mine.total).toBe(1);
    expect((await get('/api/test-runs?env=production')).body.total).toBe(1);
    expect((await get('/api/test-runs?q=smoke')).body.total).toBe(1);
    expect((await get('/api/test-runs?tab=failed')).body.rows.every((r: any) => r.failed > 0)).toBe(true);
    expect((await get('/api/test-runs?tab=scheduled')).body.rows[0]).toMatchObject({ status: 'scheduled', name: 'Every morning' });
    const p = (await get('/api/test-runs?size=5&page=1')).body;
    expect(p.rows.length).toBe(3);
    expect((await get(`/api/test-runs?app=${prodId}`)).body.kpi.total).toBe(1);
    // Another workspace sees none of it.
    expect((await get('/api/test-runs', otherOwner)).body.kpi.total).toBe(0);
    await get(`/api/test-runs?app=${prodId}`, otherOwner).expect(404);
  });
});

describe('re-running', () => {
  it('re-runs only failed cases as a new run and keeps the original', async () => {
    const before = (await get('/api/test-runs')).body.rows.find((r: any) => r.result === 'failed');
    const origResults = (await db.query(`SELECT scenario_external_id, status FROM run_results WHERE run_id = $1 ORDER BY 1`, [before.id])).rows;
    const passedRun = (await get('/api/test-runs')).body.rows.find((r: any) => r.result === 'passed');
    const r = (await post('/api/test-runs/rerun', { runIds: [before.id, passedRun.id] }).expect(428)).body;
    expect(r.confirmProduction).toEqual(['Finance Live']); // the passed run is the production one
    const ok = (await post('/api/test-runs/rerun', { runIds: [before.id, passedRun.id], confirmProduction: { [prodId]: 'Finance Live' } }).expect(200)).body;
    expect(ok.started).toEqual([{ application: 'Finance OS', cases: 1, from: [before.code] }]);
    expect(ok.skipped[0].application).toBe('Finance Live');
    await settle();
    expect(started.at(-1)!.ids).toEqual(['FIN-AUTH-002']);
    const after = (await get('/api/test-runs')).body;
    const re = after.rows[0];
    expect(re).toMatchObject({ suite: 'rerun', by: 'rerun', total: 1 });
    expect(re.rerunOf).toEqual({ id: before.id, code: before.code });
    expect((await db.query(`SELECT scenario_external_id, status FROM run_results WHERE run_id = $1 ORDER BY 1`, [before.id])).rows).toEqual(origResults);
    expect((await get('/api/test-runs?by=rerun')).body.total).toBe(1);
    await post('/api/test-runs/rerun', { runIds: [before.id] }, otherOwner).expect(404);
  });

  it('repeats a run with the same cases', async () => {
    const smoke = (await get('/api/test-runs?q=smoke')).body.rows[0];
    await post(`/api/test-runs/${smoke.id}/repeat`).expect(202);
    await settle();
    expect(started.at(-1)!.ids!.sort()).toEqual(['FIN-AUTH-001', 'FIN-UI-001']);
    expect(started.at(-1)!.meta.name).toBe('Nightly smoke');
  });
});

describe('run configuration files', () => {
  it('exports a run and starts a new one from the file', async () => {
    const smoke = (await get('/api/test-runs?q=smoke')).body.rows[0];
    const cfg = JSON.parse((await get(`/api/test-runs/${smoke.id}/config`).expect(200)).text);
    expect(cfg).toMatchObject({ format: 'deemona-qa/run-config@1', application: { name: 'Finance OS' }, suite: 'tag:smoke', name: 'Nightly smoke' });
    const dry = (await post('/api/test-runs/import', { config: cfg, dryRun: true }).expect(200)).body;
    expect(dry).toMatchObject({ application: { id: stagingId }, cases: 2, suiteLabel: 'Smoke' });
    await post('/api/test-runs/import', { config: { ...cfg, format: 'other' } }).expect(400);
    await post('/api/test-runs/import', { config: { ...cfg, application: { name: 'Nope' } } }).expect(404);
    // Pointing it at production still needs the confirmation.
    await post('/api/test-runs/import', { config: cfg, appId: prodId }).expect(428);
    await post('/api/test-runs/import', { config: cfg }).expect(202);
    await settle();
    await get(`/api/test-runs/${smoke.id}/config`, otherOwner).expect(404);
  });
});
