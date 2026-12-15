import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDashboard } from '../src/api/dashboard.js';
import { AuthService } from '../src/auth/service.js';
import { MemoryMailer } from '../src/auth/mailer.js';
import { CompiledTestStore } from '../src/compiler/store.js';
import type { Db } from '../src/db/index.js';
import { RunStore } from '../src/orchestrator/runStore.js';
import { TenantRegistry } from '../src/registry/service.js';
import { Alerter, AlertStore } from '../src/run/alerts.js';
import { RunManager, type ManagedRun } from '../src/run/manager.js';
import { describeSchedule, nextRunAt, scheduleInput } from '../src/run/schedule.js';
import { ScheduleStore } from '../src/run/scheduleStore.js';
import { Scheduler } from '../src/run/scheduler.js';
import { ScenarioStore } from '../src/scenarios/store.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

const sc = (id: string) => ({ id, section: 'Smoke', title: id, steps: 'Do it', expected: 'Works', dependsOn: [] as string[], sourceHash: `h-${id}` });
const iso = (d: Date) => d.toISOString();

describe('when a schedule next runs', () => {
  it('finds the next time of day in the schedule\'s own time zone', () => {
    const s = { kind: 'daily' as const, timeOfDay: '02:00', weekdays: [], timezone: 'Asia/Kolkata' };
    // 17:30 in India on 13 Dec: 02:00 has passed, so it is the next morning (20:30 UTC the same day).
    expect(iso(nextRunAt(s, new Date('2026-12-13T12:00:00Z')))).toBe('2026-12-13T20:30:00.000Z');
    // 00:30 in India: today's 02:00 is still ahead.
    expect(iso(nextRunAt(s, new Date('2026-12-12T19:00:00Z')))).toBe('2026-12-12T20:30:00.000Z');
  });
  it('skips days that are not chosen', () => {
    const s = { kind: 'daily' as const, timeOfDay: '09:30', weekdays: [1, 2, 3, 4, 5], timezone: 'Asia/Kolkata' };
    // Friday afternoon in India -> Monday 09:30 (04:00 UTC)
    expect(iso(nextRunAt(s, new Date('2026-12-11T10:00:00Z')))).toBe('2026-12-14T04:00:00.000Z');
  });
  it('follows daylight saving time', () => {
    const s = { kind: 'daily' as const, timeOfDay: '09:00', weekdays: [], timezone: 'America/New_York' };
    expect(iso(nextRunAt(s, new Date('2026-03-07T15:00:00Z')))).toBe('2026-03-08T13:00:00.000Z'); // 09:00 EDT after the clocks moved
    expect(iso(nextRunAt(s, new Date('2026-03-06T15:00:00Z')))).toBe('2026-03-07T14:00:00.000Z'); // 09:00 EST before
  });
  it('counts hours from now', () => {
    expect(iso(nextRunAt({ kind: 'hourly', everyHours: 6, weekdays: [], timezone: 'UTC' }, new Date('2026-12-13T10:20:30Z')))).toBe('2026-12-13T16:20:00.000Z');
  });
  it('describes schedules in words', () => {
    expect(describeSchedule({ kind: 'daily', timeOfDay: '02:00', weekdays: [], timezone: 'UTC' })).toBe('Every day at 02:00');
    expect(describeSchedule({ kind: 'daily', timeOfDay: '09:30', weekdays: [1, 2, 3, 4, 5], timezone: 'UTC' })).toBe('Mon to Fri at 09:30');
    expect(describeSchedule({ kind: 'daily', timeOfDay: '08:00', weekdays: [6, 0], timezone: 'UTC' })).toBe('Sun, Sat at 08:00');
    expect(describeSchedule({ kind: 'hourly', everyHours: 1, weekdays: [], timezone: 'UTC' })).toBe('Every hour');
  });
  it('checks what a person typed', () => {
    expect(scheduleInput.safeParse({ name: 'Nightly', kind: 'daily', timeOfDay: '02:00', timezone: 'Asia/Kolkata' }).success).toBe(true);
    expect(scheduleInput.safeParse({ name: 'x', kind: 'daily', timezone: 'Asia/Kolkata' }).success).toBe(false);
    expect(scheduleInput.safeParse({ name: 'x', kind: 'daily', timeOfDay: '25:00', timezone: 'Asia/Kolkata' }).success).toBe(false);
    expect(scheduleInput.safeParse({ name: 'x', kind: 'daily', timeOfDay: '02:00', timezone: 'Mars/Olympus' }).success).toBe(false);
    expect(scheduleInput.safeParse({ name: 'x', kind: 'hourly', timezone: 'UTC' }).success).toBe(false);
  });
});

