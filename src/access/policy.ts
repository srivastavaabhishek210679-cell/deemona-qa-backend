import { z } from 'zod';
import type { Db } from '../db/index.js';
import type { Role } from '../registry/service.js';

export const ENVIRONMENTS = ['production', 'uat', 'staging', 'development', 'other'] as const;
const roleEnum = z.enum(['owner', 'admin', 'qa_manager', 'qa_lead', 'qa_engineer', 'tester', 'viewer']);

/** A workspace's access rules. The defaults are the strictest that still let a team work. */
export const policySchema = z.object({
  /** When on, people other than owners and admins see only applications granted to them or their teams. */
  appScoped: z.boolean().default(false),
  /** Roles that may run tests in each environment. Owners can always run. */
  envRun: z.object({
    production: z.array(roleEnum).default(['owner', 'admin', 'qa_manager', 'qa_lead']),
    uat: z.array(roleEnum).default(['owner', 'admin', 'qa_manager', 'qa_lead', 'qa_engineer', 'tester']),
    staging: z.array(roleEnum).default(['owner', 'admin', 'qa_manager', 'qa_lead', 'qa_engineer', 'tester']),
    development: z.array(roleEnum).default(['owner', 'admin', 'qa_manager', 'qa_lead', 'qa_engineer', 'tester']),
    other: z.array(roleEnum).default(['owner', 'admin', 'qa_manager', 'qa_lead', 'qa_engineer', 'tester']),
  }).prefault({}),
  /** A second owner or admin must approve role changes, deactivations, MFA resets and policy changes. */
  criticalApproval: z.boolean().default(false),
  /** Who must use two-step sign-in. */
  mfaRequired: z.enum(['off', 'admins', 'all']).default('off'),
  /** How long a sign-in lasts, and how long it may sit unused. */
  sessionDays: z.number().int().min(1).max(30).default(14),
  idleMinutes: z.number().int().min(0).max(1440).default(0),
}).strict();
export type Policy = z.infer<typeof policySchema>;
export const DEFAULT_POLICY: Policy = policySchema.parse({});

export async function loadPolicy(db: Db, tenantId: string): Promise<Policy> {
  const r = (await db.query(`SELECT body FROM access_policies WHERE tenant_id = $1`, [tenantId])).rows[0] as any;
  const p = policySchema.safeParse({ ...(r?.body ?? {}) });
  return p.success ? p.data : DEFAULT_POLICY;
}

export async function savePolicy(db: Db, tenantId: string, p: Policy, by: string): Promise<void> {
  // Owners can always run anywhere, whatever is saved.
  for (const e of ENVIRONMENTS) if (!p.envRun[e].includes('owner')) p.envRun[e].unshift('owner');
  await db.query(`INSERT INTO access_policies (tenant_id, body, updated_by, updated_at) VALUES ($1,$2,$3,now())
    ON CONFLICT (tenant_id) DO UPDATE SET body = EXCLUDED.body, updated_by = EXCLUDED.updated_by, updated_at = now()`, [tenantId, JSON.stringify(p), by]);
}

export const mfaRequiredFor = (p: Policy, role: Role) => p.mfaRequired === 'all' || (p.mfaRequired === 'admins' && (role === 'owner' || role === 'admin'));
export const mayRunIn = (p: Policy, role: Role, environment: string) => role === 'owner' || (p.envRun[(ENVIRONMENTS as readonly string[]).includes(environment) ? environment as (typeof ENVIRONMENTS)[number] : 'other'] ?? []).includes(role);

/** The applications a person may see: null means all. Owners and admins always see everything. */
export async function allowedApps(db: Db, tenantId: string, userId: string, role: Role, p: Policy): Promise<string[] | null> {
  if (!p.appScoped || role === 'owner' || role === 'admin') return null;
  const { rows } = await db.query(
    `SELECT DISTINCT g.application_id FROM app_grants g
      WHERE g.tenant_id = $1 AND (g.user_id = $2 OR g.team_id IN (SELECT team_id FROM team_members WHERE user_id = $2))`, [tenantId, userId]);
  return rows.map((r: any) => r.application_id as string);
}
