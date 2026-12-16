import type { Db } from '../db/index.js';
import { ConflictError, NotFoundError } from '../registry/service.js';
import type { NotificationService } from '../notify/service.js';
import { ADDON_KINDS, ADDONS, ANNUAL_MONTHS, gstOn, METRIC_LABEL, METRICS, PLAN_KEYS, PLANS, planOf, planPrice, type AddonKind, type Limits, type Metric, type PlanKey } from './plans.js';

export type Cycle = 'monthly' | 'annual';
export interface Sub { plan: PlanKey; status: 'trial' | 'active' | 'expired' | 'cancelled'; cycle: Cycle; periodStart: Date; periodEnd: Date; pendingPlan: PlanKey | null; pendingCycle: Cycle | null; alertsOn: boolean; thresholds: number[]; paymentMethod: Record<string, string>; billing: Record<string, string> }

const addMonths = (d: Date, n: number) => { const x = new Date(d); const day = x.getUTCDate(); x.setUTCDate(1); x.setUTCMonth(x.getUTCMonth() + n); const last = new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth() + 1, 0)).getUTCDate(); x.setUTCDate(Math.min(day, last)); return x; };
const TRIAL_DAYS = 30;

export class BillingService {
  private timer?: NodeJS.Timeout;
  constructor(private readonly db: Db, private readonly o: { notifier?: NotificationService; now?: () => Date } = {}) {}
  private now() { return this.o.now ? this.o.now() : new Date(); }
  start(): void { if (this.timer) return; this.timer = setInterval(() => void this.tick(), 10 * 60_000); this.timer.unref?.(); }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  /** A workspace with no subscription yet starts a 30-day Professional trial. Nothing is charged. */
  async ensure(t: string): Promise<Sub> {
    const now = this.now();
    await this.db.query(`INSERT INTO subscriptions (tenant_id, plan, status, cycle, period_start, period_end) VALUES ($1,'professional','trial','monthly',$2,$3) ON CONFLICT DO NOTHING`, [t, now.toISOString(), new Date(now.getTime() + TRIAL_DAYS * 86_400_000).toISOString()]);
    const r = (await this.db.query(`SELECT * FROM subscriptions WHERE tenant_id = $1`, [t])).rows[0] as any;
    return this.row(r);
  }
  private row(r: any): Sub {
    return { plan: r.plan, status: r.status, cycle: r.cycle, periodStart: new Date(r.period_start), periodEnd: new Date(r.period_end), pendingPlan: r.pending_plan, pendingCycle: r.pending_cycle, alertsOn: r.alerts_on, thresholds: r.thresholds ?? [80, 90, 100], paymentMethod: r.payment_method ?? {}, billing: r.billing ?? {} };
  }

  async addons(t: string) {
    return ((await this.db.query(`SELECT id, kind, quantity, added_by, created_at FROM subscription_addons WHERE tenant_id = $1 AND removed_at IS NULL ORDER BY created_at`, [t])).rows as any[]).map((r) => ({ id: r.id, kind: r.kind as AddonKind, quantity: Number(r.quantity), addedBy: r.added_by, at: new Date(r.created_at).toISOString() }));
  }
  /** What the plan allows plus what add-ons add. null means no limit. */
  async limits(t: string, sub?: Sub): Promise<Limits> {
    const s = sub ?? (await this.ensure(t));
    const base = { ...planOf(s.plan).limits };
    for (const a of await this.addons(t)) { const l = ADDONS[a.kind].limit; if (base[l] != null) base[l] = (base[l] as number) + ADDONS[a.kind].unit * a.quantity; }
    return base;
  }

