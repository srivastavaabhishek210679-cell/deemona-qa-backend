import type { Express, NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { AuthError, type SessionUser } from '../auth/service.js';
import type { Db } from '../db/index.js';
import { ConflictError, NotFoundError, type Application, type Role, type TenantRegistry } from '../registry/service.js';
import { audit } from '../access/audit.js';
import { loadPolicy } from '../access/policy.js';
import { CAN_APPROVE, CAN_AUTHOR, CAN_MANAGE, CAN_RUN } from '../access/roles.js';
import { EnvironmentStore } from '../settings/environments.js';
import { seedPlanSchema } from '../seed/seed.js';
import { isPrivateTarget } from './targets.js';
import { PRIORITIES, TEST_TYPES } from '../docs/types.js';

type Need = (roles?: Role[]) => (req: Request, res: Response, next: NextFunction) => Promise<void>;
export interface SetupDeps {
  db: Db;
  need: Need;
  me: (res: Response) => SessionUser;
  scope: (res: Response) => string[] | null;
  registry: (res: Response) => TenantRegistry;
  blockPrivateTargets?: boolean;
  fetchImpl?: typeof fetch;
}

const uuid = z.string().uuid();
const codeSchema = z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9_-]{1,19}$/, 'Use 2 to 20 letters, digits, - or _, e.g. FINANCEOS');
const techSchema = z.object({ frontend: z.string().trim().max(60).optional(), backend: z.string().trim().max(60).optional(), database: z.string().trim().max(60).optional() }).strict();
const tagsSchema = z.array(z.string().trim().min(1).max(30)).max(20).transform((t) => [...new Set(t.map((x) => x.toLowerCase()))]);
export const STEP_IDS = ['basic', 'environments', 'integrations', 'test', 'data', 'team'] as const;
export type StepId = (typeof STEP_IDS)[number];
/** Steps that must be done before an application can be published (made runnable). */
export const REQUIRED_STEPS: StepId[] = ['basic', 'environments', 'test'];
export const STEP_LABEL: Record<StepId, string> = { basic: 'Basic Details', environments: 'Environments', integrations: 'Integrations', test: 'Test Setup', data: 'Test Data', team: 'Team & Access' };

/** Where an application's setup stands: each step done or not, and the share done. */
export async function setupProgress(db: Db, tenantId: string, a: Application): Promise<{ steps: { id: StepId; label: string; done: boolean; required: boolean }[]; percent: number; canPublish: boolean }> {
  const envs = Number(((await db.query(`SELECT count(*)::int AS n FROM app_environments WHERE tenant_id = $1 AND application_id = $2 AND status = 'active'`, [tenantId, a.id])).rows[0] as any)?.n ?? 0);
  const logins = Number(((await db.query(`SELECT count(*)::int AS n FROM credentials WHERE tenant_id = $1 AND application_id = $2`, [tenantId, a.id])).rows[0] as any)?.n ?? 0);
  const grants = Number(((await db.query(`SELECT count(*)::int AS n FROM app_grants WHERE tenant_id = $1 AND application_id = $2`, [tenantId, a.id])).rows[0] as any)?.n ?? 0);
  const s = a.setup ?? {};
  const done: Record<StepId, boolean> = {
    basic: Boolean(a.name && a.code && a.appType && a.description),
    environments: envs > 0,
    integrations: Boolean(s.integrations?.confirmed),
    test: Boolean(s.testSetup?.noLogin) || (logins > 0 && Boolean(a.loginRecipe?.path)),
    data: Boolean(s.testData?.confirmed),
    team: Boolean(s.team?.confirmed) || grants > 0,
  };
  const steps = STEP_IDS.map((id) => ({ id, label: STEP_LABEL[id], done: done[id], required: REQUIRED_STEPS.includes(id) }));
  return { steps, percent: Math.round((steps.filter((x) => x.done).length / steps.length) * 100), canPublish: REQUIRED_STEPS.every((id) => done[id]) };
}

/**
 * Application Registration & Setup: the registry with counts, and the six steps of setting up one
 * application. Publishing makes it runnable; it does not give anyone access, add production logins,
 * or start a run.
 */
