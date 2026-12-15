import ExcelJS from 'exceljs';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDashboard, type StartRun } from '../src/api/dashboard.js';
import { AuthService } from '../src/auth/service.js';
import { MemoryMailer } from '../src/auth/mailer.js';
import { ScriptedLlm } from '../src/compiler/llm.js';
import { CompiledTestStore } from '../src/compiler/store.js';
import type { Db } from '../src/db/index.js';
import { MissingInbox } from '../src/inbox/resendInbox.js';
import { RunStore } from '../src/orchestrator/runStore.js';
import { TenantRegistry } from '../src/registry/service.js';
import type { Engine } from '../src/run/jobs.js';
import { buildReport, observations } from '../src/reports/analytics.js';
import { customRows } from '../src/reports/export.js';
import { ReportScheduler } from '../src/reports/scheduled.js';
import { ScenarioStore } from '../src/scenarios/store.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

const HOST = '127.0.0.1:4200';
const PW = 'correct horse battery';
let db: Db; let dash: ReturnType<typeof createDashboard>; let mailer: MemoryMailer;
let tenantId = ''; let fin = ''; let nex = ''; let owner = ''; let tester = ''; let other = ''; let otherTenant = '';
const DAY = 86_400_000;

beforeAll(async () => {
  db = await freshDb();
  const vault = testVault();
  const t = await twoTenants(db);
  tenantId = t.a.tenantId; otherTenant = t.b.tenantId;
  const reg = new TenantRegistry(db, vault, tenantId);
  fin = (await reg.createApplication({ name: 'Finance OS', baseUrl: 'https://fin.example.com', environment: 'production' })).id;
  nex = (await reg.createApplication({ name: 'Nexus', baseUrl: 'https://nx.example.com', environment: 'staging' })).id;
  const ss = new ScenarioStore(db, tenantId);
  const cs = new CompiledTestStore(db, tenantId);
  const mk = async (app: string, id: string, section: string, testType: any, approve: boolean) => {
    await ss.create(app, id, { title: id, section, steps: 'x', expected: 'y', testType }, 'seed');
    if (approve) { const c = (await ss.get(app, id))!; await cs.save(app, { scenarioId: id, sourceHash: c.sourceHash, code: 'x', model: 'm', attempts: 1 }); await cs.setStatus(app, [id], 'approved', 'seed'); }
  };
  await mk(fin, 'FIN-AUTH-001', 'Authentication', 'functional', true);
  await mk(fin, 'FIN-AUTH-002', 'Authentication', 'security', true);
  await mk(fin, 'FIN-TX-001', 'Transactions', 'api', true);
  await mk(fin, 'FIN-TX-002', 'Transactions', 'api', false);
  await mk(nex, 'NX-001', 'Feed', 'ui', true);
  const rs = new RunStore(db, tenantId);
  const run = async (app: string, daysAgo: number, results: [string, 'pass' | 'fail'][], meta: any = {}) => {
    const id = await rs.createRun(app, 'dashboard', meta); await rs.markStarted(id);
    for (const [c, st] of results) await rs.sinkFor(id).record({ scenarioId: c, title: c, status: st, message: st === 'fail' ? 'boom' : '', durationMs: 1000, evidence: [] });
    await rs.markFinished(id, 'completed');
    const at = new Date(Date.now() - daysAgo * DAY);
    await db.query(`UPDATE runs SET created_at = $2, started_at = $2, finished_at = $3 WHERE id = $1`, [id, at, new Date(at.getTime() + 60_000)]);
    await db.query(`UPDATE run_results SET created_at = $2 WHERE run_id = $1`, [id, at]);
    return id;
  };
  // Previous period: worse.
  await run(fin, 40, [['FIN-AUTH-001', 'fail'], ['FIN-TX-001', 'fail']]);
  // This period: FIN-TX-001 flips pass/fail/pass/fail (flaky).
  await run(fin, 9, [['FIN-AUTH-001', 'pass'], ['FIN-TX-001', 'pass']], { name: 'Release 2.4 regression', suite: 'all', triggeredBy: 'rep-owner@a.test' });
  const failRun = await run(fin, 7, [['FIN-AUTH-001', 'pass'], ['FIN-TX-001', 'fail']], { name: 'Release 2.4 regression', suite: 'all', triggeredBy: 'rep-owner@a.test' });
  await run(fin, 5, [['FIN-AUTH-001', 'pass'], ['FIN-TX-001', 'pass']], { name: 'Nightly', suite: 'tag:smoke', triggeredBy: 'schedule: nightly' });
  await run(fin, 3, [['FIN-AUTH-001', 'pass'], ['FIN-TX-001', 'fail']], { name: 'Nightly', suite: 'tag:smoke', triggeredBy: 'schedule: nightly' });
  await run(nex, 2, [['NX-001', 'pass']], { name: 'Nexus smoke', suite: 'tag:smoke', triggeredBy: 'rep-tester@a.test' });
  const rr = (await db.query(`SELECT id FROM run_results WHERE run_id = $1 AND scenario_external_id = 'FIN-TX-001'`, [failRun])).rows[0]!.id;
  await db.query(`INSERT INTO defects (tenant_id, application_id, run_id, result_id, scenario_external_id, number, title, severity, status) VALUES ($1,$2,$3,$4,'FIN-TX-001',1,'TX broken','S2','open'), ($1,$2,$3,$4,'FIN-TX-001',2,'TX old','S3','fixed')`, [tenantId, fin, failRun, rr]);
  mailer = new MemoryMailer();
  const auth = new AuthService(db, new MemoryMailer(), { publicUrl: `http://${HOST}`, allowRegistration: false });
  const engine: Engine = {
    model: 'claude-haiku-4-5', aiConfigured: true, canUseBrowser: false, makeLlm: () => new ScriptedLlm([JSON.stringify({ observations: ['Pass rate improved.'], actions: [{ priority: 'high', text: 'Stabilise FIN-TX-001.' }] })]),
    makeTrial: (async () => { throw new Error('no'); }) as unknown as Engine['makeTrial'], explore: async () => null, record: async () => '',
    inbox: () => new MissingInbox(), workDir: '/tmp/g', debugDir: '/tmp/g', browserOpts: () => ({ noSandbox: true }),
  };
  const startRun: StartRun = async () => { throw new Error('no'); };
  dash = createDashboard({ db, vault, auth, allowedHosts: [HOST], startRun, engine, rateLimitScale: 1000, reportMailer: mailer, mailKind: 'memory', publicUrl: 'https://qa.example.com' });
  const signIn = async (tid: string, email: string, role: 'owner' | 'tester' = 'owner') => {
    await t.admin.addUser(tid, email, role); await auth.setPasswordByEmail(email, PW);
    const r = await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email, password: PW }).expect(200);
    return String(r.headers['set-cookie']![0]).split(';')[0]!;
  };
  owner = await signIn(tenantId, 'rep-owner@a.test');
  tester = await signIn(tenantId, 'rep-tester@a.test', 'tester');
  other = await signIn(otherTenant, 'rep-other@b.test');
});
afterAll(async () => { await db.close(); });
const get = (u: string, c = owner) => request(dash).get(u).set('Host', HOST).set('Cookie', c);
const send = (m: 'post' | 'put' | 'delete', u: string, b: unknown = {}, c = owner) => request(dash)[m](u).set('Host', HOST).set('Cookie', c).set('X-QA-Dashboard', '1').send(b as object);
const xlsx = (r: request.Test) => r.buffer(true).parse((res, cb) => { const b: Buffer[] = []; res.on('data', (c: Buffer) => b.push(c)); res.on('end', () => cb(null, Buffer.concat(b))); });

