import type { Express, NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { AuthError, type AuthService, type ClientInfo, type SessionUser } from '../auth/service.js';
import type { Db } from '../db/index.js';
import { ConflictError, NotFoundError, type Role } from '../registry/service.js';
import { CAN_MANAGE, CAN_TEAMS, PERMISSIONS, ROLES, ROLE_LABEL, ROLE_SUMMARY, canAssign } from './../access/roles.js';
import { ENVIRONMENTS, mfaRequiredFor, policySchema, savePolicy, type Policy } from '../access/policy.js';
import { AUDIT_GROUPS, audit } from '../access/audit.js';

type Need = (roles?: Role[]) => (req: Request, res: Response, next: NextFunction) => Promise<void>;
export interface AccessDeps {
  db: Db;
  auth: AuthService;
  need: Need;
  me: (res: Response) => SessionUser;
  publicUser: (u: SessionUser, p?: Policy) => unknown;
  policyOf: (res: Response) => Policy;
  clientOf: (req: Request) => ClientInfo;
  scope: (res: Response) => string[] | null;
  /** Tells the owners and admins that a critical change waits for them. */
  notifyApproval?: (tenantId: string, summary: string, by: string) => Promise<void>;
}

const uuid = z.string().uuid();
const roleEnum = z.enum(['owner', 'admin', 'qa_manager', 'qa_lead', 'qa_engineer', 'tester', 'viewer']);
const ADMINS: Role[] = ['owner', 'admin'];

/** The critical changes a second owner or admin approves when the workspace asks for that. */
const criticalAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('user.role'), userId: uuid, role: roleEnum }),
  z.object({ action: z.literal('user.deactivate'), userId: uuid }),
  z.object({ action: z.literal('user.remove'), userId: uuid }),
  z.object({ action: z.literal('user.mfa_reset'), userId: uuid }),
  z.object({ action: z.literal('policy.change'), policy: policySchema }),
]);
type Critical = z.infer<typeof criticalAction>;

/**
 * Team & Access Management: people, roles, teams, application grants, access policies, approvals for
 * critical changes, the audit log, sign-in sessions and two-step sign-in.
 */