export function registerSetupRoutes(app: Express, d: SetupDeps): void {
  const { db, need, me } = d;
  const ip = (req: Request) => req.ip ?? '';
  const log = (req: Request, res: Response, action: string, target: string, detail: Record<string, unknown> = {}) => audit(db, me(res).tenantId, me(res).email, action, target, detail, ip(req));
  const appOf = async (res: Response, req: Request) => d.registry(res).getApplication(uuid.parse(req.params.id));

  app.get('/api/app-registry', need(), async (_req, res) => {
    const t = me(res).tenantId;
    const apps = await d.registry(res).listApplications();
    const envCounts = new Map(((await db.query(`SELECT application_id, count(*)::int AS n FROM app_environments WHERE tenant_id = $1 GROUP BY application_id`, [t])).rows as any[]).map((r) => [r.application_id, r.n]));
    const rows: any[] = [];
    for (const a of apps.filter((x) => x.status !== 'archived')) {
      const p = await setupProgress(db, t, a);
      rows.push({ id: a.id, name: a.name, code: a.code, appType: a.appType, status: a.status, description: a.description, tags: a.tags, tech: a.tech, environment: a.environment, baseUrl: a.baseUrl, environments: envCounts.get(a.id) ?? 0, percent: p.percent, createdAt: a.createdAt });
    }
    const count = (f: (r: any) => boolean) => rows.filter(f).length;
    res.json({
      kpi: { total: rows.length, active: count((r) => r.status === 'active'), setup: count((r) => r.status === 'setup'), inactive: count((r) => r.status === 'inactive'),
        web: count((r) => r.appType === 'web'), mobile: count((r) => r.appType === 'mobile'), api: count((r) => r.appType === 'api'), desktop: count((r) => r.appType === 'desktop') },
      apps: rows,
    });
  });

  app.get('/api/apps/:id/setup', need(), async (req, res) => {
    const u = me(res);
    const a = await appOf(res, req);
    const progress = await setupProgress(db, u.tenantId, a);
    const envs = await new EnvironmentStore(db, u.tenantId).forApp(a.id);
    const logins = await d.registry(res).listCredentials(a.id);
    const manage = CAN_MANAGE.includes(u.role);
    const policy = await loadPolicy(db, u.tenantId);
    const grants = manage ? (await db.query(`SELECT user_id, team_id FROM app_grants WHERE tenant_id = $1 AND application_id = $2`, [u.tenantId, a.id])).rows as any[] : [];
    const people = manage ? ((await db.query(`SELECT id, email, full_name, role FROM users WHERE tenant_id = $1 AND disabled_at IS NULL ORDER BY full_name NULLS LAST, email`, [u.tenantId])).rows as any[]) : [];
    const teams = manage ? ((await db.query(`SELECT id, name FROM teams WHERE tenant_id = $1 ORDER BY name`, [u.tenantId])).rows as any[]) : [];
    const cases = Number(((await db.query(`SELECT count(*)::int AS n FROM scenarios WHERE tenant_id = $1 AND application_id = $2`, [u.tenantId, a.id])).rows[0] as any)?.n ?? 0);
    const suites = (await db.query(`SELECT id, name, description, filter FROM app_suites WHERE tenant_id = $1 AND application_id = $2 ORDER BY name`, [u.tenantId, a.id])).rows;
    const s = a.setup ?? {};
    res.json({
      app: { id: a.id, name: a.name, code: a.code, description: a.description, appType: a.appType, tech: a.tech, tags: a.tags, status: a.status, environment: a.environment, baseUrl: a.baseUrl,
        loginPath: a.loginRecipe?.path ?? '/login', successUrlContains: a.loginRecipe?.successUrlContains ?? '', createdAt: a.createdAt },
      progress, environments: envs, logins, cases, suites,
      setup: { integrations: s.integrations ?? {}, testSetup: s.testSetup ?? {}, testData: { ...(s.testData ?? {}), seedPlan: s.testData?.seedPlan ?? null }, team: s.team ?? {}, publishedAt: s.publishedAt ?? null, publishedBy: s.publishedBy ?? null },
      access: { appScoped: policy.appScoped, userIds: grants.filter((g) => g.user_id).map((g) => g.user_id), teamIds: grants.filter((g) => g.team_id).map((g) => g.team_id),
        people: people.map((p) => ({ id: p.id, email: p.email, name: p.full_name, role: p.role })), teams },
      can: { edit: CAN_APPROVE.includes(u.role), manage, author: CAN_AUTHOR.includes(u.role), run: CAN_RUN.includes(u.role) },
    });
  });

  const patchSetup = async (res: Response, a: Application, part: Partial<Application['setup']>) => {
    return d.registry(res).updateApplication(a.id, { setup: { ...(a.setup ?? {}), ...part } });
  };

  // Step 1: basic details.
  app.put('/api/apps/:id/setup/basic', need(CAN_APPROVE), async (req, res) => {
    const b = z.object({
      name: z.string().trim().min(2).max(80), code: codeSchema, description: z.string().trim().max(300).default(''),
      appType: z.enum(['web', 'mobile', 'api', 'desktop']), tech: techSchema.default({}), tags: tagsSchema.default([]),
    }).strict().parse(req.body ?? {});
    const a = await appOf(res, req);
    const changed = (['name', 'code', 'description', 'appType', 'tags'] as const).filter((k) => JSON.stringify((a as any)[k]) !== JSON.stringify(b[k])).concat(JSON.stringify(a.tech) !== JSON.stringify(b.tech) ? ['tech' as never] : []);
    await d.registry(res).updateApplication(a.id, { ...b, stack: [b.tech.frontend, b.tech.backend, b.tech.database].filter(Boolean).join(' · ') || a.stack });
    if (changed.length) await log(req, res, 'application.updated', a.name, { changed });
    res.json({ ok: true });
  });

  // Step 3: integrations (recorded for the Integrations screen; nothing is connected here).
  app.put('/api/apps/:id/setup/integrations', need(CAN_APPROVE), async (req, res) => {
    const b = z.object({ jiraProject: z.string().trim().max(20).regex(/^[A-Za-z0-9_-]*$/, 'A Jira project key uses letters and digits, e.g. FIN').default(''), githubRepo: z.string().trim().max(140).regex(/^([\w.-]+\/[\w.-]+)?$/, 'Write the repository as owner/name').default(''), notes: z.string().trim().max(300).default('') }).strict().parse(req.body ?? {});
    const a = await appOf(res, req);
    await patchSetup(res, a, { integrations: { ...b, jiraProject: b.jiraProject.toUpperCase(), confirmed: true } });
    await log(req, res, 'application.updated', a.name, { changed: ['integrations'] });
    res.json({ ok: true });
  });

  // Step 4: test setup — how tests sign in. Logins themselves are saved through /logins.
  app.put('/api/apps/:id/setup/test', need(CAN_APPROVE), async (req, res) => {
    const b = z.object({ noLogin: z.boolean().default(false), loginPath: z.string().trim().max(200).regex(/^\//, 'The sign-in page path must start with /').default('/login'), successUrlContains: z.string().trim().max(200).default('') }).strict().parse(req.body ?? {});
    const a = await appOf(res, req);
    await d.registry(res).updateApplication(a.id, {
      loginRecipe: { ...(a.loginRecipe ?? {}), path: b.loginPath, ...(b.successUrlContains ? { successUrlContains: b.successUrlContains } : { successUrlContains: undefined }) },
      setup: { ...(a.setup ?? {}), testSetup: { noLogin: b.noLogin } },
    });
    await log(req, res, 'application.updated', a.name, { changed: ['testSetup'] });
    res.json({ ok: true });
  });

  // Step 5: test data — notes, and an optional plan that prepares data through the application's API.
  app.put('/api/apps/:id/setup/test-data', need(CAN_APPROVE), async (req, res) => {
    const b = z.object({ notes: z.string().trim().max(2000).default(''), seedPlan: z.unknown().nullable().default(null), seedBeforeRuns: z.boolean().default(false) }).strict().parse(req.body ?? {});
    let plan: unknown = null;
    if (b.seedPlan != null) {
      const p = seedPlanSchema.safeParse(typeof b.seedPlan === 'string' ? (() => { try { return JSON.parse(b.seedPlan as string); } catch { throw new AuthError('The test data plan is not valid JSON.', 400); } })() : b.seedPlan);
      if (!p.success) throw new AuthError('The test data plan is not valid: ' + p.error.issues.map((i) => `${i.path.join('.') || 'plan'}: ${i.message}`).slice(0, 3).join('; '), 400);
      plan = p.data;
    }
    if (b.seedBeforeRuns && !plan) throw new AuthError('Add a test data plan first, or leave "prepare before each run" off.', 400);
    const a = await appOf(res, req);
    await patchSetup(res, a, { testData: { notes: b.notes, seedPlan: plan ?? undefined, seedBeforeRuns: b.seedBeforeRuns, confirmed: true } });
    await log(req, res, 'application.updated', a.name, { changed: ['testData'], seedBeforeRuns: b.seedBeforeRuns, planSteps: plan ? (plan as any).steps.length : 0 });
    res.json({ ok: true });
  });

  // Step 6: who may see the application. Changing grants is for owners and admins; others can only confirm.
  app.put('/api/apps/:id/setup/team', need(CAN_APPROVE), async (req, res) => {
    const b = z.object({ userIds: z.array(uuid).max(500).optional(), teamIds: z.array(uuid).max(200).optional() }).strict().parse(req.body ?? {});
    const u = me(res);
    const a = await appOf(res, req);
    if ((b.userIds || b.teamIds) && !CAN_MANAGE.includes(u.role)) throw new AuthError('Only owners and admins can change who may see an application.', 403);
    if (b.userIds || b.teamIds) {
      const users = b.userIds ?? [], teams = b.teamIds ?? [];
      const okU = Number(((await db.query(`SELECT count(*)::int AS n FROM users WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [u.tenantId, users])).rows[0] as any).n);
      const okT = Number(((await db.query(`SELECT count(*)::int AS n FROM teams WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [u.tenantId, teams])).rows[0] as any).n);
      if (okU !== new Set(users).size || okT !== new Set(teams).size) throw new NotFoundError('One of those people or teams is not in this workspace.');
      const before = (await db.query(`SELECT count(*)::int AS n FROM app_grants WHERE tenant_id = $1 AND application_id = $2`, [u.tenantId, a.id])).rows[0] as any;
      await db.tx(async (tx) => {
        await tx.query(`DELETE FROM app_grants WHERE tenant_id = $1 AND application_id = $2`, [u.tenantId, a.id]);
        for (const id of new Set(users)) await tx.query(`INSERT INTO app_grants (tenant_id, application_id, user_id, created_by) VALUES ($1,$2,$3,$4)`, [u.tenantId, a.id, id, u.email]);
        for (const id of new Set(teams)) await tx.query(`INSERT INTO app_grants (tenant_id, application_id, team_id, created_by) VALUES ($1,$2,$3,$4)`, [u.tenantId, a.id, id, u.email]);
      });
      await log(req, res, 'grant.changed', a.name, { before: before.n, people: new Set(users).size, teams: new Set(teams).size });
    }
    await patchSetup(res, a, { team: { confirmed: true } });
    res.json({ ok: true });
  });

  // Publish: the application can run. Nothing else changes — no access, no logins, no runs.
  app.post('/api/apps/:id/publish', need(CAN_APPROVE), async (req, res) => {
    const a = await appOf(res, req);
    if (a.status === 'active') throw new ConflictError(`${a.name} is already published.`);
    if (a.status === 'archived') throw new ConflictError(`${a.name} is archived. Restore it first.`);
    const p = await setupProgress(db, me(res).tenantId, a);
    if (!p.canPublish) throw new ConflictError('Finish these steps first: ' + p.steps.filter((x) => x.required && !x.done).map((x) => x.label).join(', ') + '.');
    await d.registry(res).updateApplication(a.id, { status: 'active', setup: { ...(a.setup ?? {}), publishedAt: new Date().toISOString(), publishedBy: me(res).email } });
    await log(req, res, 'application.published', a.name, { percent: p.percent });
    res.json({ ok: true, status: 'active' });
  });

  // Can the QA server reach each environment? A plain GET of the address; nothing is submitted.
  const checks = new Map<string, number>();
  app.post('/api/apps/:id/connectivity', need(CAN_RUN), async (req, res) => {
    const a = await appOf(res, req);
    const key = me(res).tenantId + a.id;
    if ((checks.get(key) ?? 0) > Date.now() - 10_000) throw new ConflictError('A connectivity test just ran. Wait a few seconds.');
    checks.set(key, Date.now());
    const envs = (await new EnvironmentStore(db, me(res).tenantId).forApp(a.id)).filter((e) => e.status === 'active');
    const f = d.fetchImpl ?? fetch;
    const out = await Promise.all(envs.map(async (e) => {
      if (d.blockPrivateTargets && isPrivateTarget(e.baseUrl)) return { id: e.id, name: e.name, url: e.baseUrl, ok: false, error: 'Private or local address: a hosted QA server cannot reach it.' };
      const t0 = Date.now();
      try {
        const r = await f(e.baseUrl, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(10_000), headers: { 'User-Agent': 'DeemonaQA-ConnectivityCheck/1.0' } });
        const ms = Date.now() - t0;
        const ok = r.status < 400 || r.status === 401 || r.status === 403;
        return { id: e.id, name: e.name, url: e.baseUrl, ok, status: r.status, ms, note: r.status >= 300 && r.status < 400 ? 'Redirects to ' + (r.headers.get('location') ?? 'another page') : r.status === 401 || r.status === 403 ? 'Reachable; it asks for sign-in' : undefined };
      } catch (err) {
        const msg = err instanceof Error ? (err.name === 'TimeoutError' ? 'No answer within 10 seconds' : (err as any).cause?.code ?? err.message) : String(err);
        return { id: e.id, name: e.name, url: e.baseUrl, ok: false, ms: Date.now() - t0, error: String(msg) };
      }
    }));
    res.json({ checkedAt: new Date().toISOString(), results: out });
  });

  // Named test suites.
  const suiteBody = z.object({
    name: z.string().trim().min(2).max(60), description: z.string().trim().max(200).default(''),
    filter: z.object({
      types: z.array(z.enum(TEST_TYPES)).max(7).default([]), tags: z.array(z.string().trim().toLowerCase().max(30)).max(30).default([]),
      modules: z.array(z.string().trim().max(80)).max(50).default([]), priorities: z.array(z.enum(PRIORITIES)).max(4).default([]),
      ids: z.array(z.string().trim().toUpperCase().max(40)).max(500).default([]),
    }).strict().refine((f) => f.types.length + f.tags.length + f.modules.length + f.priorities.length + f.ids.length > 0, 'Choose at least one type, tag, module, priority or case.'),
  }).strict();
  app.post('/api/apps/:id/suites', need(CAN_AUTHOR), async (req, res) => {
    const b = suiteBody.parse(req.body ?? {});
    const a = await appOf(res, req);
    try {
      const r = (await db.query(`INSERT INTO app_suites (tenant_id, application_id, name, description, filter, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [me(res).tenantId, a.id, b.name, b.description, JSON.stringify(b.filter), me(res).email])).rows[0] as any;
      await log(req, res, 'suite.created', `${a.name} · ${b.name}`);
      res.status(201).json({ id: r.id });
    } catch (e: any) {
      if (e?.code === '23505' || String(e?.message).includes('unique')) throw new ConflictError(`${a.name} already has a suite called ${b.name}.`);
      throw e;
    }
  });
  app.delete('/api/apps/:id/suites/:sid', need(CAN_AUTHOR), async (req, res) => {
    const a = await appOf(res, req);
    const r = (await db.query(`DELETE FROM app_suites WHERE tenant_id = $1 AND application_id = $2 AND id = $3 RETURNING name`, [me(res).tenantId, a.id, uuid.parse(req.params.sid)])).rows[0] as any;
    if (!r) throw new NotFoundError('Suite not found.');
    await log(req, res, 'suite.deleted', `${a.name} · ${r.name}`);
    res.json({ ok: true });
  });
}

/** Cases of a saved suite: every condition chosen must match (a case listed by id is always in). */
export function matchSuite(filter: { types?: string[]; tags?: string[]; modules?: string[]; priorities?: string[]; ids?: string[] }, c: { id: string; testType?: string; tags?: string[]; section: string; priority?: string }): boolean {
  if (filter.ids?.includes(c.id.toUpperCase())) return true;
  const conds = [
    filter.types?.length ? filter.types.includes(c.testType ?? 'functional') : null,
    filter.tags?.length ? (c.tags ?? []).some((t) => filter.tags!.includes(t.toLowerCase())) : null,
    filter.modules?.length ? filter.modules.some((m) => m.toLowerCase() === c.section.toLowerCase()) : null,
    filter.priorities?.length ? filter.priorities.includes(c.priority ?? 'medium') : null,
  ].filter((x) => x !== null);
  return conds.length > 0 && conds.every(Boolean);
}
