import { randomBytes } from 'node:crypto';
import type { Db } from '../db/index.js';
import { Vault, sha256Hex } from '../crypto/vault.js';

export type Role = 'owner' | 'admin' | 'qa_manager' | 'qa_lead' | 'qa_engineer' | 'tester' | 'viewer';

export interface Application {
  id: string;
  name: string;
  baseUrl: string;
  environment: string;
  stack: string;
  loginRecipe: LoginRecipe;
  /** Pages and controls found by exploring the app (see src/compiler/explore.ts). */
  siteMap: string;
  notes: string;
  description: string;
  /** Only active applications can be run, by hand or on a schedule. */
  status: AppStatus;
  /** Short unique code, e.g. FINANCEOS. */
  code: string;
  appType: AppType;
  tech: AppTech;
  tags: string[];
  setup: AppSetup;
  createdAt: string;
}

/** "setup" is a draft: registered, not yet published, cannot run. */
export type AppStatus = 'setup' | 'active' | 'inactive' | 'archived';
export type AppType = 'web' | 'mobile' | 'api' | 'desktop';
export interface AppTech { frontend?: string; backend?: string; database?: string }
/** What the six-step setup has recorded beyond the application's own fields. */
export interface AppSetup {
  integrations?: { confirmed?: boolean; jiraProject?: string; githubRepo?: string; notes?: string };
  testSetup?: { noLogin?: boolean };
  testData?: { confirmed?: boolean; notes?: string; seedPlan?: unknown; seedBeforeRuns?: boolean };
  team?: { confirmed?: boolean };
  publishedAt?: string;
  publishedBy?: string;
}
export interface CredentialScope { id: string; kind: string }

/** How to sign in to an application's web form. Every field is optional; defaults suit most forms. */
export interface LoginRecipe {
  path?: string;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
  /** Text or URL fragment that shows sign-in worked, e.g. "/dashboard". */
  successUrlContains?: string;
}

export interface CredentialMeta {
  id: string;
  applicationId: string;
  label: string;
  createdAt: string;
  /** Null: every environment except production. */
  environmentId?: string | null;
  environmentName?: string | null;
  environmentKind?: string | null;
}

export interface TestLogin {
  username: string;
  password: string;
}

export class NotFoundError extends Error {}
export class ConflictError extends Error {}

const appFromRow = (r: any): Application => ({
  id: r.id,
  name: r.name,
  baseUrl: r.base_url,
  environment: r.environment,
  stack: r.stack,
  loginRecipe: (r.login_recipe ?? {}) as LoginRecipe,
  siteMap: r.site_map ?? '',
  notes: r.notes ?? '',
  description: r.description ?? '',
  status: (r.status ?? 'active') as AppStatus,
  code: r.code ?? '',
  appType: (r.app_type ?? 'web') as AppType,
  tech: (r.tech ?? {}) as AppTech,
  tags: r.tags ?? [],
  setup: (r.setup ?? {}) as AppSetup,
  createdAt: new Date(r.created_at).toISOString(),
});

/** Platform-level operations that create tenants and users (no tenant context yet). */
export class TenantAdmin {
  constructor(private readonly db: Db) {}

  async createTenant(name: string, ownerEmail: string): Promise<{ tenantId: string; userId: string; token: string }> {
    return this.db.tx(async (t) => {
      const tenant = (await t.query<{ id: string }>('INSERT INTO tenants (name) VALUES ($1) RETURNING id', [name])).rows[0]!;
      const user = (
        await t.query<{ id: string }>(
          `INSERT INTO users (tenant_id, email, role) VALUES ($1, $2, 'owner') RETURNING id`,
          [tenant.id, ownerEmail.toLowerCase()],
        )
      ).rows[0]!;
      const token = await TenantAdmin.insertToken(t, tenant.id, user.id, 'initial owner token');
      return { tenantId: tenant.id, userId: user.id, token };
    });
  }

  async addUser(tenantId: string, email: string, role: Role, tokenLabel = 'api token') {
    return this.db.tx(async (t) => {
      let user;
      try {
        user = (
          await t.query<{ id: string }>(
            'INSERT INTO users (tenant_id, email, role) VALUES ($1, $2, $3) RETURNING id',
            [tenantId, email.toLowerCase(), role],
          )
        ).rows[0]!;
      } catch (e: any) {
        if (String(e?.message).includes('unique') || e?.code === '23505') {
          throw new ConflictError('A user with that email already exists in this workspace.');
        }
        throw e;
      }
      const token = await TenantAdmin.insertToken(t, tenantId, user.id, tokenLabel);
      return { userId: user.id, token };
    });
  }

  private static async insertToken(db: Db, tenantId: string, userId: string, label: string): Promise<string> {
    // The plain token is returned once and only its hash is stored.
    const token = `qa_${randomBytes(24).toString('base64url')}`;
    await db.query(
      'INSERT INTO api_tokens (tenant_id, user_id, token_hash, label) VALUES ($1, $2, $3, $4)',
      [tenantId, userId, sha256Hex(token), label],
    );
    return token;
  }