  /** Metered use in a billing period. Executions are test cases that ran; AI generations are tests written by AI. */
  async usage(t: string, start: Date, end: Date) {
    const a = [t, start.toISOString(), end.toISOString()];
    const q = async (sql: string, args: unknown[] = a) => Number(((await this.db.query(sql, args)).rows[0] as any).n);
    const executions = await q(`SELECT count(*)::int AS n FROM run_results WHERE tenant_id = $1 AND created_at >= $2 AND created_at < $3 AND status <> 'not_run'`);
    const ai = await q(`SELECT count(*)::int AS n FROM compiled_tests WHERE tenant_id = $1 AND created_at >= $2 AND created_at < $3`);
    const apps = await q(`SELECT count(*)::int AS n FROM applications WHERE tenant_id = $1 AND status <> 'archived'`, [t]);
    const users = await q(`SELECT count(*)::int AS n FROM users WHERE tenant_id = $1 AND disabled_at IS NULL`, [t]);
    const peak = await q(`SELECT COALESCE(max(c), 0)::int AS n FROM (SELECT count(*) AS c FROM schedule_runs WHERE tenant_id = $1 AND started_at >= $2 AND started_at < $3 AND started_at IS NOT NULL GROUP BY date_trunc('minute', started_at)) x`, a).catch(() => 0);
    return { executions, ai, parallel: Math.max(peak, 0), apps, users };
  }
  async currentParallel(t: string): Promise<number> {
    const r = (await this.db.query(`SELECT settings->'execution'->>'parallel' AS p FROM org_settings WHERE tenant_id = $1`, [t]).catch(() => ({ rows: [] }))).rows[0] as any;
    return Math.max(1, Number(r?.p ?? 1) || 1);
  }

