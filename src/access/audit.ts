import type { Db } from '../db/index.js';

/** Writes one line to the audit log. Never throws: a failed log line must not undo the action. */
export async function audit(db: Db, tenantId: string, actor: string, action: string, target: string, detail: Record<string, unknown> = {}, ip = ''): Promise<void> {
  await db.query(`INSERT INTO audit_events (tenant_id, actor, action, target, detail, ip) VALUES ($1,$2,$3,$4,$5,$6)`,
    [tenantId, actor.slice(0, 200), action.slice(0, 60), target.slice(0, 300), JSON.stringify(detail), ip.slice(0, 64)]).catch(() => undefined);
}

export const AUDIT_GROUPS: Record<string, string[]> = {
  signin: ['auth.login', 'auth.login_failed', 'auth.logout', 'auth.mfa_failed', 'session.revoked', 'session.revoked_all'],
  users: ['user.invited', 'user.invite_resent', 'user.role_changed', 'user.updated', 'user.deactivated', 'user.reactivated', 'user.removed'],
  access: ['policy.changed', 'grant.added', 'grant.removed', 'team.created', 'team.updated', 'team.deleted', 'team.members_changed'],
  security: ['mfa.enabled', 'mfa.disabled', 'mfa.reset', 'mfa.recovery_used', 'password.changed'],
  approvals: ['approval.requested', 'approval.approved', 'approval.rejected', 'approval.cancelled', 'approval.failed'],
};
