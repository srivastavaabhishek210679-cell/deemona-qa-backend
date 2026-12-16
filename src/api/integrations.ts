import { createHash, randomBytes } from 'node:crypto';
import type { Express, NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { AuthError, type SessionUser } from '../auth/service.js';
import type { Db } from '../db/index.js';
import { ConflictError, NotFoundError, type Role } from '../registry/service.js';
import { audit } from '../access/audit.js';
import { CAN_AUTHOR, CAN_MANAGE, CAN_RUN } from '../access/roles.js';
import { CATEGORY_LABEL, PROVIDER, PROVIDERS } from '../integrations/catalog.js';
import { IntegrationError, redact } from '../integrations/providers.js';
import type { IntegrationService } from '../integrations/service.js';

type Need = (roles?: Role[]) => (req: Request, res: Response, next: NextFunction) => Promise<void>;
export interface IntegrationDeps {
  db: Db; need: Need; me: (res: Response) => SessionUser; svc: IntegrationService;
  publicAlerts: (tenantId: string) => Promise<any>; emailIsReal: boolean; publicUrl: string;
}
const uuid = z.string().uuid();
export const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

/** Integration errors are the person's to fix (wrong token, wrong URL): they come back as 400s with the reason. */
const wrap = (fn: (req: Request, res: Response) => Promise<void>) => async (req: Request, res: Response) => {
  try { await fn(req, res); } catch (e) {
    if (e instanceof IntegrationError) { res.status(e.status === 404 ? 404 : e.status === 409 ? 409 : 400).json({ error: e.message }); return; }
    throw e;
  }
};

export function registerIntegrationRoutes(app: Express, d: IntegrationDeps): void {
  const { db, need, me, svc } = d;
  const log = (req: Request, res: Response, action: string, target: string, detail: Record<string, unknown> = {}) => audit(db, me(res).tenantId, me(res).email, action, target, detail, req.ip ?? '');
  const settingsSchema = z.record(z.string(), z.union([z.string().trim().max(500), z.array(z.string().trim().max(100)).max(20), z.number()]));
  const syncSchema = z.object({
    pushDefects: z.boolean(), autoIssueOnFailure: z.boolean(), updateOnPass: z.boolean(), attachEvidence: z.boolean(), pullStatus: z.boolean(), results: z.boolean(), stories: z.boolean(),
    events: z.array(z.enum(['run.failed', 'run.passed', 'defect.created'])).max(3),
  }).partial().strict();
  const secretSchema = z.object({ token: z.string().trim().min(4).max(4000), keySid: z.string().trim().max(64).optional() }).strict();

  app.get('/api/integrations', need(), wrap(async (_req, res) => {
    const t = me(res).tenantId;
    const rows = await svc.list(t);
    const alerts = await d.publicAlerts(t);
    const tokens = Number(((await db.query(`SELECT count(*)::int AS n FROM ci_tokens WHERE tenant_id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`, [t])).rows[0] as any).n);
    const managed: Record<string, { connected: boolean; note: string }> = {
      slack: { connected: Boolean(alerts.slackSet), note: alerts.slackSet ? 'Incoming webhook saved · ' + alerts.slackHint : 'Add the incoming webhook in Settings › Notifications' },
      teams: { connected: Boolean(alerts.teamsSet), note: alerts.teamsSet ? 'Webhook saved · ' + alerts.teamsHint : 'Add the webhook in Settings › Notifications' },
      email: { connected: d.emailIsReal, note: d.emailIsReal ? 'Sending through the server\'s email service' : 'Not set up on this server (RESEND_API_KEY, QA_MAIL_FROM)' },
      rest_api: { connected: tokens > 0, note: tokens ? `${tokens} active access token${tokens === 1 ? '' : 's'}` : 'Create an access token to start runs from CI' },
    };
    const total = rows.length + Object.values(managed).filter((m) => m.connected).length;
    res.json({
      kpi: { total, connected: rows.filter((r) => r.status === 'connected').length + Object.values(managed).filter((m) => m.connected).length, setup: rows.filter((r) => r.status === 'setup').length,
        disconnected: rows.filter((r) => r.status === 'disconnected' || r.status === 'error').length, available: PROVIDERS.length },
      categories: CATEGORY_LABEL, catalog: PROVIDERS.map((p) => ({ ...p, managedStatus: p.managed ? managed[p.id] : undefined })),
      integrations: rows, oauth: { jira: svc.jiraOAuthReady }, can: { manage: CAN_MANAGE.includes(me(res).role) },
      callbackUrl: d.publicUrl ? `${d.publicUrl.replace(/\/$/, '')}/api/integrations/oauth/jira/callback` : '',
    });
  }));

  app.post('/api/integrations', need(CAN_MANAGE), wrap(async (req, res) => {
    const b = z.object({ provider: z.string().max(30), name: z.string().trim().min(2).max(60), authMethod: z.enum(['token', 'oauth']).default('token'), settings: settingsSchema.default({}), secret: secretSchema.optional() }).strict().parse(req.body ?? {});
    const { row, signingSecret } = await svc.create(me(res).tenantId, b, me(res).email);
    await log(req, res, 'integration.added', `${PROVIDER[b.provider]?.name} · ${b.name}`, { auth: b.authMethod, tokenSaved: Boolean(b.secret || signingSecret) });
    res.status(201).json({ integration: row, signingSecret });
  }));

  app.put('/api/integrations/:iid', need(CAN_MANAGE), wrap(async (req, res) => {
    const b = z.object({ name: z.string().trim().min(2).max(60).optional(), settings: settingsSchema.optional(), sync: syncSchema.optional() }).strict().parse(req.body ?? {});
    const { before, after } = await svc.update(me(res).tenantId, uuid.parse(req.params.iid), b);
    const changed = [...Object.keys(b.settings ?? {}).filter((k) => JSON.stringify(before.config[k]) !== JSON.stringify(after.config[k])), ...Object.keys(b.sync ?? {}).filter((k) => JSON.stringify((before.sync as any)[k]) !== JSON.stringify((after.sync as any)[k])), ...(b.name && b.name !== before.name ? ['name'] : [])];
    if (changed.length) await log(req, res, 'integration.changed', `${PROVIDER[after.provider]?.name} · ${after.name}`, { changed });
    res.json({ integration: after, retest: before.status === 'connected' && after.status === 'setup' });
  }));

  // Rotation: a new token replaces the old one, which is destroyed.
  app.post('/api/integrations/:iid/secret', need(CAN_MANAGE), wrap(async (req, res) => {
    const id = uuid.parse(req.params.iid);
    const row = await svc.get(me(res).tenantId, id);
    const b = row.provider === 'webhook' ? { token: 'x' } : secretSchema.parse(req.body ?? {});
    const r = await svc.setSecret(me(res).tenantId, id, b);
    await log(req, res, 'integration.rotated', `${PROVIDER[row.provider]?.name} · ${row.name}`);
    res.json({ ok: true, signingSecret: r.signingSecret });
  }));

  app.post('/api/integrations/:iid/test', need(CAN_MANAGE), wrap(async (req, res) => {
    const id = uuid.parse(req.params.iid);
    const row = await svc.get(me(res).tenantId, id);
    try {
      const message = await svc.test(me(res).tenantId, id, me(res).email);
      if (row.status !== 'connected') await log(req, res, 'integration.connected', `${PROVIDER[row.provider]?.name} · ${row.name}`);
      res.json({ ok: true, message });
    } catch (e) {
      res.status(200).json({ ok: false, message: e instanceof Error ? redact(e.message) : 'The test failed.' });
    }
  }));

  app.post('/api/integrations/:iid/disconnect', need(CAN_MANAGE), wrap(async (req, res) => {
    const id = uuid.parse(req.params.iid);
    const row = await svc.get(me(res).tenantId, id);
    await svc.disconnect(me(res).tenantId, id);
    await log(req, res, 'integration.disconnected', `${PROVIDER[row.provider]?.name} · ${row.name}`);
    res.json({ ok: true });
  }));
  app.delete('/api/integrations/:iid', need(CAN_MANAGE), wrap(async (req, res) => {
    const id = uuid.parse(req.params.iid);
    const row = await svc.get(me(res).tenantId, id);
    await svc.remove(me(res).tenantId, id);
    await log(req, res, 'integration.removed', `${PROVIDER[row.provider]?.name} · ${row.name}`);
    res.json({ ok: true });
  }));

  app.get('/api/integrations/:iid/activity', need(), wrap(async (req, res) => {
    const t = me(res).tenantId, id = uuid.parse(req.params.iid);
    await svc.get(t, id);
    const logs = (await db.query(`SELECT at, action, ok, status, ms, detail, actor FROM integration_logs WHERE tenant_id = $1 AND integration_id = $2 ORDER BY at DESC LIMIT 100`, [t, id])).rows;
    const usage = (await db.query(`SELECT action, count(*)::int AS calls, sum(CASE WHEN ok THEN 0 ELSE 1 END)::int AS failed, round(avg(ms))::int AS avg_ms FROM integration_logs WHERE tenant_id = $1 AND integration_id = $2 AND at >= now() - interval '30 days' GROUP BY action ORDER BY calls DESC`, [t, id])).rows;
    const links = (await db.query(`SELECT l.external_key, l.external_url, l.external_status, l.done, l.scenario_external_id, l.created_at, l.synced_at, d.number, a.name AS app FROM issue_links l
      LEFT JOIN defects d ON d.id = l.defect_id JOIN applications a ON a.id = l.application_id WHERE l.tenant_id = $1 AND l.integration_id = $2 ORDER BY l.created_at DESC LIMIT 100`, [t, id])).rows;
    res.json({ logs, usage, links });
  }));

  app.post('/api/integrations/:iid/sync', need(CAN_MANAGE), wrap(async (req, res) => {
    const t = me(res).tenantId;
    await svc.get(t, uuid.parse(req.params.iid));
    res.json({ checked: await svc.syncStatuses(t) });
  }));

  app.post('/api/integrations/:iid/stories', need(CAN_AUTHOR), wrap(async (req, res) => {
    res.json({ stories: await svc.stories(me(res).tenantId, uuid.parse(req.params.iid), me(res).email) });
  }));

  // Send one defect to a tool by hand (for example when pushing defects automatically is off).
  app.post('/api/defects/:id/push', need(CAN_RUN), wrap(async (req, res) => {
    const b = z.object({ integrationId: uuid }).parse(req.body ?? {});
    const t = me(res).tenantId;
    const d0 = (await db.query(`SELECT number FROM defects WHERE tenant_id = $1 AND id = $2`, [t, uuid.parse(req.params.id)])).rows[0] as any;
    if (!d0) throw new NotFoundError('Defect not found.');
    const r = await svc.onDefect(t, uuid.parse(req.params.id), me(res).email, b.integrationId);
    if (!r.length) throw new ConflictError('That integration is not connected, cannot create issues, or already has this defect.');
    if (r[0]!.error) throw new IntegrationError(r[0]!.error);
    await log(req, res, 'defect.pushed', `DEF-${String(d0.number).padStart(4, '0')}`, { issue: r[0]!.key });
    res.json(r[0]);
  }));

  // ---- Jira OAuth 2.0 ----
  const states = new Map<string, { t: string; id: string; actor: string; userId: string; exp: number }>();
  app.post('/api/integrations/:iid/oauth/start', need(CAN_MANAGE), wrap(async (req, res) => {
    const id = uuid.parse(req.params.iid);
    const row = await svc.get(me(res).tenantId, id);
    if (row.provider !== 'jira') throw new IntegrationError('OAuth is offered for Jira only.');
    for (const [k, v] of states) if (v.exp < Date.now()) states.delete(k);
    const state = randomBytes(24).toString('base64url');
    states.set(state, { t: me(res).tenantId, id, actor: me(res).email, userId: me(res).userId, exp: Date.now() + 10 * 60_000 });
    res.json({ url: svc.jiraAuthorizeUrl(state) });
  }));
  app.get('/api/integrations/oauth/jira/callback', need(CAN_MANAGE), async (req, res) => {
    const q = z.object({ state: z.string().max(100), code: z.string().max(2000).optional(), error: z.string().max(200).optional() }).parse(req.query);
    const s = states.get(q.state);
    states.delete(q.state);
    const back = (msg: string) => res.redirect(302, `/#/integrations?oauth=${encodeURIComponent(msg)}`);
    // The answer must come back to the same person in the same workspace, within ten minutes.
    if (!s || s.exp < Date.now() || s.t !== me(res).tenantId || s.userId !== me(res).userId) return back('expired');
    if (q.error || !q.code) return back('cancelled');
    try {
      const site = await svc.jiraFinish(s.t, s.id, q.code, s.actor);
      await audit(db, s.t, s.actor, 'integration.oauth_connected', 'Jira', { site }, req.ip ?? '');
      return back('ok');
    } catch { return back('failed'); }
  });

  // ---- access tokens for CI (REST API) ----
  app.get('/api/api-tokens', need(CAN_MANAGE), async (_req, res) => {
    const rows = (await db.query(`SELECT id, name, hint, app_ids, allow_production, created_by, created_at, expires_at, last_used_at, revoked_at FROM ci_tokens WHERE tenant_id = $1 ORDER BY created_at DESC`, [me(res).tenantId])).rows;
    res.json({ tokens: rows });
  });
  app.post('/api/api-tokens', need(CAN_MANAGE), async (req, res) => {
    const b = z.object({ name: z.string().trim().min(2).max(60), appIds: z.array(uuid).max(200).nullable().default(null), allowProduction: z.boolean().default(false), days: z.number().int().min(1).max(365).nullable().default(90) }).strict().parse(req.body ?? {});
    const t = me(res).tenantId;
    if (b.appIds?.length) {
      const n = Number(((await db.query(`SELECT count(*)::int AS n FROM applications WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [t, b.appIds])).rows[0] as any).n);
      if (n !== new Set(b.appIds).size) throw new NotFoundError('One of those applications is not in this workspace.');
    }
    if (b.allowProduction && me(res).role !== 'owner' && me(res).role !== 'admin') throw new AuthError('Only owners and admins can allow production runs.', 403);
    const token = 'dqa_' + randomBytes(30).toString('base64url');
    await db.query(`INSERT INTO ci_tokens (tenant_id, name, token_hash, hint, app_ids, allow_production, created_by, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7, CASE WHEN $8::int IS NULL THEN NULL ELSE now() + make_interval(days => $8::int) END)`,
      [t, b.name, hashToken(token), '…' + token.slice(-4), b.appIds?.length ? b.appIds : null, b.allowProduction, me(res).email, b.days]);
    await log(req, res, 'api_token.created', b.name, { applications: b.appIds?.length ?? 'all', allowProduction: b.allowProduction, days: b.days });
    res.status(201).json({ token, note: 'Copy it now: it is shown only once.' });
  });
  app.delete('/api/api-tokens/:tid', need(CAN_MANAGE), async (req, res) => {
    const r = (await db.query(`UPDATE ci_tokens SET revoked_at = now() WHERE tenant_id = $1 AND id = $2 AND revoked_at IS NULL RETURNING name`, [me(res).tenantId, uuid.parse(req.params.tid)])).rows[0] as any;
    if (!r) throw new NotFoundError('Token not found or already revoked.');
    await log(req, res, 'api_token.revoked', r.name);
    res.json({ ok: true });
  });
}