describe('report numbers', () => {
  it('counts runs, compares with the previous period and finds weak spots', async () => {
    const r = await buildReport(db, tenantId, { from: new Date(Date.now() - 30 * DAY), to: new Date() });
    expect(r.kpi).toMatchObject({ runs: 5, passed: 3, failed: 2, blocked: 0, avgSeconds: 60 });
    expect(r.kpi.passRate).toBe(77.8); // 7 of 9 results
    expect(r.kpi.prev).toMatchObject({ runs: 1, passRate: 0 });
    expect(r.kpi.change.passRatePp).toBe(77.8);
    expect(r.coverage).toMatchObject({ total: 5, covered: 4, notCovered: 1, pct: 80 });
    expect(r.coverage.byApplication.find((a) => a.name === 'Finance OS')).toMatchObject({ total: 4, covered: 3 });
    expect(r.types).toEqual({ functional: 1, security: 1, api: 2, ui: 1 });
    expect(r.flaky.map((x) => x.caseId)).toEqual(['FIN-TX-001']);
    expect(r.failureProne[0]).toMatchObject({ module: 'Transactions', failed: 2 });
    expect(r.defects).toMatchObject({ total: 2, open: 1, resolved: 1 });
    expect(r.byEnvironment.map((e) => e.name).sort()).toEqual(['production', 'staging']);
    expect(r.byRelease.find((x) => x.name === 'Release 2.4 regression')!.runs).toBe(2);
    expect(r.days).toHaveLength(30);
    expect(observations(r).some((o) => o.text.includes('flaky'))).toBe(true);
    expect(customRows(r, { name: 'x', groupBy: 'module', metrics: ['cases', 'coverage', 'failed'] }).rows.find((x) => x.name === 'Transactions')).toEqual({ name: 'Transactions', cases: 2, coverage: 50, failed: 2 });
    expect(customRows(r, { name: 'x', groupBy: 'week', metrics: ['runs'] }).rows.reduce((n, x) => n + Number(x.runs), 0)).toBe(5);
  });

  it('filters by application, environment, suite, person and release', async () => {
    const q = async (s: string) => (await get('/api/reports?days=30' + s).expect(200)).body.report.kpi.runs;
    expect(await q(`&app=${fin}`)).toBe(4);
    expect(await q('&env=staging')).toBe(1);
    expect(await q('&suite=tag:smoke')).toBe(3);
    expect(await q('&person=rep-owner@a.test')).toBe(2);
    expect(await q('&release=2.4')).toBe(2);
    const d = (await get('/api/reports?days=30').expect(200)).body;
    expect(d.people).toEqual(['rep-owner@a.test', 'rep-tester@a.test']);
    expect(d.observations.length).toBeGreaterThan(0);
    expect((await get('/api/reports?days=30', other).expect(200)).body.report.kpi.runs).toBe(0);
    await get(`/api/reports?app=${fin}`, other).expect(404);
    await get('/api/reports?from=2026-01-01&to=2025-01-01').expect(409);
  });

  it('exports Excel reports', async () => {
    const r = await xlsx(get('/api/reports/export.xlsx?type=full&days=30').expect(200));
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(r.body);
    expect(wb.worksheets.map((w) => w.name)).toEqual(expect.arrayContaining(['Summary', 'Daily trend', 'Coverage by application', 'Flaky tests', 'Runs']));
    const def = encodeURIComponent(JSON.stringify({ name: 'By module', groupBy: 'module', metrics: ['cases', 'failRate'] }));
    const c = await xlsx(get(`/api/reports/export.xlsx?type=custom&days=30&def=${def}`).expect(200));
    const wb2 = new ExcelJS.Workbook(); await wb2.xlsx.load(c.body);
    expect(wb2.worksheets[0]!.getRow(1).getCell(1).value).toBe('Module');
  });

  it('gives AI recommendations from the totals only', async () => {
    const a = (await send('post', '/api/reports/ai', { days: 30 }).expect(200)).body;
    expect(a.actions[0]).toEqual({ priority: 'high', text: 'Stabilise FIN-TX-001.' });
  });
});