  async resolveToken(token: string): Promise<{ tenantId: string; userId: string; role: Role } | null> {
    const { rows } = await this.db.query<{ tenant_id: string; user_id: string; role: Role }>(
      `SELECT t.tenant_id, t.user_id, u.role
         FROM api_tokens t JOIN users u ON u.id = t.user_id
        WHERE t.token_hash = $1 AND t.revoked_at IS NULL`,
      [sha256Hex(token)],
    );
    const r = rows[0];
    return r ? { tenantId: r.tenant_id, userId: r.user_id, role: r.role } : null;
  }
}

/**
 * Everything a tenant can do with its applications and credentials.
 * Constructed per request with the caller's tenant id; every statement
 * filters on it, so one tenant can never see or change another's rows.
 */
export const ENV_NAME: Record<string, string> = { production: 'Production', uat: 'UAT', staging: 'Staging', development: 'Development', other: 'Other' };

export class TenantRegistry {
  constructor(
    private readonly db: Db,
    private readonly vault: Vault,
    private readonly tenantId: string,
    /** Applications this person may see. null means every application of the workspace. */
    readonly allowedApps: string[] | null = null,
  ) {}

  async listApplications(): Promise<Application[]> {
    const { rows } = await this.db.query(
      'SELECT * FROM applications WHERE tenant_id = $1 AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[])) ORDER BY name',
      [this.tenantId, this.allowedApps],
    );
    return rows.map(appFromRow);
  }

  async getApplication(id: string): Promise<Application> {
    // Outside the person's allowed applications, an application is "not found", the same as in another workspace.
    if (this.allowedApps && !this.allowedApps.includes(id)) throw new NotFoundError('Application not found.');
    const { rows } = await this.db.query('SELECT * FROM applications WHERE tenant_id = $1 AND id = $2', [
      this.tenantId,
      id,
    ]);
    if (!rows[0]) throw new NotFoundError('Application not found.');
    return appFromRow(rows[0]);
  }

  async createApplication(input: { name: string; baseUrl: string; environment?: string; stack?: string; loginRecipe?: LoginRecipe; description?: string;
    code?: string; appType?: AppType; tech?: AppTech; tags?: string[]; status?: AppStatus }) {
    const code = (input.code || input.name.replace(/[^A-Za-z0-9]/g, '').slice(0, 10) || 'APP').toUpperCase();
    try {
      const { rows } = await this.db.query(
        `INSERT INTO applications (tenant_id, name, base_url, environment, stack, login_recipe, description, code, app_type, tech, tags, status)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12) RETURNING *`,
        [this.tenantId, input.name, input.baseUrl, input.environment ?? 'staging', input.stack ?? '', JSON.stringify(input.loginRecipe ?? {}), input.description ?? '',
          code, input.appType ?? 'web', JSON.stringify(input.tech ?? {}), input.tags ?? [], input.status ?? 'active'],
      );
      // Every application starts with one environment: its own address.
      const env = input.environment ?? 'staging';
      await this.db.query(`INSERT INTO app_environments (tenant_id, application_id, name, kind, base_url, is_primary) VALUES ($1,$2,$3,$4,$5,true)`,
        [this.tenantId, (rows[0] as any).id, ENV_NAME[env] ?? 'Other', env, input.baseUrl]);
      return appFromRow(rows[0]);
    } catch (e: any) {
      if (e?.code === '23505' || String(e?.message).includes('unique')) {
        throw new ConflictError(String(e?.message).includes('applications_code') ? `Another application already uses the code ${code}.` : `An application named "${input.name}" already exists.`);
      }
      throw e;
    }
  }