describe('the scheduler', () => {
  let db: Db;
  let tenantId: string;
  let appId: string;
  let startedRuns: { ids?: string[]; trigger?: string; concurrency?: number }[];
  let manager: RunManager;
  const T0 = new Date('2026-12-13T10:00:00Z');

  const outcome = { runId: 'r', summary: {} as never, seedLog: [], ignoredDependencies: [], parallel: { workers: 1, alone: [] } };
  const make = (now: () => Date, opts: { catchUpMs?: number } = {}) => new Scheduler(db, manager, { now, maxParallel: 3, ...opts });

  beforeAll(async () => {
    db = await freshDb();
    const { a } = await twoTenants(db);
    tenantId = a.tenantId;
    appId = (await new TenantRegistry(db, testVault(), tenantId).createApplication({ name: 'Finance OS', baseUrl: 'https://finance.example.com' })).id;
    await new ScenarioStore(db, tenantId).importScenarios(appId, [sc('S-1'), sc('S-2'), sc('S-3')]);
    const cs = new CompiledTestStore(db, tenantId);
    for (const id of ['S-1', 'S-2']) await cs.save(appId, { scenarioId: id, sourceHash: `h-${id}`, code: "await login('A');", model: 'm', attempts: 1 });
    await cs.setStatus(appId, ['S-1'], 'approved', 'test'); // S-2 is compiled but not approved
  });
  const reset = () => {
    startedRuns = [];
    manager = new RunManager(async (req) => {
      startedRuns.push({ ids: req.ids, trigger: req.trigger, concurrency: req.concurrency });
      await new Promise((r) => setTimeout(r, 5));
      return outcome;
    });
  };

  it('starts a due schedule with only the approved cases, then moves it to its next time', async () => {
    reset();
    const store = new ScheduleStore(db, tenantId);
    const s = await store.create(appId, { name: 'Nightly', parallel: 5, spec: { kind: 'daily', timeOfDay: '12:00', weekdays: [], timezone: 'UTC' } }, 'o@x.test', T0);
    expect(iso(s.nextRunAt!)).toBe('2026-12-13T12:00:00.000Z');
    await make(() => new Date('2026-12-13T09:00:00Z')).tick();
    expect(startedRuns).toEqual([]); // not due yet
    await make(() => new Date('2026-12-13T12:00:20Z')).tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(startedRuns).toEqual([{ ids: ['S-1'], trigger: 'schedule: Nightly', concurrency: 3 }]);
    const after = await store.get(s.id);
    expect(iso(after.nextRunAt!)).toBe('2026-12-14T12:00:00.000Z');
    expect(after.lastStatus).toBe('started');
  });

  it('does not start the same schedule twice', async () => {
    reset();
    const store = new ScheduleStore(db, tenantId);
    const s = await store.create(appId, { name: 'Twice', parallel: 1, spec: { kind: 'hourly', everyHours: 1, weekdays: [], timezone: 'UTC' } }, 'o@x.test', T0);
    const later = new Date(T0.getTime() + 3_700_000);
    await Promise.all([make(() => later).tick(), make(() => later).tick()]);
    await new Promise((r) => setTimeout(r, 20));
    expect(startedRuns.filter((r) => r.trigger === 'schedule: Twice')).toHaveLength(1);
    await store.delete(s.id);
  });

  it('skips a run it is far too late for, and says so', async () => {
    reset();
    const store = new ScheduleStore(db, tenantId);
    const s = await store.create(appId, { name: 'Missed', parallel: 1, spec: { kind: 'daily', timeOfDay: '03:00', weekdays: [], timezone: 'UTC' } }, 'o@x.test', new Date('2026-12-20T00:00:00Z'));
    await make(() => new Date('2026-12-20T09:00:00Z')).tick(); // six hours after 03:00
    expect(startedRuns.filter((r) => r.trigger === 'schedule: Missed')).toEqual([]);
    const after = await store.get(s.id);
    expect(after.lastStatus).toBe('missed');
    expect(iso(after.nextRunAt!)).toBe('2026-12-21T03:00:00.000Z');
    await store.delete(s.id);
  });

  it('skips when the application is already being tested, or has nothing approved', async () => {
    reset();
    const store = new ScheduleStore(db, tenantId);
    const busy = await store.create(appId, { name: 'Busy', parallel: 1, spec: { kind: 'hourly', everyHours: 1, weekdays: [], timezone: 'UTC' } }, 'o@x.test', new Date('2026-12-21T00:00:00Z'));
    const hold = new RunManager(() => new Promise(() => undefined));
    hold.enqueue({ tenantId, applicationId: appId, applicationName: 'Finance OS', total: 1, headless: false });
    await new Scheduler(db, hold, { now: () => new Date('2026-12-21T01:00:30Z') }).tick();
    expect((await store.get(busy.id)).lastNote).toMatch(/already going or waiting/);
    await store.delete(busy.id);

    const otherApp = (await new TenantRegistry(db, testVault(), tenantId).createApplication({ name: 'Empty App', baseUrl: 'https://empty.example.com' })).id;
    const empty = await store.create(otherApp, { name: 'Empty', parallel: 1, spec: { kind: 'hourly', everyHours: 1, weekdays: [], timezone: 'UTC' } }, 'o@x.test', new Date('2026-12-22T00:00:00Z'));
    await make(() => new Date('2026-12-22T01:00:30Z')).tick();
    expect((await store.get(empty.id)).lastNote).toMatch(/no approved tests/);
  });

  it('ignores a paused schedule, and gives a resumed one a fresh next time', async () => {
    reset();
    const store = new ScheduleStore(db, tenantId);
    const s = await store.create(appId, { name: 'Paused', parallel: 1, spec: { kind: 'hourly', everyHours: 1, weekdays: [], timezone: 'UTC' } }, 'o@x.test', new Date('2026-12-23T00:00:00Z'));
    await store.setEnabled(s.id, false);
    await make(() => new Date('2026-12-23T05:00:00Z')).tick();
    expect(startedRuns.filter((r) => r.trigger === 'schedule: Paused')).toEqual([]);
    await store.setEnabled(s.id, true, new Date('2026-12-23T05:00:00Z'));
    expect(iso((await store.get(s.id)).nextRunAt!)).toBe('2026-12-23T06:00:00.000Z');
  });
});

