import type { Express, NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { audit } from '../access/audit.js';
import { mayRunIn, type Policy } from '../access/policy.js';
import { CAN_APPROVE, CAN_MANAGE, CAN_RUN } from '../access/roles.js';
import type { SessionUser } from '../auth/service.js';
import type { Db } from '../db/index.js';
import { AuthError } from '../auth/service.js';
import { ConflictError, NotFoundError, type Role, type TenantRegistry } from '../registry/service.js';
import { checkSchedule, describeSchedule, notifySchema, occurrences, scheduleFields, type ScheduleSpec } from '../run/schedule.js';
import { MAX_SCHEDULES_PER_APP, ScheduleStore, type ScheduleOptions, type ScheduleRow } from '../run/scheduleStore.js';
import { suiteIds, type Scheduler } from '../run/scheduler.js';
import { getSection } from '../settings/store.js';

type Need = (roles?: Role[]) => (req: Request, res: Response, next: NextFunction) => Promise<void>;
export interface ScheduleDeps {
  db: Db; need: Need; me: (res: Response) => SessionUser; scope: (res: Response) => string[] | null; policyOf: (res: Response) => Policy;
  registry: (res: Response) => TenantRegistry; scheduler?: Scheduler; ciAuth: (req: Request, res: Response) => Promise<any | null>; publicUrl: string; maxParallel: number;
}
const uuid = z.string().uuid();
const TYPE_LABEL: Record<string, string> = { functional: 'Functional', ui: 'UI', api: 'API', integration: 'Integration', regression: 'Regression', security: 'Security', smoke: 'Smoke', performance: 'Performance' };
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const dayKey = (d: Date) => d.toISOString().slice(0, 10);

export function registerScheduleRoutes(app: Express, d: ScheduleDeps): void {
  const { db, need, me, scope } = d;
  const log = (req: Request, res: Response, action: string, target: string, detail: Record<string, unknown> = {}) => audit(db, me(res).tenantId, me(res).email, action, target, detail, req.ip ?? '');
  const canSee = (res: Response, appId: string) => { const sc = scope(res); return !sc || sc.includes(appId); };

  const suiteLabel = (suite: string, saved: Map<string, string>) => {
    if (!suite || suite === 'all') return 'Full Regression';
    const [k, ...r] = suite.split(':'); const v = r.join(':');
    if (k === 'type') return TYPE_LABEL[v] ?? cap(v);
    if (k === 'tag') return cap(v);
    if (k === 'module') return v;
    if (k === 'priority') return cap(v) + ' priority';
    if (k === 'saved') return saved.get(v) ?? (/^[0-9a-f-]{36}$/.test(v) ? 'Saved suite (removed)' : v);
    return suite;
  };

  /** The environment a schedule runs in: its own kind and name. */
  const envOf = async (tenantId: string, appRow: { id: string; environment: string }, environmentId: string | null) => {
    if (!environmentId) return { id: null as string | null, name: null as string | null, kind: appRow.environment };
    const e = (await db.query(`SELECT id, name, kind, status, application_id FROM app_environments WHERE tenant_id = $1 AND id = $2`, [tenantId, environmentId])).rows[0] as any;
    if (!e || e.application_id !== appRow.id) throw new NotFoundError('That environment belongs to another application.');
    if (e.status !== 'active') throw new ConflictError(`The ${e.name} environment is inactive. Mark it active in Settings > Environments first.`);
    return { id: e.id as string, name: e.name as string, kind: e.kind as string };
  };

  const serialise = (s: ScheduleRow, ctx: { apps: Map<string, any>; envs: Map<string, any>; saved: Map<string, string>; stats: Map<string, any> }) => {
    const a = ctx.apps.get(s.applicationId);
    const e = s.environmentId ? ctx.envs.get(s.environmentId) : null;
    const st = ctx.stats.get(s.id) ?? { runs: 0, passed: 0, failed: 0 };
    return {
      id: s.id, name: s.name, applicationId: s.applicationId, applicationName: a?.name ?? '', applicationCode: a?.code ?? '',
      environmentId: s.environmentId, environmentName: e?.name ?? (a ? cap(a.environment) : ''), environmentKind: e?.kind ?? a?.environment ?? '',
      suite: s.suite, suiteLabel: suiteLabel(s.suite, ctx.saved), trigger: s.trigger, kind: s.kind, when: describeSchedule(s, s.trigger), timeOfDay: s.timeOfDay, weekdays: s.weekdays, everyHours: s.everyHours,
      dayOfMonth: s.dayOfMonth, everyDays: s.everyDays, startDate: s.startDate, timezone: s.timezone, parallel: s.parallel, retries: s.retries, captureEvidence: s.captureEvidence, video: s.video,
      generateReport: s.generateReport, browser: s.browser, device: s.device, notify: s.notify, allowProduction: s.allowProduction, productionConfirmedBy: s.productionConfirmedBy,
      enabled: s.enabled, draft: s.draft, status: s.draft ? 'draft' : s.enabled ? 'active' : 'paused',
      nextRunAt: s.nextRunAt?.toISOString() ?? null, lastRunAt: s.lastRunAt?.toISOString() ?? null, lastStatus: s.lastStatus, lastNote: s.lastNote,
      createdBy: s.createdBy, updatedBy: s.updatedBy, updatedAt: s.updatedAt.toISOString(), stats30: st,
    };
  };

  const context = async (tenantId: string, schedules: ScheduleRow[]) => {
    const apps = new Map<string, any>(((await db.query(`SELECT id, name, code, environment, status FROM applications WHERE tenant_id = $1`, [tenantId])).rows as any[]).map((a) => [a.id, a]));
    const envs = new Map<string, any>(((await db.query(`SELECT id, name, kind FROM app_environments WHERE tenant_id = $1`, [tenantId])).rows as any[]).map((a) => [a.id, a]));
    const saved = new Map<string, string>(((await db.query(`SELECT id, name FROM app_suites WHERE tenant_id = $1`, [tenantId])).rows as any[]).map((a) => [a.id, a.name]));
    const stats = new Map<string, any>(((await db.query(
      `SELECT schedule_id, count(*)::int AS runs, count(*) FILTER (WHERE status = 'passing')::int AS passed, count(*) FILTER (WHERE status IN ('failing','failed'))::int AS failed
         FROM schedule_runs WHERE tenant_id = $1 AND due_at >= now() - interval '30 days' GROUP BY schedule_id`, [tenantId])).rows as any[]).map((r) => [r.schedule_id, { runs: r.runs, passed: r.passed, failed: r.failed }]));
    return { apps, envs, saved, stats, schedules };
  };

  const visible = async (res: Response): Promise<ScheduleRow[]> => (await new ScheduleStore(db, me(res).tenantId).listAll()).filter((s) => canSee(res, s.applicationId));

  // ---------------------------------------------------------------- overview
  app.get('/api/schedules', need(), async (_req, res) => {
    const t = me(res).tenantId;
    const sc = scope(res);
    const rows = await visible(res);
    const ctx = await context(t, rows);
    const now = new Date();
    const day = new Date(now.getTime() + 86_400_000);
    const upcoming = rows.filter((s) => s.enabled && s.trigger === 'time').reduce((n, s) => n + occurrences(s, now, day, 30).length, 0);

    const args: unknown[] = [t];
    const sf = sc ? (args.push(sc), ' AND application_id = ANY($2::uuid[])') : '';
    const days = (await db.query(
      `SELECT to_char(due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d,
              count(*) FILTER (WHERE status = 'passing')::int AS passed,
              count(*) FILTER (WHERE status IN ('failing','failed'))::int AS failed,
              count(*) FILTER (WHERE status IN ('skipped','missed','cancelled','interrupted'))::int AS skipped,
              count(*) FILTER (WHERE trigger = 'time' AND status <> 'skipped')::int AS timed,
              count(*) FILTER (WHERE trigger = 'time' AND status <> 'skipped' AND started_at IS NOT NULL AND started_at <= due_at + interval '5 minutes')::int AS ontime
         FROM schedule_runs WHERE tenant_id = $1 AND due_at >= now() - interval '30 days'${sf} GROUP BY 1 ORDER BY 1`, args)).rows as any[];
    const byDay = new Map(days.map((r) => [r.d as string, r]));
    const chart = Array.from({ length: 30 }, (_, i) => {
      const dt = dayKey(new Date(now.getTime() - (29 - i) * 86_400_000));
      const r = byDay.get(dt);
      return { date: dt, passed: r?.passed ?? 0, failed: r?.failed ?? 0, skipped: r?.skipped ?? 0, onTimePct: r?.timed ? Math.round((r.ontime / r.timed) * 100) : null };
    });
    const sum = (k: 'passed' | 'failed' | 'skipped' | 'timed' | 'ontime') => days.reduce((n, r) => n + Number(r[k]), 0);
    const timed = sum('timed');
    const teams = (await db.query(`SELECT id, name FROM teams WHERE tenant_id = $1 ORDER BY name`, [t])).rows;
    const policy = d.policyOf(res);
    const role = me(res).role;
    res.json({
      kpi: {
        total: rows.length, active: rows.filter((s) => s.enabled).length, paused: rows.filter((s) => !s.enabled).length,
        failedLast: rows.filter((s) => s.lastStatus === 'failing' || s.lastStatus === 'failed').length, upcoming24h: upcoming,
        onTimePct: timed ? Math.round((sum('ontime') / timed) * 1000) / 10 : null,
      },
      schedules: rows.map((s) => serialise(s, ctx)),
      chart, donut: { total: sum('passed') + sum('failed') + sum('skipped'), passed: sum('passed'), failed: sum('failed'), skipped: sum('skipped') },
      applications: ([...ctx.apps.values()] as any[]).filter((a) => a.status !== 'archived' && canSee(res, a.id)).sort((x, y) => x.name.localeCompare(y.name)).map((a) => ({ id: a.id, name: a.name, code: a.code, environment: a.environment, status: a.status })),
      teams,
      can: { edit: CAN_APPROVE.includes(role), run: CAN_RUN.includes(role), production: CAN_MANAGE.includes(role), productionRun: mayRunIn(policy, role, 'production') },
      limits: { perApplication: MAX_SCHEDULES_PER_APP, maxParallel: d.maxParallel },
      publicUrl: d.publicUrl,
    });
  });

  // ------------------------------------------------------- create and change
  const bodySchema = scheduleFields.extend({ applicationId: uuid }).superRefine((v, ctx) => checkSchedule(v as never, ctx as never)).strict();

  const buildOptions = async (res: Response, body: z.infer<typeof bodySchema>, existing: ScheduleRow | null): Promise<{ options: ScheduleOptions; appName: string }> => {
    const t = me(res).tenantId;
    const role = me(res).role;
    if (!canSee(res, body.applicationId)) throw new NotFoundError('Application not found.');
    const a = await d.registry(res).getApplication(body.applicationId);
    if (a.status === 'archived') throw new ConflictError(`${a.name} is archived.`);
    const env = await envOf(t, a, body.environmentId ?? null);
    if (!mayRunIn(d.policyOf(res), role, env.kind)) throw new AuthError(`Your role is not allowed to run tests in ${env.kind}; ask an admin to change the environment access policy.`, 403);
    const ex = await getSection(db, t, 'execution');
    if (body.browser && !ex.browsers.includes(body.browser)) throw new ConflictError(`That browser is not allowed in this workspace (Settings > Test Execution).`);
    if (body.device && !ex.devices.includes(body.device)) throw new ConflictError(`That device is not allowed in this workspace (Settings > Test Execution).`);
    if ((body.browser ?? ex.defaultBrowser) === 'firefox' && (body.device ?? ex.defaultDevice) !== 'desktop') throw new ConflictError('Firefox cannot emulate phones. Choose Chrome or Safari (WebKit) for mobile runs.');
    const { missing } = await suiteIds(db, t, a.id, body.suite);
    if (missing) throw new ConflictError(missing);
    if (body.notify.teamId && !(await db.query(`SELECT 1 FROM teams WHERE tenant_id = $1 AND id = $2`, [t, body.notify.teamId])).rows.length) throw new NotFoundError('That team does not exist.');

    // Production: only owners and admins allow it, by typing the application's name. Others cannot move an allowed schedule elsewhere.
    const sameTarget = existing && existing.applicationId === a.id && (existing.environmentId ?? null) === (env.id ?? null);
    let allow = false;
    let confirmedBy: string | null = null;
    if (env.kind === 'production') {
      if (body.allowProduction) {
        if (sameTarget && existing!.allowProduction) { allow = true; confirmedBy = existing!.productionConfirmedBy; }
        else {
          if (!CAN_MANAGE.includes(role)) throw new AuthError('Only owners and admins can allow a schedule to run in production.', 403);
          if ((body.confirmProduction ?? '').trim().toLowerCase() !== a.name.trim().toLowerCase()) throw new ConflictError(`To allow production runs, type the application's name: ${a.name}.`);
          allow = true; confirmedBy = me(res).email;
        }
      } else if (existing?.allowProduction && sameTarget && !CAN_MANAGE.includes(role)) {
        allow = true; confirmedBy = existing.productionConfirmedBy; // others cannot switch it off or on
      }
    } else if (existing?.allowProduction && !CAN_MANAGE.includes(role)) {
      throw new AuthError('Only owners and admins can move a production schedule to another environment.', 403);
    }
    return {
      appName: a.name,
      options: {
        trigger: body.trigger, suite: body.suite, environmentId: env.id, retries: body.retries, captureEvidence: body.captureEvidence, video: body.video, generateReport: body.generateReport,
        browser: body.browser ?? null, device: body.device ?? null, notify: body.notify, allowProduction: allow, productionConfirmedBy: confirmedBy, draft: body.draft,
      },
    };
  };
  const specOf = (b: z.infer<typeof bodySchema>): ScheduleSpec => ({ kind: b.kind, timeOfDay: b.timeOfDay ?? null, weekdays: b.weekdays, everyHours: b.everyHours ?? null, dayOfMonth: b.dayOfMonth ?? null, everyDays: b.everyDays ?? null, startDate: b.startDate ?? null, timezone: b.timezone });

  app.post('/api/schedules', need(CAN_APPROVE), async (req, res) => {
    const body = bodySchema.parse(req.body ?? {});
    const store = new ScheduleStore(db, me(res).tenantId);
    if ((await store.count(body.applicationId)) >= MAX_SCHEDULES_PER_APP) throw new ConflictError(`An application can have at most ${MAX_SCHEDULES_PER_APP} schedules.`);
    const { options, appName } = await buildOptions(res, body, null);
    const s = await store.create(body.applicationId, { name: body.name, spec: specOf(body), parallel: Math.min(body.parallel, d.maxParallel), options }, me(res).email);
    await log(req, res, 'schedule.created', `${s.name} · ${appName}`, { when: describeSchedule(s, s.trigger), suite: s.suite, draft: s.draft, production: s.allowProduction });
    const ctx = await context(me(res).tenantId, [s]);
    res.status(201).json({ schedule: serialise(s, ctx) });
  });

  app.put('/api/schedules/:id', need(CAN_APPROVE), async (req, res) => {
    const body = bodySchema.parse(req.body ?? {});
    const store = new ScheduleStore(db, me(res).tenantId);
    const cur = await store.get(uuid.parse(req.params.id));
    if (!canSee(res, cur.applicationId)) throw new NotFoundError('Schedule not found.');
    if (body.applicationId !== cur.applicationId && (await store.count(body.applicationId)) >= MAX_SCHEDULES_PER_APP) throw new ConflictError(`An application can have at most ${MAX_SCHEDULES_PER_APP} schedules.`);
    const { options, appName } = await buildOptions(res, body, cur);
    const s = await store.update(cur.id, { name: body.name, spec: specOf(body), parallel: Math.min(body.parallel, d.maxParallel), options }, me(res).email);
    const changed = (['name', 'suite', 'timezone', 'parallel', 'retries'] as const).filter((k) => (cur as any)[k] !== (s as any)[k]);
    if (describeSchedule(cur, cur.trigger) !== describeSchedule(s, s.trigger)) changed.push('when' as never);
    if (cur.environmentId !== s.environmentId) changed.push('environment' as never);
    if (cur.allowProduction !== s.allowProduction) changed.push('production' as never);
    await log(req, res, s.allowProduction !== cur.allowProduction ? (s.allowProduction ? 'schedule.production_allowed' : 'schedule.production_removed') : 'schedule.changed', `${s.name} · ${appName}`, { changed });
    res.json({ schedule: serialise(s, await context(me(res).tenantId, [s])) });
  });

  app.post('/api/schedules/:id/pause', need(CAN_APPROVE), async (req, res) => {
    const store = new ScheduleStore(db, me(res).tenantId);
    const s = await store.get(uuid.parse(req.params.id));
    if (!canSee(res, s.applicationId)) throw new NotFoundError('Schedule not found.');
    const enable = z.object({ enabled: z.boolean() }).parse(req.body ?? {}).enabled;
    await store.setEnabled(s.id, enable);
    await log(req, res, enable ? 'schedule.resumed' : 'schedule.paused', s.name);
    res.json({ schedule: serialise(await store.get(s.id), await context(me(res).tenantId, [s])) });
  });

  app.delete('/api/schedules/:id/remove', need(CAN_APPROVE), async (req, res) => {
    const store = new ScheduleStore(db, me(res).tenantId);
    const s = await store.get(uuid.parse(req.params.id));
    if (!canSee(res, s.applicationId)) throw new NotFoundError('Schedule not found.');
    if (s.allowProduction && !CAN_MANAGE.includes(me(res).role)) throw new AuthError('Only owners and admins can remove a schedule that is allowed to run in production.', 403);
    await store.delete(s.id);
    await log(req, res, 'schedule.deleted', s.name);
    res.json({ removed: true });
  });

  app.put('/api/schedules/:id/notifications', need(CAN_APPROVE), async (req, res) => {
    const store = new ScheduleStore(db, me(res).tenantId);
    const s = await store.get(uuid.parse(req.params.id));
    if (!canSee(res, s.applicationId)) throw new NotFoundError('Schedule not found.');
    const n = notifySchema.parse(req.body ?? {});
    if (n.teamId && !(await db.query(`SELECT 1 FROM teams WHERE tenant_id = $1 AND id = $2`, [me(res).tenantId, n.teamId])).rows.length) throw new NotFoundError('That team does not exist.');
    await store.setNotify(s.id, n, me(res).email);
    await log(req, res, 'schedule.changed', s.name, { changed: ['notifications'] });
    res.json({ notify: n });
  });

  // --------------------------------------------------------------- run now
  const kindFor = async (s: ScheduleRow) => {
    const a = (await db.query(`SELECT environment FROM applications WHERE id = $1`, [s.applicationId])).rows[0] as any;
    if (!s.environmentId) return a?.environment as string;
    return ((await db.query(`SELECT kind FROM app_environments WHERE id = $1`, [s.environmentId])).rows[0] as any)?.kind as string ?? a?.environment;
  };
  app.post('/api/schedules/:id/run', need(CAN_RUN), async (req, res) => {
    if (!d.scheduler) throw new ConflictError('Scheduled runs are not available on this server.');
    const store = new ScheduleStore(db, me(res).tenantId);
    const s = await store.get(uuid.parse(req.params.id));
    if (!canSee(res, s.applicationId)) throw new NotFoundError('Schedule not found.');
    const kind = await kindFor(s);
    if (!mayRunIn(d.policyOf(res), me(res).role, kind)) throw new AuthError(`Your role is not allowed to run tests in ${kind}.`, 403);
    const r = await d.scheduler.trigger(s.id, me(res).tenantId, { trigger: 'manual', actor: me(res).email });
    if (!r.started) { res.status(409).json({ error: r.note }); return; }
    await log(req, res, 'schedule.run_now', s.name, { environment: kind });
    res.status(202).json({ started: true, note: r.note });
  });

  // --------------------------------------------------------------- history
  app.get('/api/schedules/history', need(), async (req, res) => {
    const t = me(res).tenantId;
    const q = z.object({ days: z.coerce.number().int().min(1).max(365).default(30), scheduleId: z.string().uuid().optional(), applicationId: z.string().uuid().optional(), status: z.string().max(20).default(''), limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query);
    const sc = scope(res);
    const args: unknown[] = [t, q.days];
    const w: string[] = [];
    const add = (sql: string, v: unknown) => { args.push(v); w.push(sql.replace('?', '$' + args.length)); };
    if (sc) add('sr.application_id = ANY(?::uuid[])', sc);
    if (q.scheduleId) add('sr.schedule_id = ?', q.scheduleId);
    if (q.applicationId) add('sr.application_id = ?', q.applicationId);
    if (q.status) add('sr.status = ?', q.status);
    const rows = (await db.query(
      `SELECT sr.id, sr.schedule_id, s.name AS schedule_name, a.name AS app_name, sr.trigger, sr.due_at, sr.started_at, sr.finished_at, sr.status, sr.note, sr.actor, sr.run_id, sr.counts, sr.attempts
         FROM schedule_runs sr JOIN schedules s ON s.id = sr.schedule_id JOIN applications a ON a.id = sr.application_id
        WHERE sr.tenant_id = $1 AND sr.due_at >= now() - make_interval(days => $2::int)${w.length ? ' AND ' + w.join(' AND ') : ''} ORDER BY sr.due_at DESC LIMIT ${q.limit}`, args)).rows as any[];
    res.json({
      runs: rows.map((r) => ({
        id: r.id, scheduleId: r.schedule_id, scheduleName: r.schedule_name, applicationName: r.app_name, trigger: r.trigger, dueAt: new Date(r.due_at).toISOString(),
        startedAt: r.started_at ? new Date(r.started_at).toISOString() : null, finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null,
        seconds: r.started_at && r.finished_at ? Math.round((new Date(r.finished_at).getTime() - new Date(r.started_at).getTime()) / 1000) : null,
        lateSeconds: r.started_at && r.trigger === 'time' ? Math.max(0, Math.round((new Date(r.started_at).getTime() - new Date(r.due_at).getTime()) / 1000)) : null,
        status: r.status, note: r.note, actor: r.actor, runId: r.run_id, counts: r.counts, attempts: r.attempts,
      })),
    });
  });

  // -------------------------------------------------------------- calendar
  app.get('/api/schedules/calendar', need(), async (req, res) => {
    const t = me(res).tenantId;
    const { month } = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) }).parse(req.query);
    const [y, m] = month.split('-').map(Number) as [number, number];
    const from = new Date(Date.UTC(y, m - 1, 1) - 86_400_000), to = new Date(Date.UTC(y, m, 1) + 86_400_000);
    const rows = await visible(res);
    const ctx = await context(t, rows);
    const sc = scope(res);
    const args: unknown[] = [t, from.toISOString(), to.toISOString()];
    const sf = sc ? (args.push(sc), ' AND sr.application_id = ANY($4::uuid[])') : '';
    const past = (await db.query(
      `SELECT sr.id, sr.schedule_id, s.name, a.name AS app, sr.due_at, sr.status, sr.run_id FROM schedule_runs sr JOIN schedules s ON s.id = sr.schedule_id JOIN applications a ON a.id = sr.application_id
        WHERE sr.tenant_id = $1 AND sr.due_at >= $2 AND sr.due_at < $3${sf} ORDER BY sr.due_at LIMIT 800`, args)).rows as any[];
    const now = new Date();
    const items: { at: string; scheduleId: string; name: string; app: string; status: string; runId?: string | null }[] = past.map((r) => ({ at: new Date(r.due_at).toISOString(), scheduleId: r.schedule_id, name: r.name, app: r.app, status: r.status, runId: r.run_id }));
    let truncated = false;
    for (const s of rows) {
      if (!s.enabled || s.trigger !== 'time') continue;
      const occ = occurrences(s, new Date(Math.max(now.getTime(), from.getTime())), to, 120);
      if (occ.length >= 120) truncated = true;
      for (const at of occ) items.push({ at: at.toISOString(), scheduleId: s.id, name: s.name, app: ctx.apps.get(s.applicationId)?.name ?? '', status: 'upcoming' });
    }
    items.sort((a, b) => a.at.localeCompare(b.at));
    res.json({ month, items: items.slice(0, 2000), truncated });
  });

  // ----------------------------------------------------- CI and release triggers
  /** Finds the schedule a CI token may trigger. */
  const forToken = (tok: any, s: ScheduleRow) => !tok.app_ids || tok.app_ids.includes(s.applicationId);
  app.post('/api/ci/schedules/:id/trigger', async (req, res) => {
    const tok = await d.ciAuth(req, res);
    if (!tok || !d.scheduler) return;
    const b = z.object({ key: z.string().trim().max(120).optional() }).strict().parse(req.body ?? {});
    const s = await new ScheduleStore(db, tok.tenant_id).get(uuid.parse(req.params.id)).catch(() => null);
    if (!s || !forToken(tok, s)) { res.status(404).json({ error: 'No schedule with that ID for this token.' }); return; }
    if (s.trigger !== 'ci') { res.status(409).json({ error: 'This schedule is not set to run when CI triggers it. Change its trigger rule first.' }); return; }
    if ((await kindFor(s)) === 'production' && !tok.allow_production) { res.status(403).json({ error: 'This token may not run tests in production.' }); return; }
    const r = await d.scheduler.trigger(s.id, tok.tenant_id, { trigger: 'ci', key: req.header('idempotency-key') ?? b.key, actor: `api-token:${tok.name}` });
    if (r.duplicate) { res.status(200).json({ started: false, duplicate: true, note: r.note }); return; }
    if (!r.started) { res.status(409).json({ error: r.note }); return; }
    await audit(db, tok.tenant_id, `api-token:${tok.name}`, 'api_token.schedule_triggered', s.name, {}, req.ip ?? '');
    res.status(202).json({ started: true, note: r.note });
  });

  // A release was made: every release-triggered schedule of the application runs, once per version.
  app.post('/api/ci/releases', async (req, res) => {
    const tok = await d.ciAuth(req, res);
    if (!tok || !d.scheduler) return;
    const b = z.object({ application: z.string().trim().min(2).max(80), version: z.string().trim().min(1).max(80) }).strict().parse(req.body ?? {});
    const all = (await new ScheduleStore(db, tok.tenant_id).listAll()).filter((s) => forToken(tok, s));
    const appRow = (await db.query(`SELECT id, name FROM applications WHERE tenant_id = $1 AND (id::text = $2 OR upper(code) = upper($2))`, [tok.tenant_id, b.application])).rows[0] as any;
    if (!appRow || !all.some((s) => s.applicationId === appRow.id) && tok.app_ids && !tok.app_ids.includes(appRow.id)) { res.status(404).json({ error: 'No application with that code or ID for this token.' }); return; }
    const targets = all.filter((s) => s.applicationId === appRow.id && s.trigger === 'release' && s.enabled);
    const out: { schedule: string; started: boolean; duplicate?: boolean; note: string }[] = [];
    for (const s of targets) {
      if ((await kindFor(s)) === 'production' && !tok.allow_production) { out.push({ schedule: s.name, started: false, note: 'This token may not run tests in production.' }); continue; }
      const r = await d.scheduler.trigger(s.id, tok.tenant_id, { trigger: 'release', key: b.version, actor: `api-token:${tok.name}` });
      out.push({ schedule: s.name, started: r.started, duplicate: r.duplicate, note: r.note });
    }
    await audit(db, tok.tenant_id, `api-token:${tok.name}`, 'api_token.release_triggered', `${appRow.name} ${b.version}`, { schedules: targets.length }, req.ip ?? '');
    res.status(202).json({ application: appRow.name, version: b.version, schedules: out });
  });
}