  async updateApplication(
    id: string,
    patch: Partial<{ name: string; baseUrl: string; environment: string; stack: string; loginRecipe: LoginRecipe; siteMap: string; notes: string; description: string; status: AppStatus;
      code: string; appType: AppType; tech: AppTech; tags: string[]; setup: AppSetup }>,
  ) {
    const current = await this.getApplication(id);
    const next = { ...current, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
    try {
      const { rows } = await this.db.query(
        `UPDATE applications SET name = $3, base_url = $4, environment = $5, stack = $6, login_recipe = $7::jsonb, site_map = $8, notes = $9,
                 description = $10, status = $11, code = $12, app_type = $13, tech = $14, tags = $15, setup = $16
          WHERE tenant_id = $1 AND id = $2 RETURNING *`,
        [this.tenantId, id, next.name, next.baseUrl, next.environment, next.stack, JSON.stringify(next.loginRecipe ?? {}), next.siteMap ?? '', next.notes ?? '', next.description ?? '', next.status ?? 'active',
          (next.code || '').toUpperCase(), next.appType ?? 'web', JSON.stringify(next.tech ?? {}), next.tags ?? [], JSON.stringify(next.setup ?? {})],
      );
      if (patch.baseUrl !== undefined || patch.environment !== undefined) {
        await this.db.query(`UPDATE app_environments SET base_url = $3, kind = $4 WHERE tenant_id = $1 AND application_id = $2 AND is_primary`, [this.tenantId, id, next.baseUrl, next.environment]);
      }
      return appFromRow(rows[0]);
    } catch (e: any) {
      if (e?.code === '23505' || String(e?.message).includes('unique')) {
        throw new ConflictError(String(e?.message).includes('applications_code') ? `Another application already uses the code ${(next.code || '').toUpperCase()}.` : `An application named "${next.name}" already exists.`);
      }
      throw e;
    }
  }

  async deleteApplication(id: string): Promise<void> {
    const { rows } = await this.db.query(
      'DELETE FROM applications WHERE tenant_id = $1 AND id = $2 RETURNING id',
      [this.tenantId, id],
    );
    if (!rows[0]) throw new NotFoundError('Application not found.');
  }

  // ---- Credentials -------------------------------------------------------

  /**
   * Saves a test login. With an environment it is used only there; without one it is used in every
   * environment except production (a production environment only ever uses its own logins).
   */
  async saveCredential(applicationId: string, label: string, login: TestLogin, environmentId: string | null = null): Promise<CredentialMeta> {
    await this.getApplication(applicationId); // confirms it belongs to this tenant
    if (environmentId) {
      const e = (await this.db.query(`SELECT id FROM app_environments WHERE tenant_id = $1 AND application_id = $2 AND id = $3`, [this.tenantId, applicationId, environmentId])).rows[0];
      if (!e) throw new NotFoundError('That environment belongs to another application.');
    }
    const sealed = this.vault.seal(this.tenantId, JSON.stringify(login));
    const rows = await this.db.tx(async (t) => {
      await t.query(`DELETE FROM credentials WHERE tenant_id = $1 AND application_id = $2 AND label = $3 AND environment_id IS NOT DISTINCT FROM $4::uuid`, [this.tenantId, applicationId, label, environmentId]);
      return (await t.query(
        `INSERT INTO credentials (tenant_id, application_id, label, ciphertext, iv, auth_tag, environment_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, application_id, label, created_at, environment_id`,
        [this.tenantId, applicationId, label, sealed.ciphertext, sealed.iv, sealed.authTag, environmentId],
      )).rows;
    });
    const r = rows[0] as any;
    return { id: r.id, applicationId: r.application_id, label: r.label, createdAt: new Date(r.created_at).toISOString(), environmentId: r.environment_id ?? null };
  }

  async listCredentials(applicationId: string): Promise<CredentialMeta[]> {
    await this.getApplication(applicationId);
    const { rows } = await this.db.query(
      `SELECT c.id, c.application_id, c.label, c.created_at, c.environment_id, e.name AS env_name, e.kind AS env_kind FROM credentials c
         LEFT JOIN app_environments e ON e.id = c.environment_id
        WHERE c.tenant_id = $1 AND c.application_id = $2 ORDER BY c.label, e.name NULLS FIRST`,
      [this.tenantId, applicationId],
    );
    return rows.map((r: any) => ({
      id: r.id,
      applicationId: r.application_id,
      label: r.label,
      createdAt: new Date(r.created_at).toISOString(),
      environmentId: r.environment_id ?? null,
      environmentName: r.env_name ?? null,
      environmentKind: r.env_kind ?? null,
    }));
  }

  async deleteCredential(applicationId: string, label: string, environmentId: string | null = null): Promise<void> {
    const { rows } = await this.db.query(
      'DELETE FROM credentials WHERE tenant_id = $1 AND application_id = $2 AND label = $3 AND environment_id IS NOT DISTINCT FROM $4::uuid RETURNING id',
      [this.tenantId, applicationId, label, environmentId],
    );
    if (!rows[0]) throw new NotFoundError('Credential not found.');
  }

  /**
   * For the test runner only. Not exposed through the HTTP API.
   * Returns decrypted logins keyed by label (for example "A-owner").
   */
  async loadLoginsForRun(applicationId: string, env?: CredentialScope): Promise<Record<string, TestLogin>> {
    await this.getApplication(applicationId);
    // Without an environment: the application's own (primary) environment.
    const scope = env ?? ((await this.db.query(`SELECT id, kind FROM app_environments WHERE tenant_id = $1 AND application_id = $2 AND is_primary`, [this.tenantId, applicationId])).rows[0] as CredentialScope | undefined);
    const { rows } = await this.db.query(
      `SELECT label, ciphertext, iv, auth_tag FROM credentials
        WHERE tenant_id = $1 AND application_id = $2
          AND (environment_id = $3::uuid OR (environment_id IS NULL AND $4 <> 'production'))
        ORDER BY (environment_id IS NULL) DESC`,
      [this.tenantId, applicationId, scope?.id ?? null, scope?.kind ?? 'other'],
    );
    const out: Record<string, TestLogin> = {};
    // Environment-specific logins come last, so they replace a general login with the same label.
    for (const r of rows as any[]) {
      out[r.label] = JSON.parse(
        this.vault.open(this.tenantId, { ciphertext: r.ciphertext, iv: r.iv, authTag: r.auth_tag }),
      );
    }
    return out;
  }
}
