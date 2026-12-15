import type { Db } from '../db/index.js';
import { ConflictError, NotFoundError } from '../registry/service.js';

export const ENV_KINDS = ['production', 'uat', 'staging', 'development', 'other'] as const;
export type EnvKind = (typeof ENV_KINDS)[number];

export interface AppEnvironment {
  id: string; applicationId: string; applicationName: string; name: string; kind: EnvKind; baseUrl: string;
  status: 'active' | 'inactive'; notes: string; primary: boolean; createdAt: string;
}

const fromRow = (r: any): AppEnvironment => ({
  id: r.id, applicationId: r.application_id, applicationName: r.app_name ?? '', name: r.name, kind: r.kind, baseUrl: r.base_url,
  status: r.status, notes: r.notes, primary: r.is_primary, createdAt: new Date(r.created_at).toISOString(),
});

/** The places each application can be tested. The primary one is the application's own address. */
export class EnvironmentStore {
  constructor(private readonly db: Db, private readonly tenantId: string) {}

  async list(allowedApps: string[] | null = null): Promise<AppEnvironment[]> {
    const { rows } = await this.db.query(
      `SELECT e.*, a.name AS app_name FROM app_environments e JOIN applications a ON a.id = e.application_id
        WHERE e.tenant_id = $1 AND a.status <> 'archived' AND ($2::uuid[] IS NULL OR e.application_id = ANY($2::uuid[]))
        ORDER BY a.name, e.is_primary DESC, array_position(ARRAY['production','uat','staging','development','other'], e.kind), e.name`, [this.tenantId, allowedApps]);
    return rows.map(fromRow);
  }

  async forApp(applicationId: string): Promise<AppEnvironment[]> {
    return (await this.list()).filter((e) => e.applicationId === applicationId);
  }

  async get(id: string): Promise<AppEnvironment> {
    const r = (await this.db.query(`SELECT e.*, a.name AS app_name FROM app_environments e JOIN applications a ON a.id = e.application_id WHERE e.tenant_id = $1 AND e.id = $2`, [this.tenantId, id])).rows[0];
    if (!r) throw new NotFoundError('Environment not found.');
    return fromRow(r);
  }

  async create(applicationId: string, v: { name: string; kind: EnvKind; baseUrl: string; status: 'active' | 'inactive'; notes: string }, by: string): Promise<AppEnvironment> {
    try {
      const r = (await this.db.query(`INSERT INTO app_environments (tenant_id, application_id, name, kind, base_url, status, notes, created_by)
        SELECT $1, id, $3, $4, $5, $6, $7, $8 FROM applications WHERE tenant_id = $1 AND id = $2 RETURNING id`,
        [this.tenantId, applicationId, v.name, v.kind, v.baseUrl, v.status, v.notes, by])).rows[0] as any;
      if (!r) throw new NotFoundError('Application not found.');
      return this.get(r.id);
    } catch (e: any) {
      if (e?.code === '23505' || String(e?.message).includes('unique')) throw new ConflictError(`This application already has an environment called ${v.name}.`);
      throw e;
    }
  }

  /** Changes an environment. Changing the primary one also changes the application's own address. */
  async update(id: string, v: Partial<{ name: string; kind: EnvKind; baseUrl: string; status: 'active' | 'inactive'; notes: string }>): Promise<{ before: AppEnvironment; after: AppEnvironment }> {
    const before = await this.get(id);
    const next = { ...before, ...Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined)) } as AppEnvironment;
    if (before.primary && next.status === 'inactive') throw new ConflictError('The primary environment cannot be inactive. Mark the application inactive instead.');
    try {
      await this.db.tx(async (t) => {
        await t.query(`UPDATE app_environments SET name = $3, kind = $4, base_url = $5, status = $6, notes = $7 WHERE tenant_id = $1 AND id = $2`,
          [this.tenantId, id, next.name, next.kind, next.baseUrl, next.status, next.notes]);
        if (before.primary) await t.query(`UPDATE applications SET base_url = $3, environment = $4 WHERE tenant_id = $1 AND id = $2`, [this.tenantId, before.applicationId, next.baseUrl, next.kind]);
      });
    } catch (e: any) {
      if (e?.code === '23505' || String(e?.message).includes('unique')) throw new ConflictError(`This application already has an environment called ${next.name}.`);
      throw e;
    }
    return { before, after: await this.get(id) };
  }

  async remove(id: string): Promise<AppEnvironment> {
    const e = await this.get(id);
    if (e.primary) throw new ConflictError("The primary environment is the application's own address and cannot be deleted.");
    await this.db.query(`DELETE FROM app_environments WHERE tenant_id = $1 AND id = $2`, [this.tenantId, id]);
    return e;
  }
}
