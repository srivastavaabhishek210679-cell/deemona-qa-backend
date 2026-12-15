import { randomBytes } from 'node:crypto';
import { sha256Hex } from '../crypto/vault.js';
import type { Db } from '../db/index.js';
import type { Role } from '../registry/service.js';
import { dummyHash, checkPasswordPolicy, hashPassword, verifyPassword } from './passwords.js';
import { simpleMail, type Mailer } from './mailer.js';
import type { Vault } from '../crypto/vault.js';
import { newRecoveryCodes, newTotpSecret, otpauthUri, verifyTotp } from './totp.js';
import { ROLE_LABEL } from '../access/roles.js';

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
  /** True when the person has two-step sign-in turned on. */
  mfa?: boolean;
  sessionId?: string;
}

/** Where a sign-in came from, for the session list and the audit log. */
export interface ClientInfo { ip?: string; userAgent?: string }

/** What a workspace's access policy says about sign-ins. */
export interface SessionRules { sessionDays: number; idleMinutes: number }

export interface TeamMember {
  id: string;
  lastLoginAt: string | null;
  mfa: boolean;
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
  /** Encrypts two-step sign-in secrets. */
  vault?: Vault;
  /** The workspace's sign-in rules (session length, idle time). */
  rules?: (tenantId: string) => Promise<SessionRules>;
}

