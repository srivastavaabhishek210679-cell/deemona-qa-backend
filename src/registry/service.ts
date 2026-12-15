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
  createdAt: string;
}

export type AppStatus = 'active' | 'inactive' | 'archived';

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

  async createApplication(input: { name: string; baseUrl: string; environment?: string; stack?: string; loginRecipe?: LoginRecipe; description?: string }) {
    try {
      const { rows } = await this.db.query(
        `INSERT INTO applications (tenant_id, name, base_url, environment, stack, login_recipe, description)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7) RETURNING *`,
        [this.tenantId, input.name, input.baseUrl, input.environment ?? 'staging', input.stack ?? '', JSON.stringify(input.loginRecipe ?? {}), input.description ?? ''],
      );
      // Every application starts with one environment: its own address.
      const env = input.environment ?? 'staging';
      await this.db.query(`INSERT INTO app_environments (tenant_id, application_id, name, kind, base_url, is_primary) VALUES ($1,$2,$3,$4,$5,true)`,
        [this.tenantId, (rows[0] as any).id, ENV_NAME[env] ?? 'Other', env, input.baseUrl]);
      return appFromRow(rows[0]);
    } catch (e: any) {
      if (e?.code === '23505' || String(e?.message).includes('unique')) {
        throw new ConflictError(`An application named "${input.name}" already exists.`);
      }
      throw e;
    }
  }

  async updateApplication(
    id: string,
    patch: Partial<{ name: string; baseUrl: string; environment: string; stack: string; loginRecipe: LoginRecipe; siteMap: string; notes: string; description: string; status: AppStatus }>,
  ) {
    const current = await this.getApplication(id);
    const next = { ...current, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
    try {
      const { rows } = await this.db.query(
        `UPDATE applications SET name = $3, base_url = $4, environment = $5, stack = $6, login_recipe = $7::jsonb, site_map = $8, notes = $9,
                 description = $10, status = $11
          WHERE tenant_id = $1 AND id = $2 RETURNING *`,
        [this.tenantId, id, next.name, next.baseUrl, next.environment, next.stack, JSON.stringify(next.loginRecipe ?? {}), next.siteMap ?? '', next.notes ?? '', next.description ?? '', next.status ?? 'active'],
      );
      if (patch.baseUrl !== undefined || patch.environment !== undefined) {
        await this.db.query(`UPDATE app_environments SET base_url = $3, kind = $4 WHERE tenant_id = $1 AND application_id = $2 AND is_primary`, [this.tenantId, id, next.baseUrl, next.environment]);
      }
      return appFromRow(rows[0]);
    } catch (e: any) {
      if (e?.code === '23505' || String(e?.message).includes('unique')) {
        throw new ConflictError(`An application named "${next.name}" already exists.`);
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

  async saveCredential(applicationId: string, label: string, login: TestLogin): Promise<CredentialMeta> {
    await this.getApplication(applicationId); // confirms it belongs to this tenant
    const sealed = this.vault.seal(this.tenantId, JSON.stringify(login));
    const { rows } = await this.db.query(
      `INSERT INTO credentials (tenant_id, application_id, label, ciphertext, iv, auth_tag)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (application_id, label)
       DO UPDATE SET ciphertext = EXCLUDED.ciphertext, iv = EXCLUDED.iv, auth_tag = EXCLUDED.auth_tag
       RETURNING id, application_id, label, created_at`,
      [this.tenantId, applicationId, label, sealed.ciphertext, sealed.iv, sealed.authTag],
    );
    const r = rows[0] as any;
    return { id: r.id, applicationId: r.application_id, label: r.label, createdAt: new Date(r.created_at).toISOString() };
  }

  /** Metadata only. Secrets are never listed. */
  async listCredentials(applicationId: string): Promise<CredentialMeta[]> {
    await this.getApplication(applicationId);
    const { rows } = await this.db.query(
      `SELECT id, application_id, label, created_at FROM credentials
        WHERE tenant_id = $1 AND application_id = $2 ORDER BY label`,
      [this.tenantId, applicationId],
    );
    return rows.map((r: any) => ({
      id: r.id,
      applicationId: r.application_id,
      label: r.label,
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }

  async deleteCredential(applicationId: string, label: string): Promise<void> {
    const { rows } = await this.db.query(
      'DELETE FROM credentials WHERE tenant_id = $1 AND application_id = $2 AND label = $3 RETURNING id',
      [this.tenantId, applicationId, label],
    );
    if (!rows[0]) throw new NotFoundError('Credential not found.');
  }

  /**
   * For the test runner only. Not exposed through the HTTP API.
   * Returns decrypted logins keyed by label (for example "A-owner").
   */
  async loadLoginsForRun(applicationId: string): Promise<Record<string, TestLogin>> {
    await this.getApplication(applicationId);
    const { rows } = await this.db.query(
      `SELECT label, ciphertext, iv, auth_tag FROM credentials
        WHERE tenant_id = $1 AND application_id = $2`,
      [this.tenantId, applicationId],
    );
    const out: Record<string, TestLogin> = {};
    for (const r of rows as any[]) {
      out[r.label] = JSON.parse(
        this.vault.open(this.tenantId, { ciphertext: r.ciphertext, iv: r.iv, authTag: r.auth_tag }),
      );
    }
    return out;
  }
}