  async byCategory(t: string, start: Date, end: Date) {
    const rows = (await this.db.query(
      `SELECT COALESCE(s.test_type, 'other') AS k, count(*)::int AS n FROM run_results rr JOIN runs r ON r.id = rr.run_id
         LEFT JOIN scenarios s ON s.application_id = r.application_id AND s.external_id = rr.scenario_external_id
        WHERE rr.tenant_id = $1 AND rr.created_at >= $2 AND rr.created_at < $3 AND rr.status <> 'not_run' GROUP BY 1`, [t, start.toISOString(), end.toISOString()])).rows as any[];
    const m: Record<string, number> = { functional: 0, regression: 0, api: 0, ui: 0, other: 0 };
    for (const r of rows) { const k = ['functional', 'regression', 'api', 'ui'].includes(r.k) ? (r.k as string) : 'other'; m[k] = (m[k] ?? 0) + Number(r.n); }
    return m;
  }
  async daily(t: string, start: Date, end: Date) {
    const rows = (await this.db.query(`SELECT to_char(date_trunc('day', rr.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS d, count(*)::int AS n FROM run_results rr WHERE rr.tenant_id = $1 AND rr.created_at >= $2 AND rr.created_at < $3 AND rr.status <> 'not_run' GROUP BY 1 ORDER BY 1`, [t, start.toISOString(), end.toISOString()])).rows as any[];
    return rows.map((r) => ({ day: r.d as string, n: Number(r.n) }));
  }
  async monthly(t: string, months = 6) {
    const now = this.now();
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1));
    const rows = (await this.db.query(`SELECT to_char(date_trunc('month', rr.created_at AT TIME ZONE 'UTC'), 'YYYY-MM') AS m, count(*)::int AS n FROM run_results rr WHERE rr.tenant_id = $1 AND rr.created_at >= $2 AND rr.status <> 'not_run' GROUP BY 1`, [t, from.toISOString()])).rows as any[];
    const by = new Map(rows.map((r) => [r.m as string, Number(r.n)]));
    return Array.from({ length: months }, (_, i) => { const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + i, 1)); const k = d.toISOString().slice(0, 7); return { month: k, n: by.get(k) ?? 0 }; });
  }
  async byApp(t: string, start: Date, end: Date) {
    return ((await this.db.query(`SELECT a.id, a.name, count(*)::int AS n FROM run_results rr JOIN runs r ON r.id = rr.run_id JOIN applications a ON a.id = r.application_id WHERE rr.tenant_id = $1 AND rr.created_at >= $2 AND rr.created_at < $3 AND rr.status <> 'not_run' GROUP BY a.id, a.name ORDER BY n DESC LIMIT 12`, [t, start.toISOString(), end.toISOString()])).rows as any[]).map((r) => ({ id: r.id, name: r.name, executions: Number(r.n) }));
  }

  monthlyAmount(sub: Sub, addons: { kind: AddonKind; quantity: number }[]): { plan: number | null; addons: number; total: number | null } {
    const plan = planPrice(planOf(sub.plan), sub.cycle);
    const add = addons.reduce((n, a) => n + ADDONS[a.kind].monthly * a.quantity, 0) * (sub.cycle === 'annual' ? ANNUAL_MONTHS : 1);
    return { plan, addons: add, total: plan == null ? null : plan + add };
  }

  /** Plan change. Upgrades apply now; downgrades wait for the end of the period and are refused if usage is already above the new limits. */
  async changePlan(t: string, plan: PlanKey, cycle: Cycle, by: string): Promise<{ applied: boolean; effective: string }> {
    if (plan === 'enterprise') throw new ConflictError('Enterprise is arranged with sales. Use "Contact sales".');
    const sub = await this.ensure(t);
    const cur = PLAN_KEYS.indexOf(sub.plan), nxt = PLAN_KEYS.indexOf(plan);
    if (plan === sub.plan && cycle === sub.cycle && !sub.pendingPlan && sub.status === 'active') throw new ConflictError('That is already your plan.');
    const target = planOf(plan).limits;
    const u = await this.usage(t, sub.periodStart, sub.periodEnd);
    const over = (['apps', 'users'] as const).filter((m) => target[m] != null && u[m] > (target[m] as number));
    if (nxt < cur && over.length) throw new ConflictError(`You have ${over.map((m) => `${u[m]} ${m === 'apps' ? 'applications' : 'users'} (${planOf(plan).name} allows ${target[m]})`).join(' and ')}. Archive applications or disable users first.`);
    const upgrade = nxt > cur || sub.status === 'trial' || sub.status === 'expired' || (nxt === cur && cycle !== sub.cycle);
    if (upgrade) {
      const now = this.now();
      const fresh = sub.status !== 'active';
      await this.db.query(`UPDATE subscriptions SET plan = $2, cycle = $3, status = 'active', pending_plan = NULL, pending_cycle = NULL, period_start = CASE WHEN $4 THEN $5::timestamptz ELSE period_start END, period_end = CASE WHEN $4 THEN $6::timestamptz ELSE period_end END, updated_by = $7, updated_at = now() WHERE tenant_id = $1`,
        [t, plan, cycle, fresh, now.toISOString(), addMonths(now, cycle === 'annual' ? 12 : 1).toISOString(), by]);
      return { applied: true, effective: now.toISOString() };
    }
    await this.db.query(`UPDATE subscriptions SET pending_plan = $2, pending_cycle = $3, updated_by = $4, updated_at = now() WHERE tenant_id = $1`, [t, plan, cycle, by]);
    return { applied: false, effective: sub.periodEnd.toISOString() };
  }
  async cancelPending(t: string, by: string): Promise<void> { await this.db.query(`UPDATE subscriptions SET pending_plan = NULL, pending_cycle = NULL, updated_by = $2, updated_at = now() WHERE tenant_id = $1`, [t, by]); }

  async addAddon(t: string, kind: AddonKind, quantity: number, by: string): Promise<void> {
    const sub = await this.ensure(t);
    if (sub.plan === 'enterprise') throw new ConflictError('Enterprise limits are set by contract.');
    const cur = (await this.addons(t)).filter((a) => a.kind === kind).reduce((n, a) => n + a.quantity, 0);
    if (cur + quantity > 100) throw new ConflictError('That is more of this add-on than can be added online. Contact sales.');
    await this.db.query(`INSERT INTO subscription_addons (tenant_id, kind, quantity, added_by) VALUES ($1,$2,$3,$4)`, [t, kind, quantity, by]);
  }
  async removeAddon(t: string, id: string): Promise<void> {
    const a = (await this.db.query(`SELECT kind, quantity FROM subscription_addons WHERE tenant_id = $1 AND id = $2 AND removed_at IS NULL`, [t, id])).rows[0] as any;
    if (!a) throw new NotFoundError('Add-on not found.');
    const sub = await this.ensure(t);
    const lim = await this.limits(t, sub);
    const l = ADDONS[a.kind as AddonKind].limit;
    const after = lim[l] == null ? null : (lim[l] as number) - ADDONS[a.kind as AddonKind].unit * Number(a.quantity);
    const u = await this.usage(t, sub.periodStart, sub.periodEnd);
    if (after != null && (l === 'apps' || l === 'users') && u[l] > after) throw new ConflictError(`Removing it would leave ${after} ${l}, and you use ${u[l]}.`);
    await this.db.query(`UPDATE subscription_addons SET removed_at = now() WHERE id = $1`, [id]);
  }

  // ---- billing details, payment method, alert settings ----
  async saveBilling(t: string, b: Record<string, string>, by: string): Promise<void> {
    await this.ensure(t);
    await this.db.query(`UPDATE subscriptions SET billing = $2, updated_by = $3, updated_at = now() WHERE tenant_id = $1`, [t, JSON.stringify(b), by]);
  }
  async savePaymentMethod(t: string, m: Record<string, string>, by: string): Promise<void> {
    await this.ensure(t);
    await this.db.query(`UPDATE subscriptions SET payment_method = $2, updated_by = $3, updated_at = now() WHERE tenant_id = $1`, [t, JSON.stringify(m), by]);
  }
  async saveAlerts(t: string, on: boolean, thresholds: number[], by: string): Promise<void> {
    await this.ensure(t);
    await this.db.query(`UPDATE subscriptions SET alerts_on = $2, thresholds = $3, updated_by = $4, updated_at = now() WHERE tenant_id = $1`, [t, on, JSON.stringify([...new Set(thresholds)].sort((a, b) => a - b)), by]);
  }

  // ---- invoices ----
  async invoices(t: string) {
    return ((await this.db.query(`SELECT * FROM invoices WHERE tenant_id = $1 ORDER BY issued_at DESC, number DESC`, [t])).rows as any[]).map((r) => this.inv(r));
  }
  inv(r: any) {
    const overdue = r.status === 'due' && new Date(r.due_at).getTime() < this.now().getTime();
    return { id: r.id, number: `INV-${new Date(r.issued_at).getUTCFullYear()}-${String(r.number).padStart(4, '0')}`, periodStart: new Date(r.period_start).toISOString(), periodEnd: new Date(r.period_end).toISOString(), plan: r.plan, items: r.items, subtotal: Number(r.subtotal), gst: Number(r.gst), total: Number(r.total), status: overdue ? 'overdue' : r.status as string, issuedAt: new Date(r.issued_at).toISOString(), dueAt: new Date(r.due_at).toISOString(), paidAt: r.paid_at ? new Date(r.paid_at).toISOString() : null, paymentRef: r.payment_ref as string };
  }
  async getInvoice(t: string, id: string) {
    const r = (await this.db.query(`SELECT * FROM invoices WHERE tenant_id = $1 AND id = $2`, [t, id])).rows[0] as any;
    if (!r) throw new NotFoundError('Invoice not found.');
    return { ...this.inv(r), billing: (r.billing ?? {}) as Record<string, string> };
  }
  async recordPayment(t: string, id: string, ref: string, by: string): Promise<void> {
    const r = (await this.db.query(`UPDATE invoices SET status = 'paid', paid_at = now(), payment_ref = $3 WHERE tenant_id = $1 AND id = $2 AND status = 'due' RETURNING id`, [t, id, ref])).rows[0];
    if (!r) { await this.getInvoice(t, id); throw new ConflictError('Only an unpaid invoice can be marked paid.'); }
  }
  /** Writes the invoice for a finished period. One per period. */
  private async invoice(t: string, sub: Sub, addons: { kind: AddonKind; quantity: number }[]): Promise<void> {
    const plan = planOf(sub.plan);
    const amt = this.monthlyAmount(sub, addons);
    if (amt.plan == null) return;
    const mult = sub.cycle === 'annual' ? ANNUAL_MONTHS : 1;
    const items = [{ label: `${plan.name} plan (${sub.cycle})`, amount: amt.plan }, ...addons.map((a) => ({ label: `${ADDONS[a.kind].label}: ${a.quantity} × ${ADDONS[a.kind].unitLabel}`, amount: ADDONS[a.kind].monthly * a.quantity * mult }))];
    const subtotal = amt.total!, gst = gstOn(subtotal);
    const num = Number(((await this.db.query(`SELECT COALESCE(max(number), 0) + 1 AS n FROM invoices WHERE tenant_id = $1`, [t])).rows[0] as any).n);
    await this.db.query(`INSERT INTO invoices (tenant_id, number, period_start, period_end, plan, items, subtotal, gst, total, billing, issued_at, due_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
      [t, num, sub.periodStart.toISOString(), sub.periodEnd.toISOString(), sub.plan, JSON.stringify(items), subtotal, gst, subtotal + gst, JSON.stringify(sub.billing), this.now().toISOString(), new Date(this.now().getTime() + 7 * 86_400_000).toISOString()]);
  }

  /** Rolls periods over: invoices, pending plan changes, expired trials. */
  async rollover(): Promise<number> {
    const due = (await this.db.query(`SELECT tenant_id FROM subscriptions WHERE period_end <= $1 AND status IN ('trial','active')`, [this.now().toISOString()])).rows as any[];
    for (const d of due) {
      const t = d.tenant_id as string;
      const sub = await this.ensure(t);
      if (sub.status === 'trial') { await this.db.query(`UPDATE subscriptions SET status = 'expired', updated_at = now() WHERE tenant_id = $1 AND status = 'trial'`, [t]); continue; }
      await this.invoice(t, sub, await this.addons(t));
      const plan = sub.pendingPlan ?? sub.plan, cycle = sub.pendingCycle ?? sub.cycle;
      const start = sub.periodEnd;
      await this.db.query(`UPDATE subscriptions SET plan = $2, cycle = $3, pending_plan = NULL, pending_cycle = NULL, period_start = $4, period_end = $5, updated_at = now() WHERE tenant_id = $1 AND period_end = $6`,
        [t, plan, cycle, start.toISOString(), addMonths(start, cycle === 'annual' ? 12 : 1).toISOString(), sub.periodEnd.toISOString()]);
    }
    return due.length;
  }

  /** Tells the owners when use crosses a threshold, once per period and threshold. */
  async checkAlerts(): Promise<number> {
    if (!this.o.notifier) return 0;
    let sent = 0;
    const subs = (await this.db.query(`SELECT tenant_id FROM subscriptions WHERE alerts_on AND status IN ('trial','active')`)).rows as any[];
    for (const s of subs) {
      const t = s.tenant_id as string;
      const sub = await this.ensure(t), lim = await this.limits(t, sub), u = await this.usage(t, sub.periodStart, sub.periodEnd);
      const emails = ((await this.db.query(`SELECT email FROM users WHERE tenant_id = $1 AND role IN ('owner','admin') AND disabled_at IS NULL AND password_hash IS NOT NULL`, [t])).rows as any[]).map((r) => r.email as string);
      for (const m of METRICS) {
        const cap = lim[m]; if (cap == null || cap <= 0) continue;
        const use = m === 'parallel' ? Math.max(u.parallel, await this.currentParallel(t)) : u[m];
        const pct = Math.floor((use / cap) * 100);
        const hit = [...sub.thresholds].sort((a, b) => b - a).find((x) => pct >= x);
        if (hit == null) continue;
        const key = `usage:${m}:${hit}:${sub.periodStart.toISOString()}`;
        if ((await this.db.query(`SELECT 1 FROM notifications WHERE tenant_id = $1 AND dedupe_key = $2 LIMIT 1`, [t, key])).rows.length) continue;
        const res = await this.o.notifier.emit(t, { kind: 'usage_threshold', level: hit >= 100 ? 'action' : 'warning', severity: hit >= 100 ? 'high' : 'medium', title: hit >= 100 ? `${METRIC_LABEL[m]} limit reached` : `${METRIC_LABEL[m]} at ${hit}% of your plan`,
          body: `${use.toLocaleString('en-IN')} of ${cap.toLocaleString('en-IN')} ${METRIC_LABEL[m].toLowerCase()} used in this billing period. Add capacity or change plan under Subscription & Usage.`, link: '/#/subscription', dedupeKey: key, directEmails: emails }).catch(() => null);
        if (res && !res.deduplicated) sent++;
      }
    }
    return sent;
  }

  async tick(): Promise<void> { await this.rollover().catch((e) => console.error('billing rollover:', e instanceof Error ? e.message : e)); await this.checkAlerts().catch(() => undefined); }
}
export { ADDON_KINDS, PLANS };
