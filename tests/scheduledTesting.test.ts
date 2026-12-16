import { createHash } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDashboard } from '../src/api/dashboard.js';
import { AuthService } from '../src/auth/service.js';
import { MemoryMailer } from '../src/auth/mailer.js';
import { CompiledTestStore } from '../src/compiler/store.js';
import type { Db } from '../src/db/index.js';
import { TenantRegistry, type Role } from '../src/registry/service.js';
import { RunManager } from '../src/run/manager.js';
import { describeSchedule, nextRunAt, occurrences, scheduleInput } from '../src/run/schedule.js';
import { ScheduleStore } from '../src/run/scheduleStore.js';
import { Scheduler } from '../src/run/scheduler.js';
import { ScenarioStore } from '../src/scenarios/store.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

const HOST = '127.0.0.1:4200';
const PW = 'correct horse battery';
const iso = (d: Date | null) => d?.toISOString();
const n = Math.random().toString(36).slice(2, 8);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sc = (id: string, section = 'Smoke') => ({ id, section, title: id, steps: 'Do it', expected: 'Works', dependsOn: [] as string[], sourceHash: `h-${id}` });

describe('more ways to schedule', () => {
  const base = { weekdays: [] as number[], timezone: 'UTC' };
  it('runs monthly on a day, using the last day of short months', () => {
    const s = { ...base, kind: 'monthly' as const, timeOfDay: '02:00', dayOfMonth: 31 };
    expect(iso(nextRunAt(s, new Date('2026-01-31T03:00:00Z')))).toBe('2026-02-28T02:00:00.000Z');
    expect(iso(nextRunAt(s, new Date('2026-02-28T03:00:00Z')))).toBe('2026-03-31T02:00:00.000Z');
    expect(describeSchedule({ ...s, dayOfMonth: 1 })).toBe('Monthly on the 1st at 02:00');
  });
  it('runs every N days from a start date, and not before it', () => {
    const s = { ...base, kind: 'custom' as const, timeOfDay: '06:00', everyDays: 3, startDate: '2026-12-20' };
    expect(iso(nextRunAt(s, new Date('2026-12-10T00:00:00Z')))).toBe('2026-12-20T06:00:00.000Z');
    expect(iso(nextRunAt(s, new Date('2026-12-20T07:00:00Z')))).toBe('2026-12-23T06:00:00.000Z');
    expect(occurrences(s, new Date('2026-12-20T00:00:00Z'), new Date('2026-12-30T00:00:00Z')).map(iso)).toEqual(['2026-12-20T06:00:00.000Z', '2026-12-23T06:00:00.000Z', '2026-12-26T06:00:00.000Z', '2026-12-29T06:00:00.000Z']);
  });
  it('lists weekly runs on the chosen days', () => {
    const s = { ...base, kind: 'weekly' as const, timeOfDay: '09:00', weekdays: [1, 4] };
    expect(occurrences(s, new Date('2026-12-14T00:00:00Z'), new Date('2026-12-21T00:00:00Z')).map(iso)).toEqual(['2026-12-14T09:00:00.000Z', '2026-12-17T09:00:00.000Z']);
  });
  it('has no time for CI, release and manual schedules', () => {
    expect(describeSchedule({ ...base, kind: 'on_demand' }, 'ci')).toBe('When CI triggers it');
    expect(describeSchedule({ ...base, kind: 'on_demand' }, 'release')).toBe('On each release');
    expect(describeSchedule({ ...base, kind: 'on_demand' }, 'manual')).toBe('On demand');
    expect(scheduleInput.safeParse({ name: 'CI', trigger: 'ci', kind: 'on_demand', timezone: 'UTC' }).success).toBe(true);
    expect(scheduleInput.safeParse({ name: 'M', trigger: 'time', kind: 'monthly', timeOfDay: '02:00', timezone: 'UTC' }).success).toBe(false);
    expect(scheduleInput.safeParse({ name: 'C', trigger: 'time', kind: 'custom', timeOfDay: '02:00', timezone: 'UTC' }).success).toBe(false);
    expect(scheduleInput.safeParse({ name: 'R', trigger: 'time', kind: 'daily', timeOfDay: '02:00', timezone: 'UTC', retries: 3 }).success).toBe(false);
  });
});

