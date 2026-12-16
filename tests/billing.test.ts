import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDashboard } from '../src/api/dashboard.js';
import { AuthService } from '../src/auth/service.js';
import { MemoryMailer } from '../src/auth/mailer.js';
import { BillingService } from '../src/billing/service.js';
import type { Db } from '../src/db/index.js';
import { NotificationService } from '../src/notify/service.js';
import { TenantRegistry, type Role } from '../src/registry/service.js';
import { Alerter } from '../src/run/alerts.js';
import { ScenarioStore } from '../src/scenarios/store.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

const HOST = '127.0.0.1:4200';
const PW = 'correct horse battery';
const n = Math.random().toString(36).slice(2, 8);

describe('subscription and usage', () => {
  let db: Db, dash: ReturnType<typeof createDashboard>, svc: BillingService, now = new Date('2026-12-16T06:00:00Z');
  let tenantId = '', otherTenant = '', appId = '';
  const cookies: Record<string, string> = {};
  let other = '';
  const mail = new MemoryMailer();
  const get = (url: string, as = cookies.owner!) => request(dash).get(url).set('Host', HOST).set('Cookie', as);
  const send = (m: 'post' | 'put' | 'delete', url: string, body: unknown = {}, as = cookies.owner!) => request(dash)[m](url).set('Host', HOST).set('Cookie', as).set('X-QA-Dashboard', '1').send(body as object);
  const rows = async (sql: string, a: unknown[] = []) => (await db.query(sql, a)).rows as any[];
  const results = async (count: number, at: Date, status = 'pass') => {
    const run = (await rows(`INSERT INTO runs (tenant_id, application_id, status, created_at) VALUES ($1,$2,'completed',$3) RETURNING id`, [tenantId, appId, at.toISOString()]))[0].id;
    await db.query(`INSERT INTO run_results (tenant_id, run_id, scenario_external_id, status, created_at) SELECT $1, $2, 'T-' || g, $4, $3 FROM generate_series(1, $5) g`, [tenantId, run, at.toISOString(), status, count]);
  };

  beforeAll(async () => {
    db = await freshDb();
    const vault = testVault();
    const t = await twoTenants(db);
    tenantId = t.a.tenantId; otherTenant = t.b.tenantId;
    appId = (await new TenantRegistry(db, vault, tenantId).createApplication({ name: 'Finance OS', baseUrl: 'https://staging.finance.example.com', environment: 'staging', code: 'FINANCEOS' })).id;
    await new ScenarioStore(db, tenantId).importScenarios(appId, [{ id: 'T-1', section: 'S', title: 'one', steps: 'x', expected: 'y', dependsOn: [], sourceHash: 'h' }]);
    await db.query(`UPDATE scenarios SET test_type = 'api' WHERE external_id = 'T-1'`);
    const notifier = new NotificationService({ db, alerter: new Alerter({ db, mailer: mail, publicUrl: 'https://qa.example.com', vault }), publicUrl: 'https://qa.example.com', now: () => now });
    svc = new BillingService(db, { notifier, now: () => now });
    const auth = new AuthService(db, mail, { publicUrl: `http://${HOST}`, allowRegistration: false });
    dash = createDashboard({ db, vault, auth, startRun: async () => { throw new Error('unused'); }, allowedHosts: [HOST], rateLimitScale: 100, notifier, billing: svc, publicUrl: 'https://qa.example.com' });
    for (const role of ['owner', 'admin', 'qa_manager', 'viewer'] as Role[]) {
      const email = `bl-${role}-${n}@a.test`;
      await t.admin.addUser(tenantId, email, role);
      await auth.setPasswordByEmail(email, PW);
      cookies[role] = String((await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email, password: PW }).expect(200)).headers['set-cookie']![0]).split(';')[0]!;
    }
    const oe = `bl-other-${n}@b.test`;
    await t.admin.addUser(otherTenant, oe, 'owner');
    await auth.setPasswordByEmail(oe, PW);
    other = String((await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email: oe, password: PW })).headers['set-cookie']![0]).split(';')[0]!;
  });
  afterAll(async () => { await db.close(); });

  it('starts a 30-day Professional trial that charges nothing', async () => {
    const o = (await get('/api/billing/overview').expect(200)).body;
    expect(o.subscription).toMatchObject({ plan: 'professional', status: 'trial', cycle: 'monthly', nextBilling: null });
    expect(new Date(o.subscription.trialEnds).getTime()).toBeGreaterThan(Date.now() + 25 * 86_400_000 - 1);
    expect(o.limits).toMatchObject({ executions: 10000, ai: 500, parallel: 4, apps: 50, users: 50 });
    expect(o.meters.map((m: any) => m.key)).toEqual(['executions', 'ai', 'parallel', 'apps', 'users']);
    expect(o.gateway).toBe(false);
    expect(await rows(`SELECT 1 FROM invoices WHERE tenant_id = $1`, [tenantId])).toHaveLength(0);
  });

  it('shows records only to owners and admins', async () => {
    expect((await get('/api/billing/overview', cookies.viewer).expect(200)).body).toMatchObject({ can: { manage: false }, lastInvoice: null });
    expect((await get('/api/billing/overview', cookies.viewer)).body.billing).toBeUndefined();
    await get('/api/billing/invoices', cookies.viewer).expect(403);
    await get('/api/billing/invoices', cookies.qa_manager).expect(403);
    await send('post', '/api/billing/plan', { plan: 'business' }, cookies.qa_manager).expect(403);
    await send('post', '/api/billing/addons', { kind: 'users', quantity: 1 }, cookies.viewer).expect(403);
    await send('put', '/api/billing/details', { company: 'X' }, cookies.viewer).expect(403);
    await get('/api/billing/invoices', cookies.admin).expect(200);
  });

  it('meters executions by use, split by test type, and ignores runs that did not execute', async () => {
    await results(30, new Date(now.getTime() + 3600_000));
    await results(5, new Date(now.getTime() + 7200_000), 'not_run');
    await results(4, new Date(now.getTime() - 40 * 86_400_000));
    const o = (await get('/api/billing/overview').expect(200)).body;
    expect(o.usage.executions).toBe(30);
    expect(o.meters[0]).toMatchObject({ used: 30, limit: 10000, remaining: 9970 });
    expect(o.category.api).toBe(1);
    expect(o.category.functional + o.category.api + o.category.other).toBe(30);
    expect(o.trend.at(-1).total).toBe(30);
    expect(o.usage.apps).toBe(1);
    expect(o.usage.users).toBe(Number((await rows(`SELECT count(*)::int AS n FROM users WHERE tenant_id = $1`, [tenantId]))[0].n));
    expect(o.byApp[0]).toMatchObject({ name: 'Finance OS', executions: 30 });
    expect((await get('/api/billing/overview', other).expect(200)).body.usage.executions).toBe(0);
  });

  it('adds and removes add-ons, which change the limits', async () => {
    await send('post', '/api/billing/addons', { kind: 'executions', quantity: 0 }).expect(400);
    await send('post', '/api/billing/addons', { kind: 'bogus', quantity: 1 }).expect(400);
    await send('post', '/api/billing/addons', { kind: 'executions', quantity: 2 }).expect(201);
    let o = (await get('/api/billing/overview').expect(200)).body;
    expect(o.limits.executions).toBe(20000);
    expect(o.subscription.addonAmount).toBe(2 * 2999);
    await send('delete', `/api/billing/addons/${o.addons[0].id}`, {}, other).expect(404);
    await send('delete', `/api/billing/addons/${o.addons[0].id}`).expect(200);
    o = (await get('/api/billing/overview').expect(200)).body;
    expect(o.limits.executions).toBe(10000);
    expect(o.addons).toHaveLength(0);
  });

  it('upgrades at once, schedules downgrades, and refuses ones the workspace has outgrown', async () => {
    await send('post', '/api/billing/plan', { plan: 'enterprise' }).expect(409);
    await send('post', '/api/billing/plan', { plan: 'gold' }).expect(400);
    const up = (await send('post', '/api/billing/plan', { plan: 'starter', cycle: 'monthly' }).expect(200)).body;
    expect(up.applied).toBe(true); // a trial turns into a paid plan straight away
    expect((await get('/api/billing/overview')).body.subscription).toMatchObject({ plan: 'starter', status: 'active' });
    await send('post', '/api/billing/plan', { plan: 'starter' }).expect(409);
    const biz = (await send('post', '/api/billing/plan', { plan: 'business' }).expect(200)).body;
    expect(biz.applied).toBe(true);
    const down = (await send('post', '/api/billing/plan', { plan: 'professional' }).expect(200)).body;
    expect(down.applied).toBe(false);
    expect((await get('/api/billing/overview')).body.subscription).toMatchObject({ plan: 'business', pendingPlan: 'professional', pendingPlanName: 'Professional' });
    await send('delete', '/api/billing/plan/pending').expect(200);
    expect((await get('/api/billing/overview')).body.subscription.pendingPlan).toBeNull();
    // 11 users do not fit in Starter (10)
    for (let i = 0; i < 8; i++) await db.query(`INSERT INTO users (tenant_id, email, role) VALUES ($1,$2,'tester')`, [tenantId, `extra${i}-${n}@a.test`]);
    const r = await send('post', '/api/billing/plan', { plan: 'starter' }).expect(409);
    expect(r.body.error).toMatch(/\d+ users \(Starter allows 10\)/);
    await db.query(`DELETE FROM users WHERE email LIKE $1`, [`extra%-${n}@a.test`]);
    await send('post', '/api/billing/plan', { plan: 'professional' }, other).expect(200); // other workspace is separate
    expect((await get('/api/billing/overview')).body.subscription.plan).toBe('business');
    const log = (await rows(`SELECT action FROM audit_events WHERE tenant_id = $1`, [tenantId])).map((x) => x.action);
    expect(log).toEqual(expect.arrayContaining(['subscription.plan_changed', 'subscription.addon_added', 'subscription.downgrade_cancelled']));
  });

  it('rolls a period over: one invoice with GST, then the planned downgrade', async () => {
    await send('post', '/api/billing/plan', { plan: 'professional' }).expect(200); // pending
    await send('post', '/api/billing/addons', { kind: 'users', quantity: 1 }).expect(201);
    await send('put', '/api/billing/details', { company: 'Acme <Pvt> Ltd', address: '1 Road, Delhi', gstin: '07abcde1234f1z5', email: 'acc@acme.test', phone: '' }).expect(200);
    const sub0 = (await get('/api/billing/overview')).body.subscription;
    now = new Date(new Date(sub0.periodEnd).getTime() + 3600_000);
    expect(await svc.rollover()).toBeGreaterThanOrEqual(1);
    expect(await svc.rollover()).toBe(0);
    const inv = (await get('/api/billing/invoices').expect(200)).body.invoices;
    expect(inv).toHaveLength(1);
    expect(inv[0]).toMatchObject({ plan: 'business', subtotal: 39999 + 999, gst: Math.round((39999 + 999) * 0.18), status: 'due' });
    expect(inv[0].total).toBe(inv[0].subtotal + inv[0].gst);
    expect(inv[0].number).toBe('INV-2027-0001');
    const o = (await get('/api/billing/overview')).body;
    expect(o.subscription).toMatchObject({ plan: 'professional', pendingPlan: null });
    expect(o.lastInvoice.number).toBe('INV-2027-0001');
    expect(o.nextInvoice.total).toBeGreaterThan(0);
    expect(new Date(o.subscription.periodStart).getTime()).toBe(new Date(sub0.periodEnd).getTime());
    expect((await get('/api/billing/invoices', other).expect(200)).body.invoices.every((x: any) => x.id !== inv[0].id)).toBe(true);
  });

  it('downloads an invoice as an escaped attachment and records payment once', async () => {
    const id = (await get('/api/billing/invoices')).body.invoices[0].id;
    await get(`/api/billing/invoices/${id}/download`, cookies.viewer).expect(403);
    await get(`/api/billing/invoices/${id}/download`, other).expect(404);
    const d = await get(`/api/billing/invoices/${id}/download`).expect(200);
    expect(d.headers['content-disposition']).toMatch(/^attachment; filename="INV-2027-0001\.html"/);
    expect(d.headers['x-content-type-options']).toBe('nosniff');
    expect(d.text).toContain('Acme &lt;Pvt&gt; Ltd');
    expect(d.text).not.toContain('<Pvt>');
    expect(d.text).toContain('07ABCDE1234F1Z5');
    await send('post', `/api/billing/invoices/${id}/payment`, { reference: 'x' }).expect(400);
    await send('post', `/api/billing/invoices/${id}/payment`, { reference: 'NEFT-123456' }, cookies.qa_manager).expect(403);
    await send('post', `/api/billing/invoices/${id}/payment`, { reference: 'NEFT-123456' }, other).expect(404);
    await send('post', `/api/billing/invoices/${id}/payment`, { reference: 'NEFT-123456' }).expect(200);
    await send('post', `/api/billing/invoices/${id}/payment`, { reference: 'NEFT-123456' }).expect(409);
    expect((await get('/api/billing/invoices')).body.invoices[0]).toMatchObject({ status: 'paid', paymentRef: 'NEFT-123456' });
  });

  it('checks billing details and never keeps card or account numbers', async () => {
    await send('put', '/api/billing/details', { company: 'A', gstin: '123' }).expect(409);
    await send('put', '/api/billing/details', { company: 'A', email: 'nope' }).expect(400);
    await send('put', '/api/billing/payment-method', { kind: 'card', note: '' }).expect(400);
    await send('put', '/api/billing/payment-method', { kind: 'bank_transfer', note: 'acct 123456789012345' }).expect(409);
    await send('put', '/api/billing/payment-method', { kind: 'upi', note: 'accounts UPI handle' }).expect(200);
    expect((await get('/api/billing/overview')).body.paymentMethod).toMatchObject({ kind: 'upi' });
  });

  it('expires a trial that was never upgraded', async () => {
    await send('post', '/api/billing/plan', { plan: 'starter' }, other).expect(200);
    await db.query(`DELETE FROM invoices WHERE tenant_id = $1`, [otherTenant]);
    await db.query(`DELETE FROM subscriptions WHERE tenant_id = $1`, [otherTenant]);
    await svc.ensure(otherTenant);
    now = new Date(now.getTime() + 40 * 86_400_000);
    await svc.rollover();
    expect((await get('/api/billing/overview', other)).body.subscription.status).toBe('expired');
    expect(await rows(`SELECT 1 FROM invoices WHERE tenant_id = $1`, [otherTenant])).toHaveLength(0);
  });

  it('warns the owners once when use crosses a threshold', async () => {
    mail.sent.length = 0;
    const sub = (await get('/api/billing/overview')).body.subscription;
    const start = new Date(sub.periodStart);
    await results(8500, new Date(start.getTime() + 3600_000));
    now = new Date(start.getTime() + 2 * 3600_000);
    expect(await svc.checkAlerts()).toBeGreaterThan(0);
    now = new Date(now.getTime() + 20 * 60_000); await (svc as any).o.notifier.flush();
    const f = await rows(`SELECT title, level FROM notifications WHERE tenant_id = $1 AND kind = 'usage_threshold'`, [tenantId]);
    expect(f.some((x) => /Test executions at 80%/.test(x.title))).toBe(true);
    expect(mail.sent.some((m) => /Test executions at 80%/.test(m.subject))).toBe(true);
    expect(await svc.checkAlerts()).toBe(0);
    await send('put', '/api/billing/alerts', { on: false, thresholds: [80] }).expect(200);
    await results(2000, new Date(start.getTime() + 7200_000));
    expect(await svc.checkAlerts()).toBe(0);
    await send('put', '/api/billing/alerts', { on: true, thresholds: [] }).expect(400);
  });

  it('lists licences with teams', async () => {
    const u = (await get('/api/billing/users').expect(200)).body;
    expect(u.users.length).toBe(Number((await rows(`SELECT count(*)::int AS n FROM users WHERE tenant_id = $1`, [tenantId]))[0].n));
    expect(u.limit).toBe(50 + 5);
    expect(u.appsUsed).toBe(1);
  });
});
