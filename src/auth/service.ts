import { randomBytes } from 'node:crypto';
import { sha256Hex } from '../crypto/vault.js';
import type { Db } from '../db/index.js';
import type { Role } from '../registry/service.js';
import { dummyHash, checkPasswordPolicy, hashPassword, verifyPassword } from './passwords.js';
import { simpleMail, type Mailer } from './mailer.js';

/** An error whose message is safe to show to the person. */
export class AuthError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export interface SessionUser {
  userId: string;
  tenantId: string;
  role: Role;
  email: string;
  workspace: string;
  fullName: string | null;
}

export interface TeamMember {
  fullName: string | null;
  designation: string | null;
  email: string;
  role: Role;
  status: 'active' | 'invited' | 'unverified' | 'disabled';
  createdAt: string;
}

export interface AuthOptions {
  /** The address people use to reach the dashboard, with no trailing slash. Used in emailed links. */
  publicUrl: string;
  allowRegistration: boolean;
  sessionDays?: number;
  resetMinutes?: number;
  verifyHours?: number;
  inviteDays?: number;
}

const EMAIL = /^[^\s@<>"']{1,64}@[^\s@<>"']{1,255}\.[A-Za-z]{2,}$/;
export const normalizeEmail = (e: string) => e.trim().toLowerCase();
const INVITABLE: Role[] = ['admin', 'qa_lead', 'tester', 'viewer'];

/**
 * People, passwords, sessions and the emailed links that go with them.
 * Wording of errors never reveals whether an email address has an account.
 */
export class AuthService {
  private readonly o: Required<AuthOptions>;
  constructor(private readonly db: Db, private readonly mailer: Mailer, opts: AuthOptions) {
    this.o = { sessionDays: 14, resetMinutes: 60, verifyHours: 48, inviteDays: 7, ...opts };
  }

  get allowRegistration() {
    return this.o.allowRegistration;
  }

  private async newToken(userId: string, purpose: 'verify' | 'reset', ttlMs: number): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    // Older unused links of the same kind stop working as soon as a new one is issued.
    await this.db.query(`UPDATE auth_tokens SET used_at = now() WHERE user_id = $1 AND purpose = $2 AND used_at IS NULL`, [userId, purpose]);
    await this.db.query(`INSERT INTO auth_tokens (user_id, purpose, token_hash, expires_at) VALUES ($1,$2,$3,$4)`, [
      userId, purpose, sha256Hex(token), new Date(Date.now() + ttlMs).toISOString(),
    ]);
    return token;
  }

  private async findUser(email: string) {
    return (
      await this.db.query<any>(
        `SELECT u.*, t.name AS workspace FROM users u JOIN tenants t ON t.id = u.tenant_id WHERE lower(u.email) = $1`,
        [normalizeEmail(email)],
      )
    ).rows[0];
  }

  private async sendVerify(userId: string, email: string) {
    const token = await this.newToken(userId, 'verify', this.o.verifyHours * 3600_000);
    await this.mailer.send(
      simpleMail(email, 'Confirm your email for Deemona QA', 'Welcome to Deemona QA. Please confirm that this is your email address.', 'Confirm my email', `${this.o.publicUrl}/#/verify/${token}`, `The link works for ${this.o.verifyHours} hours. If you did not create this account, ignore this message.`),
    );
  }

  /** Creates a new workspace with this person as its owner and emails a confirmation link. */
  async register(input: { fullName: string; email: string; companyName: string; designation: string; phone?: string; password: string; acceptTerms: boolean }): Promise<void> {
    if (!this.o.allowRegistration) throw new AuthError('Registration is closed. Ask an owner of your workspace to invite you.', 403);
    const email = normalizeEmail(input.email);
    const workspace = input.companyName.trim();
    const fullName = input.fullName.trim().replace(/\s+/g, ' ');
    const designation = input.designation.trim();
    const phone = (input.phone ?? '').trim();
    if (fullName.length < 2 || fullName.length > 100) throw new AuthError('Enter your full name.');
    if (!EMAIL.test(email)) throw new AuthError('Enter a valid email address.');
    if (workspace.length < 2 || workspace.length > 80) throw new AuthError('Enter your company name (2 to 80 characters).');
    if (designation.length < 2 || designation.length > 80) throw new AuthError('Enter your designation, for example "QA Lead".');
    if (phone && !/^\+?[0-9][0-9 ()-]{6,18}[0-9]$/.test(phone)) throw new AuthError('Enter a valid phone number, or leave it empty.');
    if (!input.acceptTerms) throw new AuthError('Please agree to the Terms of Service and Privacy Policy to continue.');
    const bad = checkPasswordPolicy(input.password, email);
    if (bad) throw new AuthError(bad);
    const hash = await hashPassword(input.password);
    const existing = await this.findUser(email);
    if (existing) {
      // Same response as a new sign-up, so the form cannot be used to find out who has an account.
      await this.mailer.send(
        simpleMail(email, 'You already have a Deemona QA account', 'Someone tried to create a Deemona QA account with this email address, but one already exists.', 'Sign in', `${this.o.publicUrl}/`, 'If it was you, sign in, or use "Forgot password" on the sign-in page. If not, ignore this message.'),
      ).catch(() => undefined);
      return;
    }
    const userId = await this.db.tx(async (t) => {
      const tenant = (await t.query<{ id: string }>('INSERT INTO tenants (name) VALUES ($1) RETURNING id', [workspace])).rows[0]!;
      return (
        await t.query<{ id: string }>(
          `INSERT INTO users (tenant_id, email, role, password_hash, full_name, designation, phone, terms_accepted_at) VALUES ($1,$2,'owner',$3,$4,$5,$6,now()) RETURNING id`,
          [tenant.id, email, hash, fullName, designation, phone || null],
        )
      ).rows[0]!.id;
    });
    await this.sendVerify(userId, email);
  }

  /** Sends the confirmation link again (same response whether or not the account exists). */
  async resendVerification(emailIn: string): Promise<void> {
    const u = await this.findUser(emailIn);
    if (u && !u.email_verified_at && !u.disabled_at && u.password_hash) await this.sendVerify(u.id, u.email).catch(() => undefined);
  }

  async verifyEmail(token: string): Promise<void> {
    const row = (
      await this.db.query<{ id: string; user_id: string }>(
        `SELECT id, user_id FROM auth_tokens WHERE token_hash = $1 AND purpose = 'verify' AND used_at IS NULL AND expires_at > now()`,
        [sha256Hex(token)],
      )
    ).rows[0];
    if (!row) throw new AuthError('This link is invalid or has expired. Request a new one from the sign-in page.');
    await this.db.tx(async (t) => {
      await t.query('UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1', [row.user_id]);
      await t.query('UPDATE auth_tokens SET used_at = now() WHERE id = $1', [row.id]);
    });
  }

  async login(emailIn: string, password: string): Promise<{ token: string; maxAgeSeconds: number; user: SessionUser }> {
    const u = await this.findUser(emailIn);
    const ok = await verifyPassword(password, u?.password_hash ?? (await dummyHash()));
    if (!u || !u.password_hash || !ok || u.disabled_at) throw new AuthError('Wrong email or password.', 401);
    if (!u.email_verified_at) throw new AuthError('Please confirm your email first. Use the link we sent, or ask for a new one below.', 403);
    const token = randomBytes(32).toString('base64url');
    const maxAgeSeconds = this.o.sessionDays * 86400;
    await this.db.query(`INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1,$2,$3)`, [
      u.id, sha256Hex(token), new Date(Date.now() + maxAgeSeconds * 1000).toISOString(),
    ]);
    return { token, maxAgeSeconds, user: { userId: u.id, tenantId: u.tenant_id, role: u.role, email: u.email, workspace: u.workspace, fullName: u.full_name ?? null } };
  }

  async resolveSession(token: string): Promise<SessionUser | null> {
    const r = (
      await this.db.query<any>(
        `SELECT u.id, u.tenant_id, u.role, u.email, u.full_name, t.name AS workspace
           FROM sessions s JOIN users u ON u.id = s.user_id JOIN tenants t ON t.id = u.tenant_id
          WHERE s.token_hash = $1 AND s.expires_at > now() AND u.disabled_at IS NULL AND u.email_verified_at IS NOT NULL`,
        [sha256Hex(token)],
      )
    ).rows[0];
    return r ? { userId: r.id, tenantId: r.tenant_id, role: r.role, email: r.email, workspace: r.workspace, fullName: r.full_name ?? null } : null;
  }

  async logout(token: string): Promise<void> {
    await this.db.query('DELETE FROM sessions WHERE token_hash = $1', [sha256Hex(token)]);
  }

  /** Emails a reset link if the account exists. Always looks the same to the caller. */
  async forgotPassword(emailIn: string): Promise<void> {
    const u = await this.findUser(emailIn);
    if (!u || u.disabled_at) return;
    const token = await this.newToken(u.id, 'reset', this.o.resetMinutes * 60_000);
    await this.mailer
      .send(simpleMail(u.email, 'Reset your Deemona QA password', 'We received a request to reset your Deemona QA password.', 'Choose a new password', `${this.o.publicUrl}/#/reset/${token}`, `The link works once and expires in ${this.o.resetMinutes} minutes. If you did not ask for this, ignore this message: your password has not changed.`))
      .catch(() => undefined);
  }

  /** Sets a new password from an emailed link. Ends every other sign-in of that person. */
  async resetPassword(token: string, newPassword: string): Promise<void> {
    const row = (
      await this.db.query<{ id: string; user_id: string; email: string }>(
        `SELECT a.id, a.user_id, u.email FROM auth_tokens a JOIN users u ON u.id = a.user_id
          WHERE a.token_hash = $1 AND a.purpose = 'reset' AND a.used_at IS NULL AND a.expires_at > now() AND u.disabled_at IS NULL`,
        [sha256Hex(token)],
      )
    ).rows[0];
    if (!row) throw new AuthError('This link is invalid or has expired. Ask for a new one from the sign-in page.');
    const bad = checkPasswordPolicy(newPassword, row.email);
    if (bad) throw new AuthError(bad);
    const hash = await hashPassword(newPassword);
    await this.db.tx(async (t) => {
      // Following the emailed link proves the person controls the address, so it also confirms it.
      await t.query('UPDATE users SET password_hash = $2, email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1', [row.user_id, hash]);
      await t.query('UPDATE auth_tokens SET used_at = now() WHERE id = $1', [row.id]);
      await t.query('DELETE FROM sessions WHERE user_id = $1', [row.user_id]);
    });
  }

  async changePassword(userId: string, current: string, next: string, keepSessionToken?: string): Promise<void> {
    const u = (await this.db.query<any>('SELECT * FROM users WHERE id = $1', [userId])).rows[0];
    if (!u || !(await verifyPassword(current, u.password_hash))) throw new AuthError('Your current password is not correct.', 403);
    const bad = checkPasswordPolicy(next, u.email);
    if (bad) throw new AuthError(bad);
    const hash = await hashPassword(next);
    await this.db.tx(async (t) => {
      await t.query('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, hash]);
      await t.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [userId, keepSessionToken ? sha256Hex(keepSessionToken) : '']);
    });
  }

  /** Used from the command line to give an existing owner their first password. */
  async setPasswordByEmail(emailIn: string, password: string): Promise<void> {
    const u = await this.findUser(emailIn);
    if (!u) throw new AuthError('No user with that email.', 404);
    const bad = checkPasswordPolicy(password, u.email);
    if (bad) throw new AuthError(bad);
    const hash = await hashPassword(password);
    await this.db.tx(async (t) => {
      await t.query('UPDATE users SET password_hash = $2, email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1', [u.id, hash]);
      await t.query('DELETE FROM sessions WHERE user_id = $1', [u.id]);
    });
  }

  /** Adds a person to a workspace and emails them a link to choose their password. */
  async invite(tenantId: string, emailIn: string, role: Role): Promise<void> {
    const email = normalizeEmail(emailIn);
    if (!EMAIL.test(email)) throw new AuthError('Enter a valid email address.');
    if (!INVITABLE.includes(role)) throw new AuthError('Choose a role: admin, qa_lead, tester or viewer.');
    if (await this.findUser(email)) throw new AuthError('That email address already has an account.', 409);
    const workspace = (await this.db.query<{ name: string }>('SELECT name FROM tenants WHERE id = $1', [tenantId])).rows[0]?.name ?? 'a workspace';
    const userId = (await this.db.query<{ id: string }>(`INSERT INTO users (tenant_id, email, role) VALUES ($1,$2,$3) RETURNING id`, [tenantId, email, role])).rows[0]!.id;
    const token = await this.newToken(userId, 'reset', this.o.inviteDays * 86400_000);
    await this.mailer.send(
      simpleMail(email, `You have been invited to ${workspace} on Deemona QA`, `You have been invited to join "${workspace}" on Deemona QA as ${role.replace('_', ' ')}.`, 'Choose your password', `${this.o.publicUrl}/#/reset/${token}`, `The link works once and expires in ${this.o.inviteDays} days.`),
    );
  }

  async team(tenantId: string): Promise<TeamMember[]> {
    const rows = (await this.db.query<any>('SELECT email, full_name, designation, role, password_hash, email_verified_at, disabled_at, created_at FROM users WHERE tenant_id = $1 ORDER BY created_at, email', [tenantId])).rows;
    return rows.map((r) => ({
      fullName: r.full_name ?? null,
      designation: r.designation ?? null,
      email: r.email,
      role: r.role,
      status: r.disabled_at ? 'disabled' : !r.password_hash ? 'invited' : !r.email_verified_at ? 'unverified' : 'active',
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }
}
