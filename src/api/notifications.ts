import type { Express, NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { audit } from '../access/audit.js';
import { CAN_RUN } from '../access/roles.js';
import type { SessionUser } from '../auth/service.js';
import type { Db } from '../db/index.js';
import { CATEGORIES, CHANNELS, conditionText, DEFAULT_CHANNELS, RULE_KINDS, SEVERITIES, type Channel, type RuleKind } from '../notify/model.js';
import type { NotificationService } from '../notify/service.js';
import type { Role } from '../registry/service.js';
import { ConflictError } from '../registry/service.js';
import { EDITORS } from '../settings/schema.js';

type Need = (roles?: Role[]) => (req: Request, res: Response, next: NextFunction) => Promise<void>;
export interface NotifyRouteDeps { db: Db; need: Need; me: (res: Response) => SessionUser; scope: (res: Response) => string[] | null; svc: NotificationService }

const uuid = z.string().uuid();
const flags = z.object({ email: z.boolean(), slack: z.boolean(), teams: z.boolean(), webhook: z.boolean().default(false), sms: z.boolean().default(false), inapp: z.boolean().optional() }).strict();
const PARAMS: Record<RuleKind, z.ZodType<Record<string, unknown>>> = {
  run_failed: z.object({ minFailures: z.number().int().min(1).max(1000).default(1) }).strict(),
  high_failure_rate: z.object({ thresholdPct: z.number().min(1).max(100).default(10), minCases: z.number().int().min(1).max(1000).default(5) }).strict(),
  run_delay: z.object({ maxMinutes: z.number().int().min(1).max(1440).default(30) }).strict(),
  new_defect: z.object({ minSeverity: z.enum(SEVERITIES).default('low') }).strict(),
  env_unavailable: z.object({ failuresBeforeAlert: z.number().int().min(1).max(10).default(2), intervalMinutes: z.number().int().min(5).max(240).default(15) }).strict(),
  scheduled_missed: z.object({}).strict(),
};
const ruleBody = z.object({
  kind: z.enum(RULE_KINDS), name: z.string().trim().min(2).max(80), severity: z.enum(SEVERITIES), enabled: z.boolean().default(true),
  params: z.record(z.string(), z.unknown()).default({}), channels: flags.default(DEFAULT_CHANNELS as never), appIds: z.array(uuid).max(50).nullable().default(null),
}).strict();
const settingsBody = z.object({
  routing: z.object({ critical: z.object({ mode: z.literal('immediate') }), high: z.object({ mode: z.enum(['immediate', 'group', 'digest']), windowMinutes: z.number().int().min(1).max(240).optional() }),
    medium: z.object({ mode: z.enum(['immediate', 'group', 'digest']), windowMinutes: z.number().int().min(1).max(240).optional() }), low: z.object({ mode: z.enum(['immediate', 'group', 'digest']), windowMinutes: z.number().int().min(1).max(240).optional() }) }),
  dedupeMinutes: z.number().int().min(0).max(1440),
  digest: z.object({ time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), timezone: z.string().max(60) }),
  weekly: z.object({ enabled: z.boolean(), day: z.number().int().min(0).max(6), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), timezone: z.string().max(60) }),
}).strict();
const okZone = (z0: string) => { try { new Intl.DateTimeFormat('en', { timeZone: z0 }); return true; } catch { return false; } };