describe('saved and scheduled reports', () => {
  it('saves, refuses outside recipients, sends now and on schedule', async () => {
    const body = { name: 'Weekly quality', reportType: 'execution', filters: { app: fin, days: 7 }, schedule: { enabled: true, timeOfDay: '09:00', weekdays: [1], timezone: 'Asia/Kolkata', recipients: ['outsider@evil.test'] } };
    await send('post', '/api/saved-reports', body, tester).expect(403);
    expect((await send('post', '/api/saved-reports', body).expect(409)).body.error).toContain('outsider@evil.test');
    const s = (await send('post', '/api/saved-reports', { ...body, schedule: { ...body.schedule, recipients: ['rep-tester@a.test'] } }).expect(201)).body.report;
    expect(new Date(s.nextSendAt).getTime()).toBeGreaterThan(Date.now());
    const now = (await send('post', `/api/saved-reports/${s.id}/send`).expect(200)).body;
    expect(now.sent).toEqual(['rep-tester@a.test']);
    const m = mailer.sent.at(-1)!;
    expect(m.subject).toBe('Deemona QA report: Weekly quality');
    expect(m.attachments![0]!.filename).toMatch(/^Weekly-quality-\d{4}-\d{2}-\d{2}\.xlsx$/);
    await send('post', `/api/saved-reports/${s.id}/send`, {}, other).expect(404);
    // Due now: the scheduler sends it and moves the next time on.
    await db.query(`UPDATE saved_reports SET next_send_at = now() - interval '1 minute' WHERE id = $1`, [s.id]);
    const before = mailer.sent.length;
    expect(await new ReportScheduler(db, mailer, 'https://qa.example.com').tick()).toBe(1);
    expect(mailer.sent.length).toBe(before + 1);
    const row = (await db.query(`SELECT next_send_at, last_sent_at FROM saved_reports WHERE id = $1`, [s.id])).rows[0]!;
    expect(new Date(row.next_send_at).getTime()).toBeGreaterThan(Date.now());
    expect(row.last_sent_at).not.toBeNull();
    const list = (await get('/api/saved-reports').expect(200)).body;
    expect(list.reports).toHaveLength(1);
    expect(list.recipients).toContain('rep-tester@a.test');
    expect((await get('/api/saved-reports', other).expect(200)).body.reports).toHaveLength(0);
    await send('delete', `/api/saved-reports/${s.id}`, {}, other).expect(404);
    await send('delete', `/api/saved-reports/${s.id}`).expect(200);
  });
});