export function registerAccessRoutes(app: Express, d: AccessDeps): void {
  const { db, auth, need, me } = d;
  const ip = (req: Request) => req.ip ?? '';
  const log = (req: Request, res: Response, action: string, target: string, detail: Record<string, unknown> = {}) =>
    audit(db, me(res).tenantId, me(res).email, action, target, detail, ip(req));

  const activeAdmins = async (tenantId: string) =>
    (await db.query(`SELECT id, role FROM users WHERE tenant_id = $1 AND role IN ('owner','admin') AND disabled_at IS NULL AND password_hash IS NOT NULL`, [tenantId])).rows as { id: string; role: Role }[];
  const ownerCount = async (tenantId: string) =>
    Number((await db.query(`SELECT count(*)::int AS n FROM users WHERE tenant_id = $1 AND role = 'owner' AND disabled_at IS NULL`, [tenantId])).rows[0]?.n ?? 0);

  /**
   * Checks that the actor may make this change now. Run when it is asked for and again when it is
   * approved, because things may have changed in between.
   */
  const checkCritical = async (tenantId: string, actor: { userId: string; role: Role; mfa?: boolean }, c: Critical) => {
    if (c.action === 'policy.change') {
      if (!ADMINS.includes(actor.role)) throw new AuthError('Only owners and admins can change access policies.', 403);
      if (c.policy.criticalApproval && (await activeAdmins(tenantId)).length < 2)
        throw new ConflictError('Approval for critical actions needs at least two active owners or admins, so someone can approve.');
      return `Change access policies`;
    }
    const u = await auth.member(tenantId, c.userId);
    if (u.id === actor.userId) throw new ConflictError('You cannot do this to your own account. Ask another owner or admin.');
    if (!canAssign(actor.role, u.role)) throw new AuthError(`Only an owner can change an ${ROLE_LABEL[u.role as Role]}.`, 403);
    const who = u.full_name ? `${u.full_name} (${u.email})` : u.email;
    const lastOwner = u.role === 'owner' && (await ownerCount(tenantId)) <= 1;
    switch (c.action) {
      case 'user.role':
        if (!canAssign(actor.role, c.role)) throw new AuthError(`Only an owner can make someone ${ROLE_LABEL[c.role]}.`, 403);
        if (u.role === c.role) throw new ConflictError(`${who} is already ${ROLE_LABEL[c.role]}.`);
        if (lastOwner) throw new ConflictError('This is the only owner. Make someone else an owner first.');
        return `Change ${who} from ${ROLE_LABEL[u.role as Role]} to ${ROLE_LABEL[c.role]}`;
      case 'user.deactivate':
        if (lastOwner) throw new ConflictError('This is the only owner and cannot be deactivated.');
        if (u.disabled_at) throw new ConflictError(`${who} is already deactivated.`);
        return `Deactivate ${who}`;
      case 'user.remove':
        if (lastOwner) throw new ConflictError('This is the only owner and cannot be removed.');
        return `Remove ${who} from the workspace`;
      case 'user.mfa_reset':
        if (!u.mfa_enabled_at) throw new ConflictError(`${who} does not use two-step sign-in.`);
        return `Reset two-step sign-in for ${who}`;
    }
  };

  const runCritical = async (tenantId: string, by: string, c: Critical) => {
    switch (c.action) {
      case 'user.role': {
        const u = await auth.member(tenantId, c.userId);
        await auth.setRole(tenantId, c.userId, c.role);
        await auth.revokeAll(c.userId); // the new rights take effect at their next sign-in
        await audit(db, tenantId, by, 'user.role_changed', u.email, { from: u.role, to: c.role });
        return;
      }
      case 'user.deactivate': {
        const u = await auth.member(tenantId, c.userId);
        await auth.setDisabled(tenantId, c.userId, true, by);
        await audit(db, tenantId, by, 'user.deactivated', u.email);
        return;
      }
      case 'user.remove': {
        const u = await auth.member(tenantId, c.userId);
        await auth.remove(tenantId, c.userId);
        await audit(db, tenantId, by, 'user.removed', u.email, { role: u.role });
        return;
      }
      case 'user.mfa_reset': {
        const u = await auth.member(tenantId, c.userId);
        await auth.mfaClear(c.userId);
        await auth.revokeAll(c.userId);
        await audit(db, tenantId, by, 'mfa.reset', u.email);
        return;
      }
      case 'policy.change': {
        const before = (await db.query(`SELECT body FROM access_policies WHERE tenant_id = $1`, [tenantId])).rows[0] as any;
        await savePolicy(db, tenantId, c.policy, by);
        await audit(db, tenantId, by, 'policy.changed', 'access policies', { before: before?.body ?? {}, after: c.policy });
        return;
      }
    }
  };

  /** Does it now, or (when the workspace asks for two people) files it for another owner or admin. */
  const critical = async (req: Request, res: Response, c: Critical, alwaysNow = false) => {
    const u = me(res);
    const summary = await checkCritical(u.tenantId, u, c);
    if (d.policyOf(res).criticalApproval && !alwaysNow) {
      const dup = (await db.query(`SELECT id FROM approval_requests WHERE tenant_id = $1 AND status = 'pending' AND expires_at > now() AND payload = $2::jsonb`, [u.tenantId, JSON.stringify(c)])).rows[0] as any;
      if (dup) throw new ConflictError('The same change is already waiting for approval.');
      const id = (await db.query(`INSERT INTO approval_requests (tenant_id, action, payload, summary, requested_by, requested_by_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [u.tenantId, c.action, JSON.stringify(c), summary, u.email, u.userId])).rows[0] as any;
      await log(req, res, 'approval.requested', summary, { approvalId: id.id });
      void d.notifyApproval?.(u.tenantId, summary, u.email).catch(() => undefined);
      res.status(202).json({ pending: true, approvalId: id.id, message: `Sent for approval: ${summary}. Another owner or admin must approve it.` });
      return;
    }
    await runCritical(u.tenantId, u.email, c);
    res.json({ ok: true, message: summary });
  };

  // ---- the page ----
  app.get('/api/team', need(), async (_req, res) => {
    res.json({ members: await auth.team(me(res).tenantId) });
  });

  app.get('/api/access', need(), async (_req, res) => {
    const u = me(res);
    const t = u.tenantId;
    const manage = CAN_MANAGE.includes(u.role);
    const policy = d.policyOf(res);
    const members = await auth.team(t);
    const teams = (await db.query(
      `SELECT t.id, t.name, t.description, t.lead_user_id, t.created_at,
              COALESCE(ARRAY(SELECT user_id FROM team_members m WHERE m.team_id = t.id), '{}') AS members,
              COALESCE(ARRAY(SELECT application_id FROM app_grants g WHERE g.team_id = t.id), '{}') AS apps
         FROM teams t WHERE t.tenant_id = $1 ORDER BY t.name`, [t])).rows as any[];
    const userApps = (await db.query(`SELECT user_id, application_id FROM app_grants WHERE tenant_id = $1 AND user_id IS NOT NULL`, [t])).rows as any[];
    const appsList = (await db.query(`SELECT id, name, environment, status FROM applications WHERE tenant_id = $1 AND status <> 'archived' ORDER BY name`, [t])).rows as any[];
    const teamsOf = new Map<string, string[]>();
    for (const tm of teams) for (const m of tm.members) teamsOf.set(m, [...(teamsOf.get(m) ?? []), tm.id]);
    const since = Date.now() - 30 * 86_400_000;
    const pending = Number((await db.query(`SELECT count(*)::int AS n FROM approval_requests WHERE tenant_id = $1 AND status = 'pending' AND expires_at > now()`, [t])).rows[0]?.n ?? 0);
    const activity = manage
      ? ((await db.query(`SELECT at, actor, action, target, detail FROM audit_events WHERE tenant_id = $1 AND action NOT IN ('auth.logout') ORDER BY at DESC LIMIT 8`, [t])).rows as any[])
      : [];
    const scoped = d.scope(res);
    res.json({
      me: { id: u.userId, role: u.role, mfa: Boolean(u.mfa) },
      kpi: {
        users: members.filter((m) => m.status !== 'disabled').length, invited: members.filter((m) => m.status === 'invited').length,
        teams: teams.length, roles: ROLES.length, applications: scoped ? scoped.length : appsList.length,
        environments: new Set(appsList.map((a) => a.environment)).size,
        active: members.filter((m) => m.status === 'active' && m.lastLoginAt && Date.parse(m.lastLoginAt) >= since).length,
        disabled: members.filter((m) => m.status === 'disabled').length, mfa: members.filter((m) => m.mfa).length, pendingApprovals: pending,
      },
      users: members.map((m) => ({ ...m, teams: teamsOf.get(m.id) ?? [], apps: manage ? userApps.filter((g) => g.user_id === m.id).map((g) => g.application_id) : [] })),
      teams: teams.map((tm) => ({ id: tm.id, name: tm.name, description: tm.description, leadId: tm.lead_user_id, members: tm.members, apps: manage ? tm.apps : [], createdAt: tm.created_at })),
      roles: ROLES.map((r) => ({ id: r, label: ROLE_LABEL[r], summary: ROLE_SUMMARY[r], users: members.filter((m) => m.role === r && m.status !== 'disabled').length })),
      permissions: PERMISSIONS,
      applications: manage ? appsList.map((a) => ({ id: a.id, name: a.name, environment: a.environment })) : [],
      environments: ENVIRONMENTS,
      policy: manage ? policy : { appScoped: policy.appScoped, mfaRequired: policy.mfaRequired, criticalApproval: policy.criticalApproval },
      sso: { configured: false, note: 'Single sign-on (SAML / OIDC) is not set up on this copy. Email and password with two-step sign-in is used.' },
      activity: activity.map((a) => ({ at: a.at, actor: a.actor, action: a.action, target: a.target })),
      can: { manage, teams: CAN_TEAMS.includes(u.role), owner: u.role === 'owner' },
    });
  });

  // ---- people ----
  app.post('/api/access/invite', need(CAN_MANAGE), async (req, res) => {
    const b = z.object({ email: z.string().trim().min(3).max(254), role: roleEnum.exclude(['owner']), fullName: z.string().trim().max(120).optional(), teamIds: z.array(uuid).max(20).default([]) }).parse(req.body ?? {});
    if (!canAssign(me(res).role, b.role)) throw new AuthError(`Only an owner can invite an ${ROLE_LABEL[b.role]}.`, 403);
    const id = await auth.invite(me(res).tenantId, b.email, b.role, b.fullName);
    for (const tid of b.teamIds) await db.query(`INSERT INTO team_members (team_id, user_id) SELECT id, $3 FROM teams WHERE tenant_id = $1 AND id = $2 ON CONFLICT DO NOTHING`, [me(res).tenantId, tid, id]);
    await log(req, res, 'user.invited', b.email.toLowerCase(), { role: b.role });
    res.json({ ok: true, id });
  });
  // Kept for the old screen.
  app.post('/api/team/invite', need(CAN_MANAGE), async (req, res) => {
    const b = z.object({ email: z.string().trim().min(3).max(254), role: roleEnum.exclude(['owner']) }).parse(req.body ?? {});
    if (!canAssign(me(res).role, b.role)) throw new AuthError('Only an owner can invite an admin.', 403);
    await auth.invite(me(res).tenantId, b.email, b.role);
    await log(req, res, 'user.invited', b.email.toLowerCase(), { role: b.role });
    res.json({ ok: true });
  });

  app.patch('/api/access/users/:uid', need(CAN_MANAGE), async (req, res) => {
    const uid = uuid.parse(req.params.uid);
    const b = z.object({ role: roleEnum.optional(), fullName: z.string().trim().max(120).optional(), designation: z.string().trim().max(120).optional() }).parse(req.body ?? {});
    const u = await auth.member(me(res).tenantId, uid);
    if (b.fullName !== undefined || b.designation !== undefined) {
      if (uid !== me(res).userId && !canAssign(me(res).role, u.role)) throw new AuthError('Only an owner can edit an owner or admin.', 403);
      await auth.setProfile(me(res).tenantId, uid, { fullName: b.fullName, designation: b.designation });
      await log(req, res, 'user.updated', u.email, { fullName: b.fullName, designation: b.designation });
    }
    if (b.role && b.role !== u.role) { await critical(req, res, { action: 'user.role', userId: uid, role: b.role }); return; }
    res.json({ ok: true });
  });

  app.post('/api/access/users/:uid/:verb', need(CAN_MANAGE), async (req, res) => {
    const uid = uuid.parse(req.params.uid);
    const verb = z.enum(['deactivate', 'reactivate', 'remove', 'resend', 'reset-mfa', 'signout']).parse(req.params.verb);
    const t = me(res).tenantId;
    const u = await auth.member(t, uid);
    if (verb === 'deactivate') return critical(req, res, { action: 'user.deactivate', userId: uid });
    if (verb === 'remove') return critical(req, res, { action: 'user.remove', userId: uid });
    if (verb === 'reset-mfa') return critical(req, res, { action: 'user.mfa_reset', userId: uid });
    if (uid !== me(res).userId && !canAssign(me(res).role, u.role)) throw new AuthError('Only an owner can change an owner or admin.', 403);
    if (verb === 'reactivate') {
      if (!u.disabled_at) throw new ConflictError('This person is already active.');
      await auth.setDisabled(t, uid, false, me(res).email);
      await log(req, res, 'user.reactivated', u.email);
    } else if (verb === 'resend') {
      await auth.resendInvite(t, uid);
      await log(req, res, 'user.invite_resent', u.email);
    } else {
      const n = await auth.revokeAll(uid);
      await log(req, res, 'session.revoked_all', u.email, { sessions: n });
    }
    res.json({ ok: true });
  });

  app.get('/api/access/users/:uid/activity', need(CAN_MANAGE), async (req, res) => {
    const u = await auth.member(me(res).tenantId, uuid.parse(req.params.uid));
    const rows = (await db.query(`SELECT at, actor, action, target, ip FROM audit_events WHERE tenant_id = $1 AND (actor = $2 OR target = $2) ORDER BY at DESC LIMIT 100`, [me(res).tenantId, u.email])).rows;
    res.json({ email: u.email, sessions: await auth.sessions(u.id), events: rows });
  });

  // Applications a person may see (application-level access).
  app.put('/api/access/users/:uid/apps', need(CAN_MANAGE), async (req, res) => {
    const uid = uuid.parse(req.params.uid);
    const b = z.object({ appIds: z.array(uuid).max(500) }).parse(req.body ?? {});
    const u = await auth.member(me(res).tenantId, uid);
    const changes = await setGrants(me(res).tenantId, 'user_id', uid, b.appIds, me(res).email);
    if (changes.added.length || changes.removed.length) await log(req, res, 'grant.changed', u.email, changes);
    res.json({ ok: true, ...changes });
  });

  const setGrants = async (tenantId: string, col: 'user_id' | 'team_id', id: string, appIds: string[], by: string) => {
    const valid = new Set(((await db.query(`SELECT id FROM applications WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [tenantId, appIds])).rows as any[]).map((r) => r.id as string));
    if (valid.size !== new Set(appIds).size) throw new NotFoundError('One of those applications is not in this workspace.');
    const cur = new Set(((await db.query(`SELECT application_id FROM app_grants WHERE tenant_id = $1 AND ${col} = $2`, [tenantId, id])).rows as any[]).map((r) => r.application_id as string));
    const added = [...valid].filter((a) => !cur.has(a));
    const removed = [...cur].filter((a) => !valid.has(a));
    await db.tx(async (t) => {
      if (removed.length) await t.query(`DELETE FROM app_grants WHERE tenant_id = $1 AND ${col} = $2 AND application_id = ANY($3::uuid[])`, [tenantId, id, removed]);
      for (const a of added) await t.query(`INSERT INTO app_grants (tenant_id, application_id, ${col}, created_by) VALUES ($1,$2,$3,$4)`, [tenantId, a, id, by]);
    });
    return { added, removed };
  };

  // ---- teams ----
  const teamBody = z.object({
    name: z.string().trim().min(2).max(60), description: z.string().trim().max(300).default(''),
    leadId: uuid.nullable().optional(), memberIds: z.array(uuid).max(500).default([]), appIds: z.array(uuid).max(500).optional(),
  });
  const checkMembers = async (tenantId: string, ids: string[]) => {
    const n = Number((await db.query(`SELECT count(*)::int AS n FROM users WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [tenantId, ids])).rows[0]?.n ?? 0);
    if (n !== new Set(ids).size) throw new NotFoundError('One of those people is not in this workspace.');
  };
  const saveTeam = async (req: Request, res: Response, teamId: string | null) => {
    const b = teamBody.parse(req.body ?? {});
    const t = me(res).tenantId;
    if (b.appIds && !CAN_MANAGE.includes(me(res).role)) throw new AuthError('Only owners and admins can change which applications a team may see.', 403);
    const members = [...new Set([...b.memberIds, ...(b.leadId ? [b.leadId] : [])])];
    await checkMembers(t, members);
    let id = teamId;
    const before = id ? ((await db.query(`SELECT user_id FROM team_members WHERE team_id = $1`, [id])).rows as any[]).map((r) => r.user_id as string) : [];
    try {
      if (id) {
        const r = await db.query(`UPDATE teams SET name = $3, description = $4, lead_user_id = $5 WHERE tenant_id = $1 AND id = $2 RETURNING id`, [t, id, b.name, b.description, b.leadId ?? null]);
        if (!r.rows.length) throw new NotFoundError('Team not found.');
      } else {
        id = ((await db.query(`INSERT INTO teams (tenant_id, name, description, lead_user_id) VALUES ($1,$2,$3,$4) RETURNING id`, [t, b.name, b.description, b.leadId ?? null])).rows[0] as any).id as string;
      }
    } catch (e) {
      if (String((e as Error).message).includes('teams_tenant_id_name_key') || (e as any)?.code === '23505') throw new ConflictError(`There is already a team called ${b.name}.`);
      throw e;
    }
    await db.tx(async (tx) => {
      await tx.query(`DELETE FROM team_members WHERE team_id = $1`, [id]);
      for (const m of members) await tx.query(`INSERT INTO team_members (team_id, user_id) VALUES ($1,$2)`, [id, m]);
    });
    await log(req, res, teamId ? 'team.updated' : 'team.created', b.name, { description: b.description });
    const added = members.filter((m) => !before.includes(m)), removed = before.filter((m) => !members.includes(m));
    if (teamId && (added.length || removed.length)) await log(req, res, 'team.members_changed', b.name, { added: added.length, removed: removed.length });
    if (b.appIds) {
      const g = await setGrants(t, 'team_id', id!, b.appIds, me(res).email);
      if (g.added.length || g.removed.length) await log(req, res, 'grant.changed', `team ${b.name}`, g);
    }
    res.json({ ok: true, id });
  };
  app.post('/api/access/teams', need(CAN_TEAMS), (req, res) => saveTeam(req, res, null));
  app.put('/api/access/teams/:tid', need(CAN_TEAMS), (req, res) => saveTeam(req, res, uuid.parse(req.params.tid)));
  app.delete('/api/access/teams/:tid', need(CAN_TEAMS), async (req, res) => {
    const r = (await db.query(`DELETE FROM teams WHERE tenant_id = $1 AND id = $2 RETURNING name`, [me(res).tenantId, uuid.parse(req.params.tid)])).rows[0] as any;
    if (!r) throw new NotFoundError('Team not found.');
    await log(req, res, 'team.deleted', r.name);
    res.json({ ok: true });
  });

  // ---- policies ----
  app.get('/api/access/policy', need(CAN_MANAGE), (_req, res) => {
    res.json({ policy: d.policyOf(res), environments: ENVIRONMENTS });
  });
  app.put('/api/access/policy', need(CAN_MANAGE), async (req, res) => {
    const p = policySchema.parse(req.body ?? {});
    const u = me(res);
    if (mfaRequiredFor(p, u.role) && !u.mfa) throw new ConflictError('Turn on two-step sign-in for your own account first, so you are not locked out.');
    const cur = d.policyOf(res);
    // Turning approval on takes effect at once; every other change while it is on needs a second person.
    await critical(req, res, { action: 'policy.change', policy: p }, !cur.criticalApproval);
  });

  // ---- approvals ----
  app.get('/api/access/approvals', need(CAN_MANAGE), async (req, res) => {
    const status = z.enum(['pending', 'all']).default('pending').parse(req.query.status ?? 'pending');
    await db.query(`UPDATE approval_requests SET status = 'cancelled', note = 'Expired' WHERE tenant_id = $1 AND status = 'pending' AND expires_at <= now()`, [me(res).tenantId]);
    const rows = (await db.query(`SELECT id, action, summary, requested_by, requested_by_id, status, decided_by, decided_at, note, created_at, expires_at FROM approval_requests
      WHERE tenant_id = $1 AND ($2 = 'all' OR status = 'pending') ORDER BY created_at DESC LIMIT 200`, [me(res).tenantId, status])).rows as any[];
    res.json({ approvals: rows.map((r) => ({ id: r.id, action: r.action, summary: r.summary, requestedBy: r.requested_by, mine: r.requested_by_id === me(res).userId, status: r.status, decidedBy: r.decided_by, decidedAt: r.decided_at, note: r.note, createdAt: r.created_at, expiresAt: r.expires_at })) });
  });
  app.post('/api/access/approvals/:aid/:verb', need(CAN_MANAGE), async (req, res) => {
    const verb = z.enum(['approve', 'reject', 'cancel']).parse(req.params.verb);
    const note = z.object({ note: z.string().trim().max(300).default('') }).parse(req.body ?? {}).note;
    const u = me(res);
    const r = (await db.query(`SELECT * FROM approval_requests WHERE tenant_id = $1 AND id = $2`, [u.tenantId, uuid.parse(req.params.aid)])).rows[0] as any;
    if (!r) throw new NotFoundError('Request not found.');
    if (r.status !== 'pending' || new Date(r.expires_at) <= new Date()) throw new ConflictError('This request has already been decided or has expired.');
    const mine = r.requested_by_id === u.userId;
    if (verb === 'cancel') {
      if (!mine) throw new AuthError('Only the person who asked can cancel. Reject it instead.', 403);
    } else if (mine) throw new AuthError('Someone else must approve or reject your own request.', 403);
    const decide = (status: string, n = note) => db.query(`UPDATE approval_requests SET status = $3, decided_by = $4, decided_at = now(), note = $5 WHERE tenant_id = $1 AND id = $2 AND status = 'pending'`, [u.tenantId, r.id, status, u.email, n]);
    if (verb !== 'approve') {
      await decide(verb === 'reject' ? 'rejected' : 'cancelled');
      await log(req, res, verb === 'reject' ? 'approval.rejected' : 'approval.cancelled', r.summary, { approvalId: r.id, note });
      res.json({ ok: true });
      return;
    }
    const c = criticalAction.parse(r.payload);
    try {
      // The requester's rights are checked again (they may have changed), and the approver's too.
      const requester = (await db.query(`SELECT id, role, disabled_at FROM users WHERE tenant_id = $1 AND id = $2`, [u.tenantId, r.requested_by_id])).rows[0] as any;
      if (!requester || requester.disabled_at || !CAN_MANAGE.includes(requester.role)) throw new ConflictError('The person who asked can no longer make this change.');
      await checkCritical(u.tenantId, { userId: requester.id, role: requester.role }, c);
      if (c.action !== 'policy.change') await checkCritical(u.tenantId, u, c);
      else if (!ADMINS.includes(u.role)) throw new AuthError('Only owners and admins can approve policy changes.', 403);
      await runCritical(u.tenantId, r.requested_by, c);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await decide('failed', msg.slice(0, 300));
      await log(req, res, 'approval.failed', r.summary, { approvalId: r.id, reason: msg.slice(0, 300) });
      throw e;
    }
    await decide('approved');
    await log(req, res, 'approval.approved', r.summary, { approvalId: r.id, note });
    res.json({ ok: true });
  });

  // ---- audit ----
  const auditQuery = z.object({
    q: z.string().max(100).default(''), group: z.enum(['', 'signin', 'users', 'access', 'security', 'approvals']).default(''),
    days: z.coerce.number().int().min(1).max(365).default(30), page: z.coerce.number().int().min(1).default(1), size: z.coerce.number().int().min(5).max(200).default(25),
  });
  const auditRows = async (tenantId: string, q: z.infer<typeof auditQuery>, limit: number, offset: number) => {
    const actions = q.group ? AUDIT_GROUPS[q.group]!.concat(q.group === 'access' ? ['grant.changed'] : []) : null;
    const where = `tenant_id = $1 AND at >= now() - make_interval(days => $2) AND ($3::text[] IS NULL OR action = ANY($3::text[]))
      AND ($4 = '' OR actor ILIKE '%' || $4 || '%' OR target ILIKE '%' || $4 || '%' OR action ILIKE '%' || $4 || '%')`;
    const args = [tenantId, q.days, actions, q.q];
    const total = Number((await db.query(`SELECT count(*)::int AS n FROM audit_events WHERE ${where}`, args)).rows[0]?.n ?? 0);
    const rows = (await db.query(`SELECT id, at, actor, action, target, detail, ip FROM audit_events WHERE ${where} ORDER BY at DESC LIMIT ${limit} OFFSET ${offset}`, args)).rows as any[];
    return { total, rows };
  };
  app.get('/api/access/audit', need(CAN_MANAGE), async (req, res) => {
    const q = auditQuery.parse(req.query);
    const { total, rows } = await auditRows(me(res).tenantId, q, q.size, (q.page - 1) * q.size);
    res.json({ total, page: q.page, size: q.size, events: rows });
  });
  app.get('/api/access/audit.csv', need(CAN_MANAGE), async (req, res) => {
    const q = auditQuery.parse(req.query);
    const { rows } = await auditRows(me(res).tenantId, q, 20000, 0);
    // A leading = + - @ would make a spreadsheet run the cell as a formula.
    const cell = (v: unknown) => { let s = typeof v === 'string' ? v : JSON.stringify(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; };
    const csv = ['When,Who,Action,Target,Details,Address', ...rows.map((r) => [new Date(r.at).toISOString(), r.actor, r.action, r.target, r.detail, r.ip].map(cell).join(','))].join('\r\n');
    await log(req, res, 'audit.exported', `${rows.length} events`);
    res.setHeader('Content-Disposition', `attachment; filename="audit-log-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.type('text/csv').send(csv);
  });

  // ---- my sign-ins and two-step sign-in (allowed before two-step setup is finished) ----
  app.get('/api/me/security', need(), async (_req, res) => {
    const u = me(res);
    const sessions = await auth.sessions(u.userId);
    const policy = d.policyOf(res);
    res.json({ mfa: Boolean(u.mfa), mfaRequired: mfaRequiredFor(policy, u.role), sessions: sessions.map((s) => ({ ...s, current: s.id === u.sessionId })), user: d.publicUser(u, policy) });
  });
  app.delete('/api/me/sessions/:sid', need(), async (req, res) => {
    if (!(await auth.revokeSession(me(res).userId, uuid.parse(req.params.sid)))) throw new NotFoundError('That sign-in has already ended.');
    await log(req, res, 'session.revoked', me(res).email);
    res.json({ ok: true });
  });
  app.post('/api/me/sessions/revoke-others', need(), async (req, res) => {
    const n = await auth.revokeAll(me(res).userId, me(res).sessionId);
    await log(req, res, 'session.revoked_all', me(res).email, { sessions: n, keptCurrent: true });
    res.json({ ok: true, ended: n });
  });
  app.post('/api/me/mfa/setup', need(), async (req, res) => {
    res.json(await auth.mfaSetup(me(res).userId));
  });
  app.post('/api/me/mfa/enable', need(), async (req, res) => {
    const b = z.object({ code: z.string().trim().min(6).max(10) }).parse(req.body ?? {});
    const codes = await auth.mfaEnable(me(res).userId, b.code);
    await log(req, res, 'mfa.enabled', me(res).email);
    res.json({ ok: true, recoveryCodes: codes });
  });
  app.post('/api/me/mfa/disable', need(), async (req, res) => {
    const b = z.object({ password: z.string().min(1).max(200), code: z.string().trim().min(6).max(10) }).parse(req.body ?? {});
    if (mfaRequiredFor(d.policyOf(res), me(res).role)) throw new ConflictError('Your workspace requires two-step sign-in, so it cannot be turned off.');
    await auth.mfaDisable(me(res).userId, b.password, b.code);
    await log(req, res, 'mfa.disabled', me(res).email);
    res.json({ ok: true });
  });
}