export function registerNotificationRoutes(app: Express, d: NotifyRouteDeps): void {
  const { db, need, me, scope, svc } = d;
  const t = (res: Response) => me(res).tenantId;
  const viewer = (res: Response) => ({ userId: me(res).userId, email: me(res).email, role: me(res).role });
  const log = (req: Request, res: Response, action: string, target: string, detail: Record<string, unknown> = {}) => audit(db, t(res), me(res).email, action, target, detail, req.ip ?? '');
  const days = z.coerce.number().int().refine((n) => [7, 30, 90].includes(n)).default(7);

  const ruleOut = (r: Awaited<ReturnType<typeof svc.getRule>>) => ({ ...r, condition: conditionText(r) });

  app.get('/api/notifications/overview', need(), async (req, res) => {
    const n = days.parse(req.query.days ?? 7);
    const allowed = scope(res);
    const [kpi, rules, channels, prefs, settings, bell] = await Promise.all([
      svc.kpis(t(res), allowed, n), svc.listRules(t(res)), svc.channels(t(res)), svc.getPrefs(t(res), me(res).userId), svc.getSettings(t(res)), svc.bell(t(res), viewer(res), allowed)]);
    const visibleRules = rules.filter((r) => !allowed || !r.appIds || r.appIds.some((a) => allowed.includes(a)));
    const apps = ((await db.query(`SELECT id, name FROM applications WHERE tenant_id = $1 AND status <> 'archived' ORDER BY name`, [t(res)])).rows as any[]).filter((a) => !allowed || allowed.includes(a.id));
    res.json({
      days: n, kpi, rules: visibleRules.map(ruleOut), channels, prefs, settings, unread: bell.unread, applications: apps,
      weekly: await svc.weekly(t(res), allowed, new Date()),
      can: { edit: EDITORS.notifications.includes(me(res).role), resolve: CAN_RUN.includes(me(res).role) },
      categories: CATEGORIES,
    });
  });

  app.get('/api/notifications/bell', need(), async (_req, res) => { res.json(await svc.bell(t(res), viewer(res), scope(res))); });

  app.get('/api/notifications', need(), async (req, res) => {
    const q = z.object({ days, tab: z.enum(['all', 'alerts', 'failures', 'success', 'info']).default('all'), q: z.string().max(100).default(''), app: uuid.optional(), page: z.coerce.number().int().min(1).max(500).default(1), size: z.coerce.number().int().min(1).max(50).default(8) }).parse(req.query);
    res.json(await svc.feed(t(res), viewer(res), scope(res), { days: q.days, tab: q.tab, search: q.q, appId: q.app, limit: q.size, offset: (q.page - 1) * q.size }));
  });

  app.post('/api/notifications/read', need(), async (req, res) => {
    const b = z.union([z.object({ all: z.literal(true) }).strict(), z.object({ ids: z.array(uuid).min(1).max(100) }).strict()]).parse(req.body ?? {});
    const n = await svc.markRead(t(res), viewer(res), scope(res), 'all' in b ? 'all' : b.ids);
    res.json({ marked: n });
  });

  app.post('/api/notifications/:id/resolve', need(CAN_RUN), async (req, res) => {
    await svc.resolve(t(res), uuid.parse(req.params.id), scope(res), me(res).email);
    await log(req, res, 'notification.resolved', req.params.id as string);
    res.json({ resolved: true });
  });

  // ---- rules ----
  app.get('/api/alert-rules', need(), async (_req, res) => { res.json({ rules: (await svc.listRules(t(res))).map(ruleOut) }); });
  const parseRule = (body: unknown) => {
    const b = ruleBody.parse(body ?? {});
    return { ...b, params: PARAMS[b.kind].parse(b.params), channels: { ...DEFAULT_CHANNELS, ...b.channels, inapp: true } as never };
  };
  app.post('/api/alert-rules', need(EDITORS.notifications), async (req, res) => {
    const v = parseRule(req.body);
    if (v.appIds?.length && scope(res) && v.appIds.some((a) => !scope(res)!.includes(a))) throw new ConflictError('You can only scope a rule to applications you can see.');
    const r = await svc.saveRule(t(res), null, v as never, me(res).email);
    await log(req, res, 'alert_rule.created', r.name, { kind: r.kind, severity: r.severity });
    res.status(201).json({ rule: ruleOut(r) });
  });
  app.put('/api/alert-rules/:id', need(EDITORS.notifications), async (req, res) => {
    const v = parseRule(req.body);
    const before = await svc.getRule(t(res), uuid.parse(req.params.id));
    const r = await svc.saveRule(t(res), before.id, v as never, me(res).email);
    const changed = (['name', 'severity', 'enabled'] as const).filter((k) => before[k] !== r[k]);
    if (JSON.stringify(before.params) !== JSON.stringify(r.params)) changed.push('params' as never);
    if (JSON.stringify(before.channels) !== JSON.stringify(r.channels)) changed.push('channels' as never);
    await log(req, res, 'alert_rule.changed', r.name, { changed });
    res.json({ rule: ruleOut(r) });
  });
  app.patch('/api/alert-rules/:id', need(EDITORS.notifications), async (req, res) => {
    const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(req.body ?? {});
    const cur = await svc.getRule(t(res), uuid.parse(req.params.id));
    const r = await svc.saveRule(t(res), cur.id, { kind: cur.kind, name: cur.name, params: cur.params, severity: cur.severity, enabled, channels: cur.channels, appIds: cur.appIds }, me(res).email);
    await log(req, res, enabled ? 'alert_rule.enabled' : 'alert_rule.disabled', r.name);
    res.json({ rule: ruleOut(r) });
  });
  app.delete('/api/alert-rules/:id', need(EDITORS.notifications), async (req, res) => {
    const r = await svc.deleteRule(t(res), uuid.parse(req.params.id));
    await log(req, res, 'alert_rule.deleted', r.name);
    res.json({ removed: true });
  });

  // ---- routing, de-duplication, digest ----
  app.get('/api/notification-settings', need(), async (_req, res) => { res.json({ settings: await svc.getSettings(t(res)) }); });
  app.put('/api/notification-settings', need(EDITORS.notifications), async (req, res) => {
    const b = settingsBody.parse(req.body ?? {});
    if (!okZone(b.digest.timezone) || !okZone(b.weekly.timezone)) throw new ConflictError('That time zone does not exist.');
    const before = await svc.getSettings(t(res));
    const next = { routing: { critical: { mode: 'immediate' as const }, high: b.routing.high, medium: b.routing.medium, low: b.routing.low }, dedupeMinutes: b.dedupeMinutes, digest: b.digest, weekly: b.weekly };
    for (const s of ['high', 'medium', 'low'] as const) if (next.routing[s].mode === 'group' && !next.routing[s].windowMinutes) next.routing[s].windowMinutes = 15;
    await svc.putSettings(t(res), next as never, me(res).email);
    await log(req, res, 'setting.changed', 'Notification routing', { before: before.routing, after: next.routing, dedupeMinutes: next.dedupeMinutes });
    res.json({ settings: await svc.getSettings(t(res)) });
  });

  // ---- my preferences ----
  app.get('/api/notification-prefs', need(), async (_req, res) => { res.json({ prefs: await svc.getPrefs(t(res), me(res).userId) }); });
  app.put('/api/notification-prefs', need(), async (req, res) => {
    const b = z.object({ categories: z.object(Object.fromEntries(CATEGORIES.map((c) => [c, z.boolean()])) as Record<(typeof CATEGORIES)[number], z.ZodBoolean>).strict(), email: z.boolean(), digest: z.boolean() }).strict().parse(req.body ?? {});
    await svc.putPrefs(t(res), me(res).userId, b as never);
    res.json({ prefs: await svc.getPrefs(t(res), me(res).userId) });
  });

  // ---- delivery history ----
  app.get('/api/notification-deliveries', need(), async (req, res) => {
    const q = z.object({ days, status: z.enum(['', 'queued', 'sent', 'failed', 'deduplicated']).default(''), channel: z.enum(['', ...CHANNELS] as [string, ...string[]]).default(''), limit: z.coerce.number().int().min(1).max(300).default(100) }).parse(req.query);
    res.json({ deliveries: await svc.deliveries(t(res), scope(res), q) });
  });
  app.post('/api/notification-deliveries/:id/retry', need(EDITORS.notifications), async (req, res) => {
    await svc.retry(t(res), uuid.parse(req.params.id));
    await log(req, res, 'notification.retried', req.params.id as string);
    res.json({ retried: true });
  });

  // ---- channels ----
  app.post('/api/notification-channels/:channel/test', need(EDITORS.notifications), async (req, res) => {
    const ch = z.enum(CHANNELS).parse(req.params.channel) as Channel;
    const r = await svc.testChannel(t(res), ch, me(res).email);
    await log(req, res, 'notification.test', ch, { ok: r.ok });
    res.json(r);
  });

  // ---- weekly summary ----
  app.get('/api/notification-weekly', need(), async (req, res) => {
    const w = z.coerce.number().int().min(0).max(12).default(0).parse(req.query.weeks ?? 0);
    res.json(await svc.weekly(t(res), scope(res), new Date(Date.now() - w * 7 * 86_400_000)));
  });
  app.post('/api/notification-weekly/send', need(EDITORS.notifications), async (req, res) => {
    const r = await svc.sendWeekly(t(res), { force: true, by: me(res).email });
    await log(req, res, 'notification.weekly_sent', 'Weekly QA summary');
    res.json(r);
  });
}
