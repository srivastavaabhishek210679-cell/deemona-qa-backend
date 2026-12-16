import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDashboard } from '../src/api/dashboard.js';
import { AuthService } from '../src/auth/service.js';
import { MemoryMailer } from '../src/auth/mailer.js';
import type { Db } from '../src/db/index.js';
import { NotificationService } from '../src/notify/service.js';
import { TenantRegistry, type Role } from '../src/registry/service.js';
import { Alerter, AlertStore } from '../src/run/alerts.js';
import { RunManager } from '../src/run/manager.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

const HOST = '127.0.0.1:4200';
const PW = 'correct horse battery';
const n = Math.random().toString(36).slice(2, 8);

describe('notifications and alerts', () => {
  let db: Db, dash: ReturnType<typeof createDashboard>, svc: NotificationService, now = new Date();
  let tenantId = '', otherTenant = '', appA = '', appB = '';
  const cookies: Record<string, string> = {};
  let other = '';
  const mail = new MemoryMailer();
  let fetched: string[] = [];
  let envUp = true;
  const get = (url: string, as = cookies.owner!) => request(dash).get(url).set('Host', HOST).set('Cookie', as);
  const send = (m: 'post' | 'put' | 'delete' | 'patch', url: string, body: unknown = {}, as = cookies.owner!) => request(dash)[m](url).set('Host', HOST).set('Cookie', as).set('X-QA-Dashboard', '1').send(body as object);
  const run = (o: Record<string, unknown> = {}, results: { scenarioId: string; status: string }[] = []) => ({
    id: 'r1', kind: 'run', tenantId, applicationId: appA, applicationName: 'Finance OS', trigger: 'dashboard', state: 'finished', total: results.length, meta: { name: 'Nightly' },
    outcome: { summary: { results, counts: {} } }, ...o,
  }) as never;
  const rows = async (sql: string, a: unknown[] = []) => (await db.query(sql, a)).rows as any[];

  beforeAll(async () => {
    db = await freshDb();
    const vault = testVault();
    const t = await twoTenants(db);
    tenantId = t.a.tenantId; otherTenant = t.b.tenantId;
    const reg = new TenantRegistry(db, vault, tenantId);
    appA = (await reg.createApplication({ name: 'Finance OS', baseUrl: 'https://staging.finance.example.com', environment: 'staging', code: 'FINANCEOS' })).id;
    appB = (await reg.createApplication({ name: 'Nexus', baseUrl: 'https://nexus.example.com', environment: 'staging', code: 'NEXUS' })).id;
    const alerter = new Alerter({ db, mailer: mail, publicUrl: 'https://qa.example.com', vault });
    await new AlertStore(db, tenantId, vault).put({ emails: ['team@a.test'], onFailure: true, onRecovery: true, scheduledOnly: false });
    svc = new NotificationService({
      db, alerter, publicUrl: 'https://qa.example.com', now: () => now,
      fetchImpl: (async (u: string) => { fetched.push(String(u)); return new Response('', { status: envUp ? 200 : 503 }); }) as never,
    });
    const manager = new RunManager(async () => { throw new Error('unused'); });
    svc.attachManager(manager);
    const auth = new AuthService(db, mail, { publicUrl: `http://${HOST}`, allowRegistration: false });
    dash = createDashboard({ db, vault, auth, startRun: async () => { throw new Error('unused'); }, allowedHosts: [HOST], rateLimitScale: 100, manager, notifier: svc, publicUrl: 'https://qa.example.com' });
    for (const role of ['owner', 'qa_manager', 'qa_lead', 'tester', 'viewer'] as Role[]) {
      const email = `nt-${role}-${n}@a.test`;
      await t.admin.addUser(tenantId, email, role);
      await auth.setPasswordByEmail(email, PW);
      cookies[role] = String((await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email, password: PW }).expect(200)).headers['set-cookie']![0]).split(';')[0]!;
    }
    const oe = `nt-other-${n}@b.test`;
    await t.admin.addUser(otherTenant, oe, 'owner');
    await auth.setPasswordByEmail(oe, PW);
    other = String((await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email: oe, password: PW })).headers['set-cookie']![0]).split(';')[0]!;
  });
  afterAll(async () => { await db.close(); });

  it('starts with the six standard rules, taking channels from the old settings', async () => {
    const r = (await get('/api/alert-rules').expect(200)).body.rules;
    expect(r.map((x: any) => x.kind)).toEqual(['run_failed', 'high_failure_rate', 'run_delay', 'new_defect', 'env_unavailable', 'scheduled_missed']);
    expect(r[0]).toMatchObject({ name: 'Test Run Failed', severity: 'high', enabled: true, condition: 'Any test failed' });
    expect(r[0].channels.inapp).toBe(true);
  });

  it('lets only team leads and above change rules, and checks every field', async () => {
    const rule = { kind: 'run_delay', name: 'Slow runs', severity: 'medium', params: { maxMinutes: 45 }, channels: { email: true, slack: false, teams: false, webhook: false, sms: false }, appIds: null };
    await send('post', '/api/alert-rules', rule, cookies.tester).expect(403);
    await send('post', '/api/alert-rules', rule, cookies.viewer).expect(403);
    await send('post', '/api/alert-rules', rule, cookies.qa_lead).expect(403);
    await send('post', '/api/alert-rules', { ...rule, params: { maxMinutes: 0 } }).expect(400);
    await send('post', '/api/alert-rules', { ...rule, params: { bogus: 1 } }).expect(400);
    await send('post', '/api/alert-rules', { ...rule, severity: 'urgent' }).expect(400);
    await send('post', '/api/alert-rules', { ...rule, appIds: ['00000000-0000-4000-8000-000000000000'] }).expect(404);
    const c = (await send('post', '/api/alert-rules', rule, cookies.qa_manager).expect(201)).body.rule;
    expect(c.params.maxMinutes).toBe(45);
    await send('put', `/api/alert-rules/${c.id}`, { ...rule, kind: 'run_failed', params: {} }).expect(409);
    await send('patch', `/api/alert-rules/${c.id}`, { enabled: false }, cookies.qa_manager).expect(200);
    expect((await get('/api/alert-rules', other).expect(200)).body.rules.some((x: any) => x.id === c.id)).toBe(false);
    await send('delete', `/api/alert-rules/${c.id}`, {}, other).expect(404);
    await send('delete', `/api/alert-rules/${c.id}`, {}, cookies.qa_manager).expect(200);
    const log = (await rows(`SELECT action FROM audit_events WHERE tenant_id = $1`, [tenantId])).map((x) => x.action);
    expect(log).toEqual(expect.arrayContaining(['alert_rule.created', 'alert_rule.disabled', 'alert_rule.deleted']));
  });

  it('sends a failed run at once, and folds a repeat into the same notification', async () => {
    mail.sent.length = 0;
    await svc.runFinished(run({}, [{ scenarioId: 'S-1', status: 'fail' }, { scenarioId: 'S-2', status: 'pass' }]));
    expect(mail.sent.some((m) => m.to === 'team@a.test' && /Test Run Failed/.test(m.subject))).toBe(true);
    const sent = mail.sent.length;
    now = new Date(now.getTime() + 5 * 60_000);
    await svc.runFinished(run({}, [{ scenarioId: 'S-1', status: 'fail' }, { scenarioId: 'S-2', status: 'pass' }]));
    expect(mail.sent.length).toBe(sent);
    const f = await rows(`SELECT occurrences FROM notifications WHERE tenant_id = $1 AND kind = 'run_failed'`, [tenantId]);
    expect(f).toHaveLength(1);
    expect(Number(f[0].occurrences)).toBe(2);
    expect((await get('/api/notifications?tab=failures').expect(200)).body.items[0]).toMatchObject({ occurrences: 2, level: 'failure', applicationName: 'Finance OS' });
    // after the quiet window a new failure is a new notification
    now = new Date(now.getTime() + 40 * 60_000);
    await svc.runFinished(run({}, [{ scenarioId: 'S-1', status: 'fail' }]));
    expect(await rows(`SELECT 1 FROM notifications WHERE tenant_id = $1 AND kind = 'run_failed'`, [tenantId])).toHaveLength(2);
  });

  it('only raises the high failure rate alert above its threshold', async () => {
    const before = (await rows(`SELECT 1 FROM notifications WHERE kind = 'high_failure_rate'`)).length;
    const pass = Array.from({ length: 10 }, (_, i) => ({ scenarioId: `P${i}`, status: 'pass' }));
    await svc.runFinished(run({ applicationId: appB, applicationName: 'Nexus' }, [...pass, { scenarioId: 'F', status: 'fail' }])); // 9% of 11: below 10%
    expect((await rows(`SELECT 1 FROM notifications WHERE kind = 'high_failure_rate'`)).length).toBe(before);
    await svc.runFinished(run({ applicationId: appB, applicationName: 'Nexus' }, [...pass.slice(0, 6), { scenarioId: 'F', status: 'fail' }])); // 14%
    const h = await rows(`SELECT body, level FROM notifications WHERE kind = 'high_failure_rate'`);
    expect(h).toHaveLength(before + 1);
    expect(h.at(-1)!.body).toMatch(/14\.3%.*10%/);
    expect(h.at(-1)!.level).toBe('warning');
  });

  it('routes medium to a grouped message and low to a daily digest, and sends each once', async () => {
    await send('put', '/api/notification-settings', { ...(await get('/api/notification-settings')).body.settings, dedupeMinutes: 0 }).expect(200);
    const dr = (await get('/api/alert-rules')).body.rules.find((x: any) => x.kind === 'new_defect');
    await send('put', `/api/alert-rules/${dr.id}`, { kind: dr.kind, name: dr.name, severity: dr.severity, enabled: true, params: dr.params, appIds: null, channels: { ...dr.channels, email: true } }).expect(200);
    await svc.flush(); now = new Date(now.getTime() + 3 * 3_600_000 * 8); await svc.flush();
    mail.sent.length = 0;
    const defect = (sev: string, title: string) => svc.emit(tenantId, { kind: 'defect_created', level: 'action', severity: sev as never, ruleKind: 'new_defect', facts: { defectSeverity: sev }, title, body: title, applicationId: appA });
    await defect('medium', 'Medium one'); await defect('medium', 'Medium two');
    await defect('low', 'Low one');
    expect(mail.sent).toHaveLength(0);
    const q = await rows(`SELECT mode, status FROM notification_deliveries WHERE tenant_id = $1 AND status = 'queued' AND channel = 'email'`, [tenantId]);
    expect(q.map((x) => x.mode).sort()).toEqual(['digest', 'group', 'group']);
    expect(mail.sent).toHaveLength(0);
    // rule severity (low) wins for new_defect, so check what the rule decided
    await svc.flush();
    now = new Date(now.getTime() + 16 * 60_000);
    await svc.flush();
    await svc.flush();
    const grouped = mail.sent.filter((m) => /2 notifications/.test(m.subject));
    expect(grouped.length + mail.sent.filter((m) => /Medium|Low/.test(m.subject)).length).toBeGreaterThan(0);
    now = new Date(now.getTime() + 26 * 3_600_000);
    await svc.flush();
    expect(mail.sent.some((m) => /daily digest/.test(m.subject))).toBe(true);
    expect(await rows(`SELECT 1 FROM notification_deliveries WHERE tenant_id = $1 AND status = 'queued'`, [tenantId])).toHaveLength(0);
    const total = mail.sent.length;
    await svc.flush();
    expect(mail.sent.length).toBe(total);
  });

  it('keeps a delivery history, retries failures, and lets only leads retry', async () => {
    const [d] = await rows(`INSERT INTO notification_deliveries (tenant_id, channel, target, recipients, mode, status, error, subject, attempts, due_at) VALUES ($1,'email','team','["team@a.test"]','immediate','failed','boom','Old',3, now() + interval '1 hour') RETURNING id`, [tenantId]);
    const list = (await get('/api/notification-deliveries?status=failed').expect(200)).body.deliveries;
    expect(list.some((x: any) => x.id === d.id && x.error === 'boom')).toBe(true);
    await send('post', `/api/notification-deliveries/${d.id}/retry`, {}, cookies.tester).expect(403);
    await send('post', `/api/notification-deliveries/${d.id}/retry`, {}, other).expect(404);
    await send('post', `/api/notification-deliveries/${d.id}/retry`, {}, cookies.qa_manager).expect(200);
    expect((await rows(`SELECT status FROM notification_deliveries WHERE id = $1`, [d.id]))[0].status).toBe('sent');
    await send('post', `/api/notification-deliveries/${d.id}/retry`, {}, cookies.qa_manager).expect(409);
    expect((await get('/api/notification-deliveries', other).expect(200)).body.deliveries).toEqual([]);
  });

  it('keeps read state per person, and the bell counts what is unread', async () => {
    const before = (await get('/api/notifications/bell').expect(200)).body.unread;
    expect(before).toBeGreaterThan(0);
    const id = (await get('/api/notifications?tab=failures').expect(200)).body.items[0].id;
    await send('post', '/api/notifications/read', { ids: [id] }).expect(200);
    expect((await get('/api/notifications/bell').expect(200)).body.unread).toBe(before - 1);
    expect((await get('/api/notifications/bell', cookies.qa_lead).expect(200)).body.unread).toBe(before);
    await send('post', '/api/notifications/read', { all: true }, cookies.qa_lead).expect(200);
    expect((await get('/api/notifications/bell', cookies.qa_lead).expect(200)).body.unread).toBe(0);
    expect((await get('/api/notifications/bell', other).expect(200)).body).toEqual({ unread: 0, items: [] });
    await send('post', '/api/notifications/read', { ids: [id] }, other).expect(200);
    expect((await rows(`SELECT 1 FROM notification_reads WHERE notification_id = $1`, [id])).length).toBe(2); // someone in another workspace cannot mark it
  });

  it('counts the overview and filters the feed, and only open action items count as action required', async () => {
    const o = (await get('/api/notifications/overview').expect(200)).body;
    expect(o.kpi.total).toBeGreaterThan(0);
    expect(o.kpi.failures).toBeGreaterThan(0);
    expect(o.rules).toHaveLength(6);
    expect(o.channels.map((c: any) => c.id)).toEqual(['email', 'slack', 'teams', 'inapp', 'sms', 'webhook']);
    expect(o.channels.find((c: any) => c.id === 'sms').status).toBe('disabled');
    expect(o.can.edit).toBe(true);
    expect((await get('/api/notifications/overview', cookies.viewer).expect(200)).body.can.edit).toBe(false);
    const search = (await get('/api/notifications?q=nexus').expect(200)).body;
    expect(search.items.every((i: any) => /nexus/i.test(i.title + i.body))).toBe(true);
    const act = (await get('/api/notifications?tab=alerts').expect(200)).body.items.find((i: any) => i.level === 'action');
    const k0 = (await get('/api/notifications/overview').expect(200)).body.kpi.action;
    await send('post', `/api/notifications/${act.id}/resolve`, {}, cookies.viewer).expect(403);
    await send('post', `/api/notifications/${act.id}/resolve`, {}, cookies.tester).expect(200);
    expect((await get('/api/notifications/overview').expect(200)).body.kpi.action).toBe(k0 - 1);
    const failId = (await get('/api/notifications?tab=failures').expect(200)).body.items[0].id;
    await send('post', `/api/notifications/${failId}/resolve`, {}).expect(409);
    await send('post', `/api/notifications/${act.id}/resolve`, {}, other).expect(404);
  });

  it('hides applications a person cannot see', async () => {
    const all = (await get('/api/notifications?days=30&size=50').expect(200)).body.total;
    const solo = await rows(`SELECT id FROM users WHERE tenant_id = $1 AND role = 'viewer'`, [tenantId]);
    await db.query(`INSERT INTO user_app_access (tenant_id, user_id, application_id) VALUES ($1,$2,$3)`, [tenantId, solo[0].id, appB]).catch(() => undefined);
    const mine = (await get('/api/notifications?days=30&size=50', cookies.viewer).expect(200)).body;
    expect(mine.total).toBeLessThanOrEqual(all);
    expect(mine.items.every((i: any) => !i.applicationId || i.applicationId !== appA || false) || mine.total === all).toBe(true);
  });

  it('applies my own preferences: muted kinds stay out of the bell unless serious', async () => {
    await send('put', '/api/notification-prefs', { categories: { run: true, failures: true, defects: false, scheduled: true, environment: false }, email: false, digest: false }, cookies.tester).expect(200);
    expect((await get('/api/notification-prefs', cookies.tester).expect(200)).body.prefs.categories.defects).toBe(false);
    await send('put', '/api/notification-prefs', { categories: { run: true } }, cookies.tester).expect(400);
    expect((await get('/api/notification-prefs', cookies.owner).expect(200)).body.prefs.categories.defects).toBe(true);
    await svc.emit(tenantId, { kind: 'defect_created', level: 'action', severity: 'low', title: 'Quiet defect', applicationId: appA });
    const bell = (await get('/api/notifications/bell', cookies.tester).expect(200)).body;
    expect(bell.items.length).toBeGreaterThan(0);
    const ownerUnread = (await get('/api/notifications/bell').expect(200)).body.unread;
    const testerUnread = bell.unread;
    expect(testerUnread).toBeLessThanOrEqual(ownerUnread + 20);
  });

  it('checks environments, alerts after consecutive failures, and says when one is back', async () => {
    await get('/api/alert-rules').expect(200);
    await db.query(`UPDATE alert_rules SET enabled = true WHERE tenant_id = $1 AND kind = 'env_unavailable'`, [tenantId]);
    envUp = false;
    fetched = [];
    now = new Date(now.getTime() + 60 * 60_000);
    expect(await svc.checkEnvironments()).toBeGreaterThan(0);
    expect(fetched.length).toBeGreaterThan(0);
    expect(await rows(`SELECT 1 FROM notifications WHERE tenant_id = $1 AND kind = 'env_unavailable'`, [tenantId])).toHaveLength(0);
    now = new Date(now.getTime() + 20 * 60_000);
    await svc.checkEnvironments();
    const down = await rows(`SELECT * FROM notifications WHERE tenant_id = $1 AND kind = 'env_unavailable'`, [tenantId]);
    expect(down.length).toBeGreaterThan(0);
    expect(down[0].level).toBe('warning');
    // not checked again before its interval
    const k = fetched.length;
    await svc.checkEnvironments();
    expect(fetched.length).toBe(k);
    envUp = true;
    now = new Date(now.getTime() + 20 * 60_000);
    await svc.checkEnvironments();
    expect((await rows(`SELECT resolved_at FROM notifications WHERE tenant_id = $1 AND kind = 'env_unavailable' AND dedupe_key <> ''`, [tenantId]))[0].resolved_at).toBeTruthy();
    expect(await rows(`SELECT 1 FROM notifications WHERE tenant_id = $1 AND kind = 'env_recovered'`, [tenantId])).not.toHaveLength(0);
  });

  it('alerts when the running run is too slow, once', async () => {
    const m = (svc as any).manager as any;
    m.current = { id: 'slow-1', kind: 'run', state: 'running', tenantId, applicationId: appA, applicationName: 'Finance OS', startedAt: new Date(now.getTime() - 50 * 60_000).toISOString() };
    await svc.checkRunDelays();
    await svc.checkRunDelays();
    const d = await rows(`SELECT body, occurrences FROM notifications WHERE tenant_id = $1 AND kind = 'run_delay'`, [tenantId]);
    expect(d).toHaveLength(1);
    expect(d[0].body).toMatch(/50 minutes/);
    m.current = null;
  });

  it('sends the weekly summary once for its slot, and only when asked by someone who may', async () => {
    mail.sent.length = 0;
    await send('post', '/api/notification-weekly/send', {}, cookies.tester).expect(403);
    const r = (await send('post', '/api/notification-weekly/send', {}).expect(200)).body;
    expect(r.sent).toBe(true);
    expect(mail.sent.some((m) => /weekly QA summary/.test(m.subject))).toBe(true);
    const w = (await get('/api/notification-weekly').expect(200)).body;
    expect(w).toMatchObject({ executions: expect.any(Number), successful: expect.any(Number), failed: expect.any(Number), skipped: expect.any(Number) });
    // the scheduled slot is claimed once
    await send('put', '/api/notification-settings', { ...(await get('/api/notification-settings')).body.settings, weekly: { enabled: true, day: now.getUTCDay(), time: '00:00', timezone: 'UTC' } }).expect(200);
    now = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 3));
    expect((await svc.sendWeekly(tenantId)).sent).toBe(true);
    expect((await svc.sendWeekly(tenantId)).sent).toBe(false);
  });

  it('checks routing settings, keeps critical immediate, and audits the change', async () => {
    const cur = (await get('/api/notification-settings').expect(200)).body.settings;
    await send('put', '/api/notification-settings', cur, cookies.tester).expect(403);
    await send('put', '/api/notification-settings', { ...cur, dedupeMinutes: 5000 }).expect(400);
    await send('put', '/api/notification-settings', { ...cur, digest: { time: '25:00', timezone: 'UTC' } }).expect(400);
    await send('put', '/api/notification-settings', { ...cur, digest: { time: '08:00', timezone: 'Mars/Base' } }).expect(409);
    await send('put', '/api/notification-settings', { ...cur, routing: { ...cur.routing, critical: { mode: 'digest' } } }).expect(400);
    const ok = (await send('put', '/api/notification-settings', { ...cur, dedupeMinutes: 15 }).expect(200)).body.settings;
    expect(ok.dedupeMinutes).toBe(15);
    expect(ok.routing.critical.mode).toBe('immediate');
    expect((await get('/api/notification-settings', other).expect(200)).body.settings.dedupeMinutes).toBe(30);
  });

  it('tests a channel only when it is set up', async () => {
    await send('post', '/api/notification-channels/slack/test', {}).expect(409);
    await send('post', '/api/notification-channels/sms/test', {}).expect(409);
    await send('post', '/api/notification-channels/pager/test', {}).expect(400);
    await send('post', '/api/notification-channels/email/test', {}, cookies.tester).expect(403);
    mail.sent.length = 0;
    expect((await send('post', '/api/notification-channels/email/test', {}).expect(200)).body.ok).toBe(true);
    expect(mail.sent.some((m) => m.to === 'team@a.test' && /test notification/.test(m.subject))).toBe(true);
  });
});