const EMAIL = /^[^\s@<>"']{1,64}@[^\s@<>"']{1,255}\.[A-Za-z]{2,}$/;
export const normalizeEmail = (e: string) => e.trim().toLowerCase();
const INVITABLE: Role[] = ['admin', 'qa_manager', 'qa_lead', 'qa_engineer', 'tester', 'viewer'];

/**
 * People, passwords, sessions and the emailed links that go with them.
 * Wording of errors never reveals whether an email address has an account.
 */
export class AuthService {
  private readonly o: Required<Omit<AuthOptions, 'vault' | 'rules'>> & Pick<AuthOptions, 'vault' | 'rules'>;
  constructor(private readonly db: Db, private readonly mailer: Mailer, opts: AuthOptions) {
    this.o = { sessionDays: 14, resetMinutes: 60, verifyHours: 48, inviteDays: 7, ...opts };
  }

  private async rules(tenantId: string): Promise<SessionRules> {
    return this.o.rules ? this.o.rules(tenantId) : { sessionDays: this.o.sessionDays, idleMinutes: 0 };
  }

  get allowRegistration() {
    return this.o.allowRegistration;
  }

  private async newToken(userId: string, purpose: 'verify' | 'reset' | 'mfa', ttlMs: number): Promise<string> {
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

  /**
   * Checks the password. Someone with two-step sign-in gets a short-lived ticket to exchange for a session
   * with a code; everyone else gets the session straight away.
   */
  async login(emailIn: string, password: string, client: ClientInfo = {}): Promise<
    { token: string; maxAgeSeconds: number; user: SessionUser; mfaTicket?: undefined } | { mfaTicket: string; user: SessionUser; token?: undefined; maxAgeSeconds?: undefined }> {
    const u = await this.findUser(emailIn);
    const ok = await verifyPassword(password, u?.password_hash ?? (await dummyHash()));
    if (!u || !u.password_hash || !ok || u.disabled_at) throw new AuthError('Wrong email or password.', 401);
    if (!u.email_verified_at) throw new AuthError('Please confirm your email first. Use the link we sent, or ask for a new one below.', 403);
    const user = this.sessionUser(u);
    if (u.mfa_enabled_at) return { mfaTicket: await this.newToken(u.id, 'mfa', 5 * 60_000), user };
    return { ...(await this.startSession(u, client)), user };
  }

  /** Second step: the code from the authenticator app, or one of the recovery codes. */
  async loginMfa(ticket: string, code: string, client: ClientInfo = {}): Promise<{ token: string; maxAgeSeconds: number; user: SessionUser; usedRecovery: boolean }> {
    const row = (await this.db.query<any>(
      `SELECT a.id AS token_id, u.*, t.name AS workspace FROM auth_tokens a JOIN users u ON u.id = a.user_id JOIN tenants t ON t.id = u.tenant_id
        WHERE a.token_hash = $1 AND a.purpose = 'mfa' AND a.used_at IS NULL AND a.expires_at > now() AND u.disabled_at IS NULL`, [sha256Hex(ticket)])).rows[0];
    if (!row || !row.mfa_enabled_at) throw new AuthError('This sign-in has expired. Enter your email and password again.', 401);
    const clean = code.replace(/\s+/g, '');
    let usedRecovery = false;
    const step = verifyTotp(this.openSecret(row), clean, Number(row.mfa_last_step));
    if (step != null) {
      await this.db.query(`UPDATE users SET mfa_last_step = $2 WHERE id = $1`, [row.id, step]);
    } else {
      const hashes: string[] = row.mfa_recovery ?? [];
      const h = sha256Hex(clean.toLowerCase());
      if (!hashes.includes(h)) throw new AuthError('That code is not right. Use the current code from your authenticator app.', 401);
      await this.db.query(`UPDATE users SET mfa_recovery = $2 WHERE id = $1`, [row.id, JSON.stringify(hashes.filter((x) => x !== h))]);
      usedRecovery = true;
    }
    await this.db.query(`UPDATE auth_tokens SET used_at = now() WHERE id = $1`, [row.token_id]);
    return { ...(await this.startSession(row, client)), user: this.sessionUser(row), usedRecovery };
  }

  private sessionUser(u: any): SessionUser {
    return { userId: u.id, tenantId: u.tenant_id, role: u.role, email: u.email, workspace: u.workspace, fullName: u.full_name ?? null, mfa: Boolean(u.mfa_enabled_at) };
  }

  private async startSession(u: any, client: ClientInfo): Promise<{ token: string; maxAgeSeconds: number }> {
    const token = randomBytes(32).toString('base64url');
    const maxAgeSeconds = (await this.rules(u.tenant_id)).sessionDays * 86400;
    await this.db.query(`INSERT INTO sessions (user_id, token_hash, expires_at, ip, user_agent) VALUES ($1,$2,$3,$4,$5)`, [
      u.id, sha256Hex(token), new Date(Date.now() + maxAgeSeconds * 1000).toISOString(), (client.ip ?? '').slice(0, 64), (client.userAgent ?? '').slice(0, 300),
    ]);
    await this.db.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [u.id]);
    return { token, maxAgeSeconds };
  }

  /** The workspace of an email address, for the audit log of a failed sign-in. */
  async tenantOfEmail(emailIn: string): Promise<string | null> {
    return (await this.findUser(emailIn))?.tenant_id ?? null;
  }

  async resolveSession(token: string): Promise<SessionUser | null> {
    const r = (
      await this.db.query<any>(
        `SELECT s.id AS session_id, s.last_seen_at, u.id, u.tenant_id, u.role, u.email, u.full_name, u.mfa_enabled_at, t.name AS workspace
           FROM sessions s JOIN users u ON u.id = s.user_id JOIN tenants t ON t.id = u.tenant_id
          WHERE s.token_hash = $1 AND s.expires_at > now() AND u.disabled_at IS NULL AND u.email_verified_at IS NOT NULL`,
        [sha256Hex(token)],
      )
    ).rows[0];
    if (!r) return null;
    const idle = (await this.rules(r.tenant_id)).idleMinutes;
    const quiet = Date.now() - new Date(r.last_seen_at).getTime();
    if (idle > 0 && quiet > idle * 60_000) {
      await this.db.query('DELETE FROM sessions WHERE id = $1', [r.session_id]);
      return null;
    }
    if (quiet > 60_000) await this.db.query('UPDATE sessions SET last_seen_at = now() WHERE id = $1', [r.session_id]);
    return { userId: r.id, tenantId: r.tenant_id, role: r.role, email: r.email, workspace: r.workspace, fullName: r.full_name ?? null, mfa: Boolean(r.mfa_enabled_at), sessionId: r.session_id };
  }

  // ---- sessions ----
  async sessions(userId: string): Promise<{ id: string; createdAt: string; lastSeenAt: string; expiresAt: string; ip: string; userAgent: string }[]> {
    const { rows } = await this.db.query<any>(`SELECT id, created_at, last_seen_at, expires_at, ip, user_agent FROM sessions WHERE user_id = $1 AND expires_at > now() ORDER BY last_seen_at DESC`, [userId]);
    return rows.map((r) => ({ id: r.id, createdAt: new Date(r.created_at).toISOString(), lastSeenAt: new Date(r.last_seen_at).toISOString(), expiresAt: new Date(r.expires_at).toISOString(), ip: r.ip, userAgent: r.user_agent }));
  }
  async revokeSession(userId: string, sessionId: string): Promise<boolean> {
    return (await this.db.query(`DELETE FROM sessions WHERE user_id = $1 AND id = $2 RETURNING id`, [userId, sessionId])).rows.length > 0;
  }
  async revokeAll(userId: string, exceptSessionId?: string): Promise<number> {
    return (await this.db.query(`DELETE FROM sessions WHERE user_id = $1 AND id::text <> $2 RETURNING id`, [userId, exceptSessionId ?? ''])).rows.length;
  }

  // ---- two-step sign-in ----
  private openSecret(u: any): string {
    if (!this.o.vault || !u.mfa_secret) throw new AuthError('Two-step sign-in is not available on this copy.', 409);
    return this.o.vault.open(u.tenant_id, JSON.parse(u.mfa_secret));
  }
  /** Starts setting up: a new secret, not active until a code from it is entered. */
  async mfaSetup(userId: string): Promise<{ secret: string; uri: string }> {
    if (!this.o.vault) throw new AuthError('Two-step sign-in is not available on this copy.', 409);
    const u = (await this.db.query<any>('SELECT * FROM users WHERE id = $1', [userId])).rows[0];
    if (u.mfa_enabled_at) throw new AuthError('Two-step sign-in is already on. Turn it off first to set up a new app.', 409);
    const secret = newTotpSecret();
    await this.db.query(`UPDATE users SET mfa_secret = $2, mfa_last_step = 0 WHERE id = $1`, [userId, JSON.stringify(this.o.vault.seal(u.tenant_id, secret))]);
    return { secret, uri: otpauthUri(secret, u.email) };
  }
  /** Turns it on with a first code. Returns recovery codes, shown once. */
  async mfaEnable(userId: string, code: string): Promise<string[]> {
    const u = (await this.db.query<any>('SELECT * FROM users WHERE id = $1', [userId])).rows[0];
    if (u.mfa_enabled_at) throw new AuthError('Two-step sign-in is already on.', 409);
    if (!u.mfa_secret) throw new AuthError('Start the setup first.', 409);
    const step = verifyTotp(this.openSecret(u), code.replace(/\s+/g, ''), 0);
    if (step == null) throw new AuthError('That code is not right. Check the time on your phone and try the current code.', 400);
    const codes = newRecoveryCodes();
    await this.db.query(`UPDATE users SET mfa_enabled_at = now(), mfa_last_step = $2, mfa_recovery = $3 WHERE id = $1`, [userId, step, JSON.stringify(codes.map((c) => sha256Hex(c)))]);
    return codes;
  }
  /** Turns it off: needs the password and a current code. */
  async mfaDisable(userId: string, password: string, code: string): Promise<void> {
    const u = (await this.db.query<any>('SELECT * FROM users WHERE id = $1', [userId])).rows[0];
    if (!u.mfa_enabled_at) return;
    if (!(await verifyPassword(password, u.password_hash))) throw new AuthError('Your password is not correct.', 403);
    if (verifyTotp(this.openSecret(u), code.replace(/\s+/g, ''), Number(u.mfa_last_step)) == null) throw new AuthError('That code is not right.', 403);
    await this.mfaClear(userId);
  }
  /** An admin's reset for someone who lost their phone. They set it up again at their next sign-in. */
  async mfaClear(userId: string): Promise<void> {
    await this.db.query(`UPDATE users SET mfa_secret = NULL, mfa_enabled_at = NULL, mfa_recovery = '[]', mfa_last_step = 0 WHERE id = $1`, [userId]);
  }

  // ---- members ----
  async member(tenantId: string, userId: string): Promise<any> {
    const r = (await this.db.query<any>('SELECT * FROM users WHERE tenant_id = $1 AND id = $2', [tenantId, userId])).rows[0];
    if (!r) throw new AuthError('That person is not in this workspace.', 404);
    return r;
  }
  async setRole(tenantId: string, userId: string, role: Role): Promise<void> {
    await this.db.query('UPDATE users SET role = $3 WHERE tenant_id = $1 AND id = $2', [tenantId, userId, role]);
  }
  async setProfile(tenantId: string, userId: string, p: { fullName?: string | null; designation?: string | null }): Promise<void> {
    await this.db.query('UPDATE users SET full_name = COALESCE($3, full_name), designation = COALESCE($4, designation) WHERE tenant_id = $1 AND id = $2', [tenantId, userId, p.fullName ?? null, p.designation ?? null]);
  }
  /** Stops someone signing in, and ends their sign-ins now. */
  async setDisabled(tenantId: string, userId: string, disabled: boolean, by: string): Promise<void> {
    await this.db.tx(async (t) => {
      await t.query(`UPDATE users SET disabled_at = ${disabled ? 'now()' : 'NULL'}, disabled_by = $3 WHERE tenant_id = $1 AND id = $2`, [tenantId, userId, disabled ? by : null]);
      if (disabled) await t.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
    });
  }
  async remove(tenantId: string, userId: string): Promise<void> {
    await this.db.query('DELETE FROM users WHERE tenant_id = $1 AND id = $2', [tenantId, userId]);
  }
  /** A new invitation link for someone who has not chosen a password yet. */
  async resendInvite(tenantId: string, userId: string): Promise<void> {
    const u = await this.member(tenantId, userId);
    if (u.password_hash) throw new AuthError('This person has already accepted the invitation.', 409);
    const workspace = (await this.db.query<{ name: string }>('SELECT name FROM tenants WHERE id = $1', [tenantId])).rows[0]?.name ?? 'a workspace';
    const token = await this.newToken(u.id, 'reset', this.o.inviteDays * 86400_000);
    await this.mailer.send(simpleMail(u.email, `Your invitation to ${workspace} on Deemona QA`, `You have been invited to join "${workspace}" on Deemona QA as ${ROLE_LABEL[u.role as Role]}.`, 'Choose your password', `${this.o.publicUrl}/#/reset/${token}`, `The link works once and expires in ${this.o.inviteDays} days.`));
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
  async invite(tenantId: string, emailIn: string, role: Role, fullName?: string): Promise<string> {
    const email = normalizeEmail(emailIn);
    if (!EMAIL.test(email)) throw new AuthError('Enter a valid email address.');
    if (!INVITABLE.includes(role)) throw new AuthError('Choose a role for this person.');
    if (await this.findUser(email)) throw new AuthError('That email address already has an account.', 409);
    const workspace = (await this.db.query<{ name: string }>('SELECT name FROM tenants WHERE id = $1', [tenantId])).rows[0]?.name ?? 'a workspace';
    const userId = (await this.db.query<{ id: string }>(`INSERT INTO users (tenant_id, email, role, full_name) VALUES ($1,$2,$3,$4) RETURNING id`, [tenantId, email, role, fullName?.trim() || null])).rows[0]!.id;
    const token = await this.newToken(userId, 'reset', this.o.inviteDays * 86400_000);
    await this.mailer.send(
      simpleMail(email, `You have been invited to ${workspace} on Deemona QA`, `You have been invited to join "${workspace}" on Deemona QA as ${ROLE_LABEL[role]}.`, 'Choose your password', `${this.o.publicUrl}/#/reset/${token}`, `The link works once and expires in ${this.o.inviteDays} days.`),
    );
    return userId;
  }

  async team(tenantId: string): Promise<TeamMember[]> {
    const rows = (await this.db.query<any>('SELECT id, email, full_name, designation, role, password_hash, email_verified_at, disabled_at, created_at, last_login_at, mfa_enabled_at FROM users WHERE tenant_id = $1 ORDER BY created_at, email', [tenantId])).rows;
    return rows.map((r) => ({
      id: r.id, lastLoginAt: r.last_login_at ? new Date(r.last_login_at).toISOString() : null, mfa: Boolean(r.mfa_enabled_at),
      fullName: r.full_name ?? null,
      designation: r.designation ?? null,
      email: r.email,
      role: r.role,
      status: r.disabled_at ? 'disabled' : !r.password_hash ? 'invited' : !r.email_verified_at ? 'unverified' : 'active',
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }
}
