import type { Express, NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { AuthError, type SessionUser } from '../auth/service.js';
import type { Db } from '../db/index.js';
import { ConflictError, NotFoundError, type Role } from '../registry/service.js';
import { audit } from '../access/audit.js';
import { loadPolicy } from '../access/policy.js';
import { EDITORS, SECTIONS, sectionSchemas, type Section } from '../settings/schema.js';
import { changedKeys, getAll, getSection, putSection } from '../settings/store.js';
import { ENV_KINDS, EnvironmentStore } from '../settings/environments.js';
import { applyRetention } from '../settings/retention.js';
import { isPrivateTarget } from './targets.js';
import { priceFor, type Engine } from '../run/jobs.js';
import { BROWSER_LABEL, DEVICE_LABEL } from '../runner/stealth.js';

type Need = (roles?: Role[]) => (req: Request, res: Response, next: NextFunction) => Promise<void>;
export interface SettingsDeps {
  db: Db;
  need: Need;
  me: (res: Response) => SessionUser;
  scope: (res: Response) => string[] | null;
  engine?: Engine;
  blockPrivateTargets?: boolean;
  /** The notification settings without their secret addresses. */
  publicAlerts: (tenantId: string) => Promise<unknown>;
  emailIsReal: boolean;
}

const uuid = z.string().uuid();
const MODEL_LABEL = (m: string) => {
  const x = /claude-(haiku|sonnet|opus|fable)-([\d-]+)/i.exec(m);
  return x ? `Claude ${x[1]!.charAt(0).toUpperCase() + x[1]!.slice(1)} ${x[2]!.replace(/-/g, '.')}` : m;
};
const INTEGRATIONS = [
  { id: 'jira', name: 'Jira', kind: 'Defect tracking' }, { id: 'github', name: 'GitHub', kind: 'CI/CD & code' },
  { id: 'slack', name: 'Slack', kind: 'Messages' }, { id: 'teams', name: 'Microsoft Teams', kind: 'Messages' }, { id: 'testrail', name: 'TestRail', kind: 'Test results' },
];

/** Settings: workspace-wide options, environments, AI, execution, notifications, security summary and usage. */
export function registerSettingsRoutes(app: Express, d: SettingsDeps): void {
  const { db, need, me } = d;
  const can = (role: Role) => Object.fromEntries([...SECTIONS, 'environments', 'notifications', 'integrations'].map((s) => [s, (EDITORS as Record<string, Role[]>)[s]!.includes(role)]));

  app.get('/api/settings', need(), async (_req, res) => {
    const u = me(res);
    const t = u.tenantId;
    const tenant = (await db.query(`SELECT id, name, created_at FROM tenants WHERE id = $1`, [t])).rows[0] as any;
    const sections = await getAll(db, t);
    const engine = d.engine;
    const allowed = engine ? (engine.allowedModels?.length ? engine.allowedModels : [engine.model]) : [];
    const policy = await loadPolicy(db, t);
    const n = async (sql: string, args: unknown[] = [t]) => Number(((await db.query(sql, args)).rows[0] as any)?.n ?? 0);
    const alerts = (await d.publicAlerts(t)) as any;
    const month = `date_trunc('month', now())`;
    const ai30 = (await db.query(`SELECT count(*)::int AS calls, COALESCE(sum(input_tokens + output_tokens), 0)::int AS tokens, sum(cost)::float AS cost FROM ai_activity WHERE tenant_id = $1 AND at >= now() - interval '30 days'`, [t])).rows[0] as any;
    res.json({
      can: can(u.role), role: u.role,
      workspace: { id: tenant.id, code: 'DQA-' + String(tenant.id).replace(/-/g, '').slice(0, 8).toUpperCase(), name: tenant.name, createdAt: tenant.created_at },
      sections,
      ai: {
        configured: Boolean(engine?.aiConfigured), defaultModel: allowed[0] ?? null,
        models: allowed.map((m) => { const p = priceFor(m); return { id: m, label: MODEL_LABEL(m), price: p ? `$${p.input} / $${p.output} per million tokens (input / output)` : 'Price not known to Deemona QA' }; }),
        last30: { calls: ai30.calls, tokens: ai30.tokens, cost: ai30.cost },
      },
      environments: await new EnvironmentStore(db, t).list(d.scope(res)),
      applications: ((await db.query(`SELECT id, name FROM applications WHERE tenant_id = $1 AND status <> 'archived' AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[])) ORDER BY name`, [t, d.scope(res)])).rows as any[]).map((a) => ({ id: a.id, name: a.name })),
      environmentKinds: ENV_KINDS,
      execution: { browsers: BROWSER_LABEL, devices: DEVICE_LABEL, mode: 'This server (hosted runner)' },
      notifications: { ...alerts, emailIsReal: d.emailIsReal },
      integrations: await (async () => {
        const live = new Set(((await db.query(`SELECT DISTINCT provider FROM integrations WHERE tenant_id = $1 AND status = 'connected'`, [t])).rows as any[]).map((r) => r.provider));
        return INTEGRATIONS.map((i) => ({ ...i, connected: i.id === 'slack' ? Boolean(alerts.slackSet) : i.id === 'teams' ? Boolean(alerts.teamsSet) : live.has(i.id),
          note: i.id === 'slack' || i.id === 'teams' ? 'Notifications only, by incoming webhook' : live.has(i.id) ? 'Connected on the Integrations screen' : 'Connect it on the Integrations screen' }));
      })(),
      security: {
        sso: false, mfaRequired: policy.mfaRequired, appScoped: policy.appScoped, criticalApproval: policy.criticalApproval, sessionDays: policy.sessionDays, idleMinutes: policy.idleMinutes,
        users: await n(`SELECT count(*)::int AS n FROM users WHERE tenant_id = $1 AND disabled_at IS NULL`), mfaUsers: await n(`SELECT count(*)::int AS n FROM users WHERE tenant_id = $1 AND disabled_at IS NULL AND mfa_enabled_at IS NOT NULL`),
        auditEvents30d: await n(`SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND at >= now() - interval '30 days'`),
      },
      usage: {
        users: await n(`SELECT count(*)::int AS n FROM users WHERE tenant_id = $1 AND disabled_at IS NULL`),
        applications: await n(`SELECT count(*)::int AS n FROM applications WHERE tenant_id = $1 AND status <> 'archived'`),
        cases: await n(`SELECT count(*)::int AS n FROM scenarios WHERE tenant_id = $1`),
        runsThisMonth: await n(`SELECT count(*)::int AS n FROM runs WHERE tenant_id = $1 AND created_at >= ${month}`),
        resultsThisMonth: await n(`SELECT count(*)::int AS n FROM run_results WHERE tenant_id = $1 AND created_at >= ${month}`),
        evidenceMb: Math.round(await n(`SELECT (COALESCE(sum(size), 0) / 1048576)::int AS n FROM evidence WHERE tenant_id = $1 AND data IS NOT NULL`)),
        aiTokensThisMonth: await n(`SELECT COALESCE(sum(input_tokens + output_tokens), 0)::int AS n FROM ai_activity WHERE tenant_id = $1 AND at >= ${month}`),
      },
    });
  });

  // One section at a time. The whole section is sent; anything not in its shape is refused.
  app.put('/api/settings/:section', need(), async (req, res) => {
    const section = z.enum(SECTIONS as [Section, ...Section[]]).parse(req.params.section);
    const u = me(res);
    if (!EDITORS[section].includes(u.role)) throw new AuthError('Your role can view this part of Settings but not change it.', 403);
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const { workspaceName, ...rest } = raw;
    const value = sectionSchemas[section].parse(rest) as any;
    if (section === 'ai' && value.model) {
      const allowed = d.engine ? (d.engine.allowedModels?.length ? d.engine.allowedModels : [d.engine.model]) : [];
      if (!allowed.includes(value.model)) throw new ConflictError('That model is not allowed on this server. Ask whoever runs the server to add it to QA_AI_MODELS.');
    }
    const before = (await getSection(db, u.tenantId, section)) as Record<string, unknown>;
    const changed = changedKeys(before, value);
    if (section === 'organization' && typeof workspaceName === 'string') {
      const name = z.string().trim().min(2).max(80).parse(workspaceName);
      const cur = ((await db.query(`SELECT name FROM tenants WHERE id = $1`, [u.tenantId])).rows[0] as any).name;
      if (name !== cur) {
        await db.query(`UPDATE tenants SET name = $2 WHERE id = $1`, [u.tenantId, name]);
        changed.unshift('workspaceName');
      }
    }
    await putSection(db, u.tenantId, section, value, u.email);
    if (changed.length) {
      // The organization prompt can be long; record that it changed rather than its text.
      const detail = Object.fromEntries(changed.filter((k) => k !== 'orgPrompt' && k !== 'workspaceName').map((k) => [k, { from: before[k], to: value[k] }]));
      await audit(db, u.tenantId, u.email, 'setting.changed', SECTION_TITLE[section], { changed, ...detail }, req.ip ?? '');
    }
    res.json({ ok: true, value, changed });
  });

  // ---- environments ----
  const urlOk = (raw: string) => {
    let url: URL;
    try { url = new URL(raw); } catch { throw new AuthError('Enter a full address, starting with https://.', 400); }
    if (!/^https?:$/.test(url.protocol)) throw new AuthError('Use an address starting with http:// or https://.', 400);
    if (d.blockPrivateTargets && isPrivateTarget(raw)) throw new AuthError('This copy cannot test addresses on this machine or a private network.', 400);
    return raw.replace(/\/+$/, '');
  };
  const envBody = z.object({
    name: z.string().trim().min(2).max(40), kind: z.enum(ENV_KINDS), baseUrl: z.string().trim().max(500),
    status: z.enum(['active', 'inactive']).default('active'), notes: z.string().trim().max(300).default(''),
  });
  const visible = (res: Response, appId: string) => { const s = d.scope(res); if (s && !s.includes(appId)) throw new NotFoundError('Application not found.'); };
  app.post('/api/settings/environments', need(EDITORS.environments), async (req, res) => {
    const b = envBody.extend({ applicationId: uuid }).parse(req.body ?? {});
    visible(res, b.applicationId);
    const e = await new EnvironmentStore(db, me(res).tenantId).create(b.applicationId, { ...b, baseUrl: urlOk(b.baseUrl) }, me(res).email);
    await audit(db, me(res).tenantId, me(res).email, 'environment.added', `${e.applicationName} · ${e.name}`, { kind: e.kind, baseUrl: e.baseUrl }, req.ip ?? '');
    res.status(201).json({ environment: e });
  });
  app.put('/api/settings/environments/:eid', need(EDITORS.environments), async (req, res) => {
    const b = envBody.partial().parse(req.body ?? {});
    const store = new EnvironmentStore(db, me(res).tenantId);
    visible(res, (await store.get(uuid.parse(req.params.eid))).applicationId);
    const r = await store.update(uuid.parse(req.params.eid), { ...b, baseUrl: b.baseUrl !== undefined ? urlOk(b.baseUrl) : undefined });
    const ch = changedKeys(r.before as any, r.after as any).filter((k) => !['applicationName', 'createdAt'].includes(k));
    if (ch.length) await audit(db, me(res).tenantId, me(res).email, 'environment.changed', `${r.after.applicationName} · ${r.after.name}`, Object.fromEntries(ch.map((k) => [k, { from: (r.before as any)[k], to: (r.after as any)[k] }])), req.ip ?? '');
    res.json({ environment: r.after });
  });
  app.delete('/api/settings/environments/:eid', need(EDITORS.environments), async (req, res) => {
    const store = new EnvironmentStore(db, me(res).tenantId);
    visible(res, (await store.get(uuid.parse(req.params.eid))).applicationId);
    const e = await store.remove(uuid.parse(req.params.eid));
    await audit(db, me(res).tenantId, me(res).email, 'environment.removed', `${e.applicationName} · ${e.name}`, { baseUrl: e.baseUrl }, req.ip ?? '');
    res.json({ ok: true });
  });

  // ---- AI activity log ----
  app.get('/api/settings/ai-activity', need(EDITORS.ai), async (req, res) => {
    const q = z.object({ days: z.coerce.number().int().min(1).max(365).default(30), page: z.coerce.number().int().min(1).default(1) }).parse(req.query);
    const t = me(res).tenantId;
    const total = Number(((await db.query(`SELECT count(*)::int AS n FROM ai_activity WHERE tenant_id = $1 AND at >= now() - make_interval(days => $2)`, [t, q.days])).rows[0] as any)?.n ?? 0);
    const rows = (await db.query(`SELECT x.at, x.actor, x.feature, x.model, x.input_tokens, x.output_tokens, x.cost::float AS cost, x.ok, a.name AS app
      FROM ai_activity x LEFT JOIN applications a ON a.id = x.application_id WHERE x.tenant_id = $1 AND x.at >= now() - make_interval(days => $2)
      ORDER BY x.at DESC LIMIT 50 OFFSET $3`, [t, q.days, (q.page - 1) * 50])).rows;
    const byFeature = (await db.query(`SELECT feature, count(*)::int AS calls, sum(input_tokens + output_tokens)::int AS tokens, sum(cost)::float AS cost FROM ai_activity
      WHERE tenant_id = $1 AND at >= now() - make_interval(days => $2) GROUP BY feature ORDER BY calls DESC`, [t, q.days])).rows;
    res.json({ total, page: q.page, rows, byFeature });
  });

  // ---- retention: what would be removed, and removing it now ----
  app.get('/api/settings/retention/preview', need(), async (_req, res) => {
    const t = me(res).tenantId;
    const r = await getSection(db, t, 'retention');
    const ev = r.evidenceDays ? Number(((await db.query(`SELECT count(*)::int AS n FROM evidence WHERE tenant_id = $1 AND data IS NOT NULL AND kind IN ('screenshot','video','trace') AND created_at < now() - make_interval(days => $2)`, [t, r.evidenceDays])).rows[0] as any).n) : 0;
    const runs = r.runDays ? Number(((await db.query(`SELECT count(*)::int AS n FROM runs WHERE tenant_id = $1 AND status IN ('completed','cancelled','failed') AND created_at < now() - make_interval(days => $2)`, [t, r.runDays])).rows[0] as any).n) : 0;
    res.json({ evidence: ev, runs });
  });
  app.post('/api/settings/retention/apply', need(EDITORS.retention), async (_req, res) => {
    const t = me(res).tenantId;
    await putSection(db, t, 'retention', await getSection(db, t, 'retention'), me(res).email); // make sure the row exists
    const [r] = await applyRetention(db, new Date(), t);
    res.json(r ?? { evidence: 0, runs: 0 });
  });
}

export const SECTION_TITLE: Record<Section, string> = {
  organization: 'Organization Settings', ai: 'AI & Test Generation', execution: 'Test Execution', retention: 'Data & Retention',
  workflow: 'Workflow & Approvals', project: 'Project & Test Settings', customFields: 'Custom Fields',
};