describe('failure alerts', () => {
  let db: Db;
  let tenantId: string;
  let appId: string;
  let mailer: MemoryMailer;
  let posts: { url: string; body: any }[];
  let alerter: Alerter;

  const fakeFetch = (async (url: string, init: any) => {
    posts.push({ url, body: JSON.parse(init.body) });
    return new Response('ok', { status: 200 });
  }) as unknown as typeof fetch;

  beforeAll(async () => {
    db = await freshDb();
    const { a } = await twoTenants(db);
    tenantId = a.tenantId;
    appId = (await new TenantRegistry(db, testVault(), tenantId).createApplication({ name: 'Finance OS', baseUrl: 'https://finance.example.com' })).id;
  });
  const setup = async (s: Partial<Parameters<AlertStore['put']>[0]> = {}) => {
    mailer = new MemoryMailer();
    posts = [];
    alerter = new Alerter({ db, mailer, publicUrl: 'http://127.0.0.1:4200', fetchImpl: fakeFetch });
    await new AlertStore(db, tenantId).put({ emails: ['qa@x.test'], webhookUrl: 'https://hooks.example.com/abc', onFailure: true, onRecovery: true, scheduledOnly: false, ...s });
  };
  const recordedRun = async (results: [string, 'pass' | 'fail', string][]): Promise<ManagedRun> => {
    const rs = new RunStore(db, tenantId);
    const runId = await rs.createRun(appId, 'dashboard');
    await rs.markStarted(runId);
    for (const [id, status, message] of results) await rs.sinkFor(runId).record({ scenarioId: id, title: id, status, message, durationMs: 1, evidence: [] });
    await rs.markFinished(runId, 'completed');
    return {
      id: 'x', kind: 'run', tenantId, applicationId: appId, applicationName: 'Finance OS', trigger: 'schedule', scheduleName: 'Nightly', queuedAt: '', total: results.length, workers: 1,
      done: [], state: 'finished', runId, abort: new AbortController(), headless: false,
      outcome: { runId, seedLog: [], ignoredDependencies: [], parallel: { workers: 1, alone: [] }, summary: { results: results.map(([scenarioId, status, message]) => ({ scenarioId, title: scenarioId, status, message, durationMs: 1, evidence: [] })), counts: {} } as never },
    } as ManagedRun;
  };

  it('tells people by email and webhook when a run has failures', async () => {
    await setup();
    await alerter.afterRun(await recordedRun([['A-1', 'pass', ''], ['A-2', 'fail', 'The app returned 1 server error: 500 POST /api/cfo/brief']]));
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({ to: 'qa@x.test', subject: 'Deemona QA: 1 failing in Finance OS' });
    expect(mailer.sent[0]!.text).toContain('A-2: The app returned 1 server error');
    expect(mailer.sent[0]!.text).toContain('/report/');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toBe('https://hooks.example.com/abc');
    expect(posts[0]!.body.text).toContain('1 failing in Finance OS');
    expect(posts[0]!.body.content).toContain('A-2');
    expect((await new AlertStore(db, tenantId).get()).lastError).toBeNull();
  });

  it('says when it is passing again after a failing run, but not on every green run', async () => {
    await setup();
    await alerter.afterRun(await recordedRun([['A-1', 'pass', '']])); // previous run (the failing one above) had failures
    expect(mailer.sent.map((m) => m.subject)).toEqual(['Deemona QA: Finance OS is passing again']);
    await setup();
    await alerter.afterRun(await recordedRun([['A-1', 'pass', '']])); // previous run was green
    expect(mailer.sent).toEqual([]);
    expect(posts).toEqual([]);
  });

  it('respects the switches, and says nothing for cancelled runs or when nobody is set up', async () => {
    const failing = await recordedRun([['A-1', 'fail', 'boom']]);
    await setup({ onFailure: false });
    await alerter.afterRun(failing);
    expect(mailer.sent).toEqual([]);
    await setup({ scheduledOnly: true });
    await alerter.afterRun({ ...failing, trigger: 'dashboard' });
    expect(mailer.sent).toEqual([]);
    await alerter.afterRun({ ...failing, state: 'cancelled' });
    expect(mailer.sent).toEqual([]);
    await setup({ emails: [], webhookUrl: null });
    await alerter.afterRun(failing);
    expect(mailer.sent).toEqual([]);
  });

  it('reports a run that could not finish', async () => {
    await setup();
    await alerter.afterRun({ ...(await recordedRun([])), state: 'failed', error: 'Chrome would not start', outcome: undefined });
    expect(mailer.sent[0]!.subject).toContain('did not finish');
    expect(mailer.sent[0]!.text).toContain('Chrome would not start');
  });

  it('keeps going when one channel breaks, and remembers the problem', async () => {
    await setup();
    const brokenFetch = (async () => new Response('no', { status: 500 })) as unknown as typeof fetch;
    const a = new Alerter({ db, mailer, publicUrl: 'http://x', fetchImpl: brokenFetch });
    const r = await a.sendTest(tenantId, 'o@x.test');
    expect(r.sent).toEqual(['qa@x.test']);
    expect(r.problems[0]).toMatch(/HTTP 500/);
    expect((await new AlertStore(db, tenantId).get()).lastError).toMatch(/HTTP 500/);
  });

  it('refuses private webhook addresses on a hosted copy', () => {
    const hosted = new Alerter({ db, mailer: new MemoryMailer(), publicUrl: 'https://qa.example.com', blockPrivateTargets: true });
    expect(hosted.checkWebhook('http://169.254.169.254/latest')).toMatch(/private/);
    expect(hosted.checkWebhook('ftp://x.example.com')).toMatch(/https/);
    expect(hosted.checkWebhook('https://hooks.example.com/a')).toBeNull();
  });
});

