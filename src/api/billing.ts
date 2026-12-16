import type { Express, NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { audit } from '../access/audit.js';
import { CAN_MANAGE } from '../access/roles.js';
import type { SessionUser } from '../auth/service.js';
import { ADDON_KINDS, ADDONS, ANNUAL_MONTHS, GST_PERCENT, METRIC_LABEL, METRICS, PLANS, planOf, planPrice } from '../billing/plans.js';
import type { BillingService } from '../billing/service.js';
import type { Db } from '../db/index.js';
import type { Role } from '../registry/service.js';
import { ConflictError } from '../registry/service.js';

type Need = (roles?: Role[]) => (req: Request, res: Response, next: NextFunction) => Promise<void>;
export interface BillingRouteDeps { db: Db; need: Need; me: (res: Response) => SessionUser; svc: BillingService }

const str = (n: number) => z.string().trim().max(n).default('');
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const inr = (n: number) => '₹' + n.toLocaleString('en-IN');
const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

export function registerBillingRoutes(app: Express, d: BillingRouteDeps): void {
  const { db, need, me, svc } = d;
  const t = (res: Response) => me(res).tenantId;
  const log = (req: Request, res: Response, action: string, target: string, detail: Record<string, unknown> = {}) => audit(db, t(res), me(res).email, action, target, detail, req.ip ?? '');
  const can = (res: Response) => CAN_MANAGE.includes(me(res).role);

  app.get('/api/billing/overview', need(), async (_req, res) => {
    const tid = t(res);
    const sub = await svc.ensure(tid);
    const [addons, limits, usage, cat, daily, monthly, byApp, parallelNow, invoices] = await Promise.all([svc.addons(tid), svc.limits(tid, sub), svc.usage(tid, sub.periodStart, sub.periodEnd), svc.byCategory(tid, sub.periodStart, sub.periodEnd), svc.daily(tid, sub.periodStart, sub.periodEnd), svc.monthly(tid), svc.byApp(tid, sub.periodStart, sub.periodEnd), svc.currentParallel(tid), can(res) ? svc.invoices(tid) : Promise.resolve([])]);
    const plan = planOf(sub.plan);
    const amount = svc.monthlyAmount(sub, addons);
    const meters = METRICS.map((m) => {
      const used = m === 'parallel' ? Math.max(usage.parallel, parallelNow) : usage[m];
      const limit = limits[m];
      return { key: m, label: METRIC_LABEL[m], used, limit, pct: limit ? Math.min(999, Math.round((used / limit) * 100)) : null, remaining: limit == null ? null : Math.max(0, limit - used) };
    });
    const cumulative: { day: string; n: number; total: number }[] = []; let run = 0;
    for (const x of daily) { run += x.n; cumulative.push({ day: x.day, n: x.n, total: run }); }
    res.json({
      can: { manage: can(res), billing: can(res) },
      subscription: { plan: sub.plan, planName: plan.name, status: sub.status, cycle: sub.cycle, periodStart: sub.periodStart.toISOString(), periodEnd: sub.periodEnd.toISOString(), nextBilling: sub.status === 'active' ? sub.periodEnd.toISOString() : null, trialEnds: sub.status === 'trial' ? sub.periodEnd.toISOString() : null,
        pendingPlan: sub.pendingPlan, pendingPlanName: sub.pendingPlan ? planOf(sub.pendingPlan).name : null, pendingCycle: sub.pendingCycle, monthlyAmount: amount.total, planAmount: amount.plan, addonAmount: amount.addons, alertsOn: sub.alertsOn, thresholds: sub.thresholds },
      meters, limits, usage: { ...usage, parallel: Math.max(usage.parallel, parallelNow) }, category: cat, trend: cumulative, monthly, byApp, addons: addons.map((a) => ({ ...a, label: ADDONS[a.kind].label, unitLabel: ADDONS[a.kind].unitLabel, monthly: ADDONS[a.kind].monthly * a.quantity })),
      plans: PLANS.map((p) => ({ key: p.key, name: p.name, tagline: p.tagline, monthly: p.monthly, annual: planPrice(p, 'annual'), limits: p.limits, features: p.features })),
      addonCatalog: ADDON_KINDS.map((k) => ({ kind: k, ...ADDONS[k] })), annualMonths: ANNUAL_MONTHS, gstPercent: GST_PERCENT,
      billing: can(res) ? sub.billing : undefined, paymentMethod: can(res) ? sub.paymentMethod : undefined,
      lastInvoice: invoices[0] ?? null, nextInvoice: sub.status === 'active' && amount.total != null ? { date: sub.periodEnd.toISOString(), subtotal: amount.total, gst: Math.round((amount.total * GST_PERCENT) / 100), total: amount.total + Math.round((amount.total * GST_PERCENT) / 100) } : null,
      gateway: false,
    });
  });

  app.get('/api/billing/users', need(), async (_req, res) => {
    const tid = t(res), sub = await svc.ensure(tid), lim = await svc.limits(tid, sub);
    const users = ((await db.query(`SELECT u.email, u.role, u.last_login_at, u.created_at, COALESCE((SELECT string_agg(tm.name, ', ' ORDER BY tm.name) FROM team_members m JOIN teams tm ON tm.id = m.team_id WHERE m.user_id = u.id), '') AS teams FROM users u WHERE u.tenant_id = $1 AND u.disabled_at IS NULL ORDER BY u.created_at`, [tid])).rows as any[])
      .map((u) => ({ email: u.email, role: u.role, lastLoginAt: u.last_login_at ? new Date(u.last_login_at).toISOString() : null, teams: u.teams }));
    const teams = ((await db.query(`SELECT t.name, count(u.id)::int AS n FROM teams t LEFT JOIN team_members m ON m.team_id = t.id LEFT JOIN users u ON u.id = m.user_id AND u.disabled_at IS NULL WHERE t.tenant_id = $1 GROUP BY t.id, t.name ORDER BY n DESC, t.name`, [tid])).rows as any[]).map((r) => ({ name: r.name, members: Number(r.n) }));
    const apps = Number(((await db.query(`SELECT count(*)::int AS n FROM applications WHERE tenant_id = $1 AND status <> 'archived'`, [tid])).rows[0] as any).n);
    res.json({ users, teams, limit: lim.users, appsUsed: apps, appsLimit: lim.apps, unassigned: users.filter((u) => !u.teams).length });
  });

  const planBody = z.object({ plan: z.enum(['starter', 'professional', 'business', 'enterprise']), cycle: z.enum(['monthly', 'annual']).default('monthly') }).strict();
  app.post('/api/billing/plan', need(CAN_MANAGE), async (req, res) => {
    const b = planBody.parse(req.body ?? {});
    const before = (await svc.ensure(t(res))).plan;
    const r = await svc.changePlan(t(res), b.plan, b.cycle, me(res).email);
    await log(req, res, 'subscription.plan_changed', b.plan, { from: before, cycle: b.cycle, applied: r.applied, effective: r.effective });
    res.json(r);
  });
  app.delete('/api/billing/plan/pending', need(CAN_MANAGE), async (req, res) => { await svc.cancelPending(t(res), me(res).email); await log(req, res, 'subscription.downgrade_cancelled', 'pending plan'); res.json({ ok: true }); });
  app.post('/api/billing/contact-sales', need(CAN_MANAGE), async (req, res) => {
    const b = z.object({ message: str(1000) }).strict().parse(req.body ?? {});
    await log(req, res, 'subscription.sales_contact', 'enterprise', { message: b.message });
    res.json({ recorded: true });
  });

  app.post('/api/billing/addons', need(CAN_MANAGE), async (req, res) => {
    const b = z.object({ kind: z.enum(ADDON_KINDS), quantity: z.number().int().min(1).max(20) }).strict().parse(req.body ?? {});
    await svc.addAddon(t(res), b.kind, b.quantity, me(res).email);
    await log(req, res, 'subscription.addon_added', b.kind, { quantity: b.quantity });
    res.status(201).json({ ok: true });
  });
  app.delete('/api/billing/addons/:id', need(CAN_MANAGE), async (req, res) => {
    await svc.removeAddon(t(res), z.string().uuid().parse(req.params.id));
    await log(req, res, 'subscription.addon_removed', req.params.id as string);
    res.json({ ok: true });
  });

  app.put('/api/billing/alerts', need(CAN_MANAGE), async (req, res) => {
    const b = z.object({ on: z.boolean(), thresholds: z.array(z.number().int().min(1).max(100)).min(1).max(5) }).strict().parse(req.body ?? {});
    await svc.saveAlerts(t(res), b.on, b.thresholds, me(res).email);
    await log(req, res, 'subscription.alerts_changed', 'usage alerts', { on: b.on, thresholds: b.thresholds });
    res.json({ ok: true });
  });

  // ---- billing records: only owners and admins ----
  app.get('/api/billing/invoices', need(CAN_MANAGE), async (_req, res) => { res.json({ invoices: await svc.invoices(t(res)) }); });
  app.get('/api/billing/invoices/:id/download', need(CAN_MANAGE), async (req, res) => {
    const i = await svc.getInvoice(t(res), z.string().uuid().parse(req.params.id));
    const b = i.billing;
    const company = (await db.query(`SELECT name FROM tenants WHERE id = $1`, [t(res)])).rows[0] as any;
    const rows = (i.items as { label: string; amount: number }[]).map((x) => `<tr><td>${esc(x.label)}</td><td class="r">${inr(x.amount)}</td></tr>`).join('');
    const day = (iso: string) => new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(i.number)}</title><style>body{font:14px system-ui,sans-serif;margin:40px;color:#111}h1{margin:0 0 4px}table{border-collapse:collapse;width:100%;margin-top:18px}td,th{padding:8px 6px;border-bottom:1px solid #ddd;text-align:left}.r{text-align:right}.tot td{font-weight:700;border-top:2px solid #111}.muted{color:#666}</style></head><body>
<h1>Tax invoice</h1><p class="muted">${esc(i.number)} · issued ${day(i.issuedAt)} · due ${day(i.dueAt)} · ${esc(i.status.toUpperCase())}</p>
<p><b>Billed to</b><br>${esc(b.company || company?.name || '')}<br>${esc(b.address || '')}${b.gstin ? '<br>GSTIN: ' + esc(b.gstin) : ''}${b.email ? '<br>' + esc(b.email) : ''}</p>
<p class="muted">Service period ${day(i.periodStart)} to ${day(i.periodEnd)} · ${esc(planOf(i.plan).name)} plan</p>
<table><tr><th>Description</th><th class="r">Amount</th></tr>${rows}<tr><td class="r">Subtotal</td><td class="r">${inr(i.subtotal)}</td></tr><tr><td class="r">GST (${GST_PERCENT}%)</td><td class="r">${inr(i.gst)}</td></tr><tr class="tot"><td class="r">Total</td><td class="r">${inr(i.total)}</td></tr></table>
${i.paidAt ? `<p class="muted">Paid ${day(i.paidAt)}${i.paymentRef ? ' · reference ' + esc(i.paymentRef) : ''}</p>` : ''}</body></html>`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${i.number}.html"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(html);
  });
  app.post('/api/billing/invoices/:id/payment', need(CAN_MANAGE), async (req, res) => {
    const b = z.object({ reference: z.string().trim().min(3).max(80) }).strict().parse(req.body ?? {});
    await svc.recordPayment(t(res), z.string().uuid().parse(req.params.id), b.reference, me(res).email);
    await log(req, res, 'invoice.payment_recorded', req.params.id as string, { reference: b.reference });
    res.json({ ok: true });
  });

  app.put('/api/billing/details', need(CAN_MANAGE), async (req, res) => {
    const b = z.object({ company: str(120), address: str(300), gstin: str(15), email: z.string().trim().max(200).default('').refine((v) => !v || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v), 'Enter a valid billing email.'), phone: str(30) }).strict().parse(req.body ?? {});
    if (b.gstin && !GSTIN.test(b.gstin.toUpperCase())) throw new ConflictError('That GSTIN is not valid. It has 15 characters, for example 07ABCDE1234F1Z5.');
    await svc.saveBilling(t(res), { ...b, gstin: b.gstin.toUpperCase() }, me(res).email);
    await log(req, res, 'billing.details_changed', 'billing details');
    res.json({ ok: true });
  });
  /** Only a label is kept. Card numbers are never typed here: cards need a payment gateway, which is not connected. */
  app.put('/api/billing/payment-method', need(CAN_MANAGE), async (req, res) => {
    const b = z.object({ kind: z.enum(['bank_transfer', 'upi', 'cheque']), note: str(120) }).strict().parse(req.body ?? {});
    if (/\d{12,}/.test(b.note.replace(/[\s-]/g, ''))) throw new ConflictError('Do not type account or card numbers here. Use a short note such as "NEFT from HDFC current account".');
    await svc.savePaymentMethod(t(res), b, me(res).email);
    await log(req, res, 'billing.payment_method_changed', b.kind);
    res.json({ ok: true });
  });
}