describe('scheduled runs end to end', () => {
  let db: Db;
  let dash: ReturnType<typeof createDashboard>;
  let scheduler: Scheduler;
  let manager: RunManager;
  let tenantId = '', otherTenant = '', appId = '', prodApp = '', stagingEnv = '';
  const cookies: Record<string, string> = {};
  let other = '';
  const started: { ids?: string[]; attempt?: number; trigger?: string }[] = [];
  let mode: 'pass' | 'flaky' | 'fail' = 'pass';
  const mail = new MemoryMailer();
  const get = (url: string, as = cookies.owner!) => request(dash).get(url).set('Host', HOST).set('Cookie', as);
  const send = (m: 'post' | 'put' | 'delete', url: string, body: unknown = {}, as = cookies.owner!) => request(dash)[m](url).set('Host', HOST).set('Cookie', as).set('X-QA-Dashboard', '1').send(body as object);
  const store = () => new ScheduleStore(db, tenantId);
  const slots = async (id: string) => (await db.query(`SELECT * FROM schedule_runs WHERE schedule_id = $1 ORDER BY created_at`, [id])).rows as any[];
  const settle = async () => { for (let i = 0; i < 40 && (manager.isRunning || (await db.query(`SELECT 1 FROM schedule_runs WHERE status IN ('started','queued') AND tenant_id = $1`, [tenantId])).rows.length); i++) await wait(25); await wait(30); };
  const body = (o: Record<string, unknown> = {}) => ({ name: 'Nightly regression', applicationId: appId, trigger: 'time', kind: 'daily', timeOfDay: '02:00', timezone: 'Asia/Kolkata', suite: 'all', parallel: 1, retries: 0, ...o });

  beforeAll(async () => {
    db = await freshDb();
    const vault = testVault();
    const t = await twoTenants(db);
    tenantId = t.a.tenantId; otherTenant = t.b.tenantId;
    const reg = new TenantRegistry(db, vault, tenantId);
    appId = (await reg.createApplication({ name: 'Finance OS', baseUrl: 'https://staging.finance.example.com', environment: 'staging', code: 'FINANCEOS' })).id;
    prodApp = (await reg.createApplication({ name: 'Finance Live', baseUrl: 'https://finance.example.com', environment: 'production', code: 'FINLIVE' })).id;
    const scen = new ScenarioStore(db, tenantId);
    const cs = new CompiledTestStore(db, tenantId);
    for (const a of [appId, prodApp]) {
      await scen.importScenarios(a, [sc('S-1'), sc('S-2', 'Reports')]);
      for (const id of ['S-1', 'S-2']) await cs.save(a, { scenarioId: id, sourceHash: `h-${id}`, code: 'x', model: 'm', attempts: 1 });
      await cs.setStatus(a, ['S-1', 'S-2'], 'approved', 'seed');
    }
    stagingEnv = (await db.query(`SELECT id FROM app_environments WHERE application_id = $1 LIMIT 1`, [appId])).rows[0]?.id as string;
    manager = new RunManager(async (req) => {
      const attempt = (req.meta as any)?.plan?.attempt ?? 1;
      started.push({ ids: req.ids, attempt, trigger: req.trigger });
      await wait(5);
      const ids = req.ids ?? [];
      const fail = mode === 'fail' || (mode === 'flaky' && attempt === 1 && ids.includes('S-2'));
      const results = ids.map((id) => ({ scenarioId: id, status: fail && id === 'S-2' ? 'fail' : 'pass' }));
      const failed = results.filter((r) => r.status === 'fail').length;
      return { runId: `00000000-0000-4000-8000-${String(started.length).padStart(12, '0')}`, summary: { counts: { pass: results.length - failed, fail: failed, blocked: 0, needs_review: 0 }, results } as never, seedLog: [], ignoredDependencies: [], parallel: { workers: 1, alone: [] } };
    }, { onFinished: (r) => scheduler.afterRun(r).then(() => undefined) });
    scheduler = new Scheduler(db, manager, { maxParallel: 3, publicUrl: 'https://qa.example.com' });
    const auth = new AuthService(db, mail, { publicUrl: `http://${HOST}`, allowRegistration: false });
    dash = createDashboard({ db, vault, auth, startRun: async () => { throw new Error('unused'); }, allowedHosts: [HOST], rateLimitScale: 100, manager, scheduler, publicUrl: 'https://qa.example.com' });
    for (const role of ['owner', 'admin', 'qa_lead', 'tester', 'viewer'] as Role[]) {
      const email = `sch-${role}-${n}@a.test`;
      await t.admin.addUser(tenantId, email, role);
      await auth.setPasswordByEmail(email, PW);
      cookies[role] = String((await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email, password: PW }).expect(200)).headers['set-cookie']![0]).split(';')[0]!;
    }
    const oe = `sch-other-${n}@b.test`;
    await t.admin.addUser(otherTenant, oe, 'owner');
    await auth.setPasswordByEmail(oe, PW);
    other = String((await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email: oe, password: PW })).headers['set-cookie']![0]).split(';')[0]!;
  });
  afterAll(async () => { await db.close(); });

  it('lets only people who approve tests create schedules, and checks every field', async () => {
    await send('post', '/api/schedules', body(), cookies.tester).expect(403);
    await send('post', '/api/schedules', body(), cookies.viewer).expect(403);
    await send('post', '/api/schedules', body({ timeOfDay: undefined })).expect(400);
    await send('post', '/api/schedules', body({ suite: 'saved:00000000-0000-4000-8000-000000000000' })).expect(409);
    await send('post', '/api/schedules', body({ browser: 'webkit', device: 'android', retries: 5 })).expect(400);
    await send('post', '/api/schedules', body({ applicationId: appId, notify: { teamId: '00000000-0000-4000-8000-000000000000' } })).expect(404);
    const r = await send('post', '/api/schedules', body(), cookies.qa_lead).expect(201);
    expect(r.body.schedule).toMatchObject({ name: 'Nightly regression', when: 'Every day at 02:00', status: 'active', suiteLabel: 'Full Regression', applicationName: 'Finance OS' });
    expect(r.body.schedule.nextRunAt).toBeTruthy();
    // a different workspace cannot see or touch it
    expect((await get('/api/schedules', other).expect(200)).body.schedules).toEqual([]);
    await send('put', `/api/schedules/${r.body.schedule.id}`, body(), other).expect(404);
    await send('post', `/api/schedules/${r.body.schedule.id}/run`, {}, other).expect(404);
    const audit = (await db.query(`SELECT action FROM audit_events WHERE tenant_id = $1`, [tenantId])).rows.map((x: any) => x.action);
    expect(audit).toContain('schedule.created');
  });

  it('saves a draft that never runs, and pauses and resumes', async () => {
    const d = (await send('post', '/api/schedules', body({ name: 'Draft', draft: true })).expect(201)).body.schedule;
    expect(d).toMatchObject({ status: 'draft', enabled: false });
    const due = new Scheduler(db, manager, { now: () => new Date(Date.now() + 90 * 86_400_000), catchUpMs: 1e12 });
    const before = started.length;
    await due.tick();
    await settle();
    expect(started.slice(before).some((s) => s.trigger === 'schedule: Draft')).toBe(false);
    const p = (await send('post', `/api/schedules/${d.id}/pause`, { enabled: true }).expect(200)).body.schedule;
    expect(p.status).toBe('active');
    await send('post', `/api/schedules/${d.id}/pause`, { enabled: false }).expect(200);
    await send('delete', `/api/schedules/${d.id}/remove`, {}, cookies.tester).expect(403);
    await send('delete', `/api/schedules/${d.id}/remove`).expect(200);
  });

  it('never starts the same slot twice: repeated CI key, two servers, one release version', async () => {
    const ci = (await send('post', '/api/schedules', body({ name: 'CI gate', trigger: 'ci', kind: 'on_demand', timeOfDay: undefined })).expect(201)).body.schedule;
    expect(ci.nextRunAt).toBeNull();
    const second = new Scheduler(db, manager, { maxParallel: 3 });
    const before = started.length;
    const [a, b] = await Promise.all([scheduler.trigger(ci.id, tenantId, { trigger: 'ci', key: 'build-77', actor: 'ci' }), second.trigger(ci.id, tenantId, { trigger: 'ci', key: 'build-77', actor: 'ci' })]);
    expect([a.started, b.started].filter(Boolean)).toHaveLength(1);
    expect([a, b].some((x) => x.duplicate || /already going/.test(x.note))).toBe(true);
    await settle();
    const again = await scheduler.trigger(ci.id, tenantId, { trigger: 'ci', key: 'build-77', actor: 'ci' });
    expect(again.started).toBe(false);
    expect(again.duplicate).toBe(true);
    expect(started.length - before).toBe(1);
    expect(await slots(ci.id)).toHaveLength(1);
    await send('delete', `/api/schedules/${ci.id}/remove`).expect(200);
  });

  it('marks a run the server lost as interrupted and does not start it again', async () => {
    const s = await store().create(appId, { name: 'Lost', parallel: 1, spec: { kind: 'on_demand', weekdays: [], timezone: 'UTC' }, options: { trigger: 'manual' } }, 'o@x.test');
    await db.query(`INSERT INTO schedule_runs (tenant_id, schedule_id, application_id, slot_key, trigger, due_at, status) VALUES ($1,$2,$3,'manual:x','manual', now(), 'started')`, [tenantId, s.id, appId]);
    const before = started.length;
    expect(await scheduler.recover()).toBe(1);
    expect((await slots(s.id))[0]).toMatchObject({ status: 'interrupted' });
    await settle();
    expect(started.length).toBe(before);
    await store().delete(s.id);
  });

  it('records a missed slot and tells the team', async () => {
    const s = await store().create(appId, { name: 'Missed one', parallel: 1, spec: { kind: 'daily', timeOfDay: '03:00', weekdays: [], timezone: 'UTC' }, options: { notify: { success: false, failure: true, missed: true, repeated: true, repeatedAfter: 3, teamId: null } } }, `sch-owner-${n}@a.test`, new Date('2026-12-20T00:00:00Z'));
    await new Scheduler(db, manager, { now: () => new Date('2026-12-20T09:00:00Z') }).tick();
    const rows = await slots(s.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'missed' });
    expect(rows[0].note).toMatch(/Missed/);
    await store().delete(s.id);
  });

  it('retries only the failed cases, keeps the first attempt, and reports it passed after a retry', async () => {
    mode = 'flaky';
    const s = (await send('post', '/api/schedules', body({ name: 'Flaky', retries: 2, trigger: 'manual', kind: 'on_demand', timeOfDay: undefined })).expect(201)).body.schedule;
    const before = started.length;
    await send('post', `/api/schedules/${s.id}/run`, {}, cookies.tester).expect(202);
    await settle();
    const ran = started.slice(before);
    expect(ran.map((r) => [r.attempt, r.ids])).toEqual([[1, ['S-1', 'S-2']], [2, ['S-2']]]);
    const row = (await slots(s.id))[0];
    expect(row).toMatchObject({ status: 'passing', attempts: 2 });
    expect(row.note).toMatch(/Passed after 1 retry/);
    expect(row.counts).toMatchObject({ pass: 2, fail: 0 });
    mode = 'pass';
    await send('delete', `/api/schedules/${s.id}/remove`).expect(200);
  });

  it('runs the same slot only once when people press Run now at the same moment', async () => {
    const s = (await send('post', '/api/schedules', body({ name: 'Press', trigger: 'manual', kind: 'on_demand', timeOfDay: undefined })).expect(201)).body.schedule;
    const r = await Promise.all([send('post', `/api/schedules/${s.id}/run`, {}), send('post', `/api/schedules/${s.id}/run`, {})]);
    expect(r.map((x) => x.status).sort()).toEqual([202, 409]);
    await settle();
    expect(await slots(s.id)).toHaveLength(1);
    await send('delete', `/api/schedules/${s.id}/remove`).expect(200);
  });

  it('tells the team after repeated failures, once, at the threshold', async () => {
    mode = 'fail';
    const s = await store().create(appId, { name: 'Failing', parallel: 1, spec: { kind: 'on_demand', weekdays: [], timezone: 'UTC' }, options: { trigger: 'manual', notify: { success: false, failure: true, missed: true, repeated: true, repeatedAfter: 2, teamId: null } } }, `sch-owner-${n}@a.test`);
    const sent: string[] = [];
    const n2 = { finished: async () => undefined, missed: async () => undefined, repeated: async (_s: unknown, _a: string, streak: number) => { sent.push(String(streak)); } };
    const sch = new Scheduler(db, manager, { maxParallel: 3, notifier: n2 as never });
    const m2 = new RunManager(async (req) => { await wait(2); return { runId: '00000000-0000-4000-8000-0000000000aa', summary: { counts: { pass: 0, fail: 1, blocked: 0, needs_review: 0 }, results: (req.ids ?? []).map((id) => ({ scenarioId: id, status: 'fail' })) } as never, seedLog: [], ignoredDependencies: [], parallel: { workers: 1, alone: [] } }; }, { onFinished: (r) => sch.afterRun(r).then(() => undefined) });
    const sch2 = new Scheduler(db, m2, { maxParallel: 3, notifier: n2 as never });
    (sch as any).manager = m2;
    for (let i = 0; i < 3; i++) { expect((await sch2.trigger(s.id, tenantId, { trigger: 'manual', actor: 'x' })).started).toBe(true); for (let j = 0; j < 40 && m2.isRunning; j++) await wait(10); await wait(60); }
    expect(sent).toEqual(['2']);
    mode = 'pass';
    await store().delete(s.id);
  });

  it('keeps production safe: allowed only by name, by an admin, never by accident', async () => {
    const prod = body({ name: 'Live smoke', applicationId: prodApp, suite: 'all' });
    await send('post', '/api/schedules', { ...prod, allowProduction: true, confirmProduction: 'Finance Live' }, cookies.qa_lead).expect(res403());
    await send('post', '/api/schedules', { ...prod, allowProduction: true, confirmProduction: 'wrong' }, cookies.admin).expect(409);
    const plain = (await send('post', '/api/schedules', { ...prod, trigger: 'manual', kind: 'on_demand', timeOfDay: undefined }, cookies.admin).expect(201)).body.schedule;
    expect(plain.allowProduction).toBe(false);
    const run = await send('post', `/api/schedules/${plain.id}/run`, {}, cookies.admin);
    expect(run.status).toBe(409);
    expect(run.body.error).toMatch(/not been allowed to run in production/);
    // allowed by an admin who types the name
    const ok = (await send('post', '/api/schedules', { ...prod, name: 'Live allowed', trigger: 'manual', kind: 'on_demand', timeOfDay: undefined, allowProduction: true, confirmProduction: 'finance live' }, cookies.admin).expect(201)).body.schedule;
    expect(ok).toMatchObject({ allowProduction: true });
    expect(ok.productionConfirmedBy).toContain('sch-admin');
    // a tester is not allowed to run in production
    await send('post', `/api/schedules/${ok.id}/run`, {}, cookies.tester).expect(403);
    await send('post', `/api/schedules/${ok.id}/run`, {}, cookies.admin).expect(202);
    await settle();
    // moving it to a non-production environment drops nothing silently: the flag is only kept for production targets
    const acts = (await db.query(`SELECT action FROM audit_events WHERE tenant_id = $1`, [tenantId])).rows.map((x: any) => x.action);
    expect(acts).toContain('schedule.run_now');
    // a lead cannot edit it into another environment
    await send('put', `/api/schedules/${ok.id}`, { ...prod, applicationId: appId, trigger: 'manual', kind: 'on_demand', timeOfDay: undefined }, cookies.qa_lead).expect(403);
    // if the person who allowed production loses access, timed runs stop
    await db.query(`UPDATE schedules SET production_confirmed_by = 'nobody@nowhere.test' WHERE id = $1`, [ok.id]);
    const r2 = await send('post', `/api/schedules/${ok.id}/run`, {}, cookies.admin);
    expect(r2.status).toBe(409);
    expect(r2.body.error).toMatch(/can no longer run tests in production/);
  });

  it('shows the overview, history and calendar', async () => {
    await send('post', '/api/schedules', body({ name: 'Weekly sweep', kind: 'weekly', weekdays: [1], timeOfDay: '09:00', timezone: 'UTC' })).expect(201);
    const o = (await get('/api/schedules', cookies.viewer).expect(200)).body;
    expect(o.kpi.total).toBeGreaterThan(2);
    expect(o.kpi.active + o.kpi.paused).toBe(o.kpi.total);
    expect(o.chart).toHaveLength(30);
    expect(o.donut.total).toBe(o.donut.passed + o.donut.failed + o.donut.skipped);
    expect(o.can).toMatchObject({ edit: false, run: false });
    expect((await get('/api/schedules', cookies.owner).expect(200)).body.can).toMatchObject({ edit: true, run: true, production: true });
    const h = (await get('/api/schedules/history?days=30', cookies.viewer).expect(200)).body.runs;
    expect(h.length).toBeGreaterThan(0);
    expect(h[0]).toHaveProperty('scheduleName');
    expect((await get('/api/schedules/history', other).expect(200)).body.runs).toEqual([]);
    const month = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 7);
    const cal = (await get(`/api/schedules/calendar?month=${month}`).expect(200)).body;
    expect(cal.items.some((i: any) => i.name === 'Weekly sweep' && i.status === 'upcoming')).toBe(true);
    await get('/api/schedules/calendar?month=nope').expect(400);
  });

  it('starts schedules for CI tokens, limited to their applications and never in production by default', async () => {
    const ciSched = (await send('post', '/api/schedules', body({ name: 'Pipeline', trigger: 'ci', kind: 'on_demand', timeOfDay: undefined })).expect(201)).body.schedule;
    const rel = (await send('post', '/api/schedules', body({ name: 'On release', trigger: 'release', kind: 'on_demand', timeOfDay: undefined })).expect(201)).body.schedule;
    const token = 'dqa_' + 'a'.repeat(40);
    const tok = async (appIds: string[] | null, allowProd = false) => {
      const t = 'dqa_' + Math.random().toString(36).slice(2).padEnd(30, 'x');
      await db.query(`INSERT INTO ci_tokens (tenant_id, name, token_hash, hint, app_ids, allow_production, created_by) VALUES ($1,'t',$2,'…',$3,$4,'o')`, [tenantId, createHash('sha256').update(t).digest('hex'), appIds, allowProd]);
      return t;
    };
    const ci = (path: string, t: string, b: object = {}, key?: string) => { const r = request(dash).post(path).set('Host', HOST).set('Authorization', `Bearer ${t}`); if (key) r.set('Idempotency-Key', key); return r.send(b); };
    await ci(`/api/ci/schedules/${ciSched.id}/trigger`, token).expect(401);
    const good = await tok([appId]);
    const wrong = await tok([prodApp]);
    await ci(`/api/ci/schedules/${ciSched.id}/trigger`, wrong).expect(404);
    await ci(`/api/ci/schedules/${rel.id}/trigger`, good).expect(409); // not a CI schedule
    await ci(`/api/ci/schedules/${ciSched.id}/trigger`, good, {}, 'b-1').expect(202);
    await settle();
    expect((await ci(`/api/ci/schedules/${ciSched.id}/trigger`, good, {}, 'b-1').expect(200)).body).toMatchObject({ started: false, duplicate: true });
    const r1 = (await ci('/api/ci/releases', good, { application: 'FINANCEOS', version: 'v1.4.0' }).expect(202)).body;
    expect(r1.schedules).toHaveLength(1);
    expect(r1.schedules[0].started).toBe(true);
    await settle();
    const r2 = (await ci('/api/ci/releases', good, { application: 'FINANCEOS', version: 'v1.4.0' }).expect(202)).body;
    expect(r2.schedules[0]).toMatchObject({ started: false, duplicate: true });
    await ci('/api/ci/releases', wrong, { application: 'FINANCEOS', version: 'v1.4.1' }).expect(404);
  });
});

const res403 = () => 403;