describe('schedules and alerts in the dashboard', () => {
  const HOST = '127.0.0.1:4200';
  const PASSWORD = 'correct horse battery';
  let db: Db;
  let dash: ReturnType<typeof createDashboard>;
  let appId: string;
  let otherAppId: string;
  let owner = '';
  let viewer = '';
  let other = '';
  const mailer = new MemoryMailer();
  const get = (url: string, c = () => owner) => request(dash).get(url).set('Host', HOST).set('Cookie', c());
  const send = (m: 'post' | 'put' | 'patch' | 'delete', url: string, body: unknown = {}, c = () => owner) =>
    request(dash)[m](url).set('Host', HOST).set('Cookie', c()).set('X-QA-Dashboard', '1').send(body as object);

  beforeAll(async () => {
    db = await freshDb();
    const vault = testVault();
    const { a, b, admin } = await twoTenants(db);
    appId = (await new TenantRegistry(db, vault, a.tenantId).createApplication({ name: 'Finance OS', baseUrl: 'https://finance.example.com' })).id;
    otherAppId = (await new TenantRegistry(db, vault, b.tenantId).createApplication({ name: 'Secret', baseUrl: 'https://secret.example.com' })).id;
    const auth = new AuthService(db, new MemoryMailer(), { publicUrl: `http://${HOST}`, allowRegistration: false });
    const manager = new RunManager(async () => { throw new Error('not used'); });
    dash = createDashboard({ db, vault, auth, allowedHosts: [HOST], manager, mailKind: 'console', alerter: new Alerter({ db, mailer, vault, publicUrl: `http://${HOST}`, fetchImpl: (async () => new Response('ok')) as unknown as typeof fetch }), rateLimitScale: 1000 });
    const n = Math.random().toString(36).slice(2, 8);
    const signIn = async (tenant: string, email: string, role: 'owner' | 'viewer') => {
      await admin.addUser(tenant, email, role);
      await auth.setPasswordByEmail(email, PASSWORD);
      const res = await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email, password: PASSWORD }).expect(200);
      return String(res.headers['set-cookie']![0]).split(';')[0]!;
    };
    owner = await signIn(a.tenantId, `sched-owner-${n}@a.test`, 'owner');
    viewer = await signIn(a.tenantId, `sched-viewer-${n}@a.test`, 'viewer');
    other = await signIn(b.tenantId, `sched-owner-${n}@b.test`, 'owner');
  });
  afterAll(async () => { await db.close(); });

  it('adds, lists, pauses and removes a schedule', async () => {
    const made = await send('post', `/api/apps/${appId}/schedules`, { name: 'Nightly', kind: 'daily', timeOfDay: '02:00', weekdays: [1, 2, 3, 4, 5], timezone: 'Asia/Kolkata', parallel: 2 }).expect(201);
    expect(made.body.schedule).toMatchObject({ name: 'Nightly', when: 'Mon to Fri at 02:00', enabled: true, parallel: 2, timezone: 'Asia/Kolkata' });
    expect(new Date(made.body.schedule.nextRunAt).getTime()).toBeGreaterThan(Date.now());
    const id = made.body.schedule.id;
    expect((await get(`/api/apps/${appId}/schedules`).expect(200)).body.schedules).toHaveLength(1);
    const paused = await send('patch', `/api/schedules/${id}`, { enabled: false }).expect(200);
    expect(paused.body.schedule).toMatchObject({ enabled: false, nextRunAt: null });
    expect((await send('delete', `/api/schedules/${id}`).expect(200)).body.removed).toBe(true);
    expect((await get(`/api/apps/${appId}/schedules`)).body.schedules).toEqual([]);
  });

  it('refuses bad input, viewers, and other workspaces', async () => {
    await send('post', `/api/apps/${appId}/schedules`, { name: 'x', kind: 'daily', timezone: 'Asia/Kolkata' }).expect(400);
    await send('post', `/api/apps/${appId}/schedules`, { name: 'x', kind: 'daily', timeOfDay: '02:00', timezone: 'Nowhere/Land' }).expect(400);
    await send('post', `/api/apps/${appId}/schedules`, { name: 'x', kind: 'hourly', everyHours: 4, timezone: 'UTC' }, () => viewer).expect(403);
    await get(`/api/apps/${appId}/schedules`, () => viewer).expect(200);
    await send('post', `/api/apps/${appId}/schedules`, { name: 'x', kind: 'hourly', everyHours: 4, timezone: 'UTC' }, () => other).expect(404);
    await get(`/api/apps/${otherAppId}/schedules`).expect(404);
    const mine = await send('post', `/api/apps/${appId}/schedules`, { name: 'Mine', kind: 'hourly', everyHours: 4, timezone: 'UTC' }).expect(201);
    await send('patch', `/api/schedules/${mine.body.schedule.id}`, { enabled: false }, () => other).expect(404);
    expect((await send('delete', `/api/schedules/${mine.body.schedule.id}`, {}, () => other).expect(200)).body.removed).toBe(false);
  });

  it('limits how many schedules one application may have', async () => {
    for (let i = 0; i < 20; i++) {
      const r = await send('post', `/api/apps/${appId}/schedules`, { name: `S${i}`, kind: 'hourly', everyHours: 12, timezone: 'UTC' });
      if (r.status === 409) { expect(r.body.error).toMatch(/at most 10/); return; }
    }
    throw new Error('the limit was never reached');
  });

  it('saves alert settings for owners and admins only, and can send a test', async () => {
    const empty = (await get('/api/alerts').expect(200)).body.alerts;
    expect(empty).toMatchObject({ emails: [], webhookSet: false, onFailure: true, emailIsReal: false });
    expect(empty.webhookUrl).toBeUndefined();
    await send('put', '/api/alerts', { emails: ['a@x.test'], webhookUrl: null, onFailure: true, onRecovery: true, scheduledOnly: false }, () => viewer).expect(403);
    await send('put', '/api/alerts', { emails: ['not an email'], webhookUrl: null, onFailure: true, onRecovery: true, scheduledOnly: false }).expect(400);
    await send('put', '/api/alerts', { emails: [], webhookUrl: 'javascript:alert(1)', onFailure: true, onRecovery: true, scheduledOnly: false }).expect(400);
    const saved = await send('put', '/api/alerts', { emails: ['A@x.test', 'a@x.test', 'b@x.test'], webhookUrl: 'https://hooks.example.com/z', onFailure: true, onRecovery: false, scheduledOnly: true }).expect(200);
    expect(saved.body.alerts).toMatchObject({ emails: ['a@x.test', 'b@x.test'], webhookSet: true, webhookHint: '…om/z', onRecovery: false, scheduledOnly: true });
    // The address is a secret: never sent back, and stored sealed.
    expect(JSON.stringify(saved.body)).not.toContain('hooks.example.com');
    const row = (await db.query(`SELECT webhook_url, webhook_sealed FROM alert_settings WHERE webhook_sealed IS NOT NULL`)).rows[0] as any;
    expect(row.webhook_url).toBeNull();
    expect(row.webhook_sealed).not.toContain('hooks.example.com');
    expect((await get('/api/alerts', () => other)).body.alerts.emails).toEqual([]); // another workspace sees none of it
    const test = await send('post', '/api/alerts/test').expect(200);
    expect(test.body.sent).toEqual(['a@x.test', 'b@x.test', 'webhook']);
    expect(mailer.sent.map((m) => m.to)).toEqual(['a@x.test', 'b@x.test']);
  });
});
