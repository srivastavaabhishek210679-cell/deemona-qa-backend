import { randomBytes } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { AuthError, type AuthService, type SessionUser } from '../auth/service.js';
import { RateLimiter } from '../auth/rateLimit.js';
import { CompiledTestStore } from '../compiler/store.js';
import { RecordingStore } from '../compiler/recordings.js';
import type { Vault } from '../crypto/vault.js';
import type { Db } from '../db/index.js';
import type { ScenarioResult } from '../orchestrator/orchestrator.js';
import { loadReport, renderHtml } from '../report/report.js';
import { ConflictError, NotFoundError, TenantRegistry, type Role } from '../registry/service.js';
import { parseDocument } from '../docs/index.js';
import { isPrivateTarget } from './targets.js';
import type { RunOutcome } from '../run/pipeline.js';
import { selectScenarios } from '../run/pipeline.js';
import { Alerter, AlertStore, hint, normaliseEvents } from '../run/alerts.js';
import { countPages, priceFor, planCompile, runCompileJob, runExploreJob, runRecordJob, runRepairJob, PendingRecordings, type Engine } from '../run/jobs.js';
import { RepairStore } from '../compiler/repair.js';
import { DbVisualStore, VISUAL_NAME } from '../runner/visual.js';
import { validateTestCode } from '../compiler/validate.js';
import { QueueFullError, RunManager, type StartRun } from '../run/manager.js';
import { describeSchedule, scheduleInput } from '../run/schedule.js';
import { MAX_SCHEDULES_PER_APP, ScheduleStore, type ScheduleRow } from '../run/scheduleStore.js';
import { ScenarioStore, CaseExistsError } from '../scenarios/store.js';
import { CASE_ID, PRIORITIES, TEST_TYPES } from '../docs/types.js';
import { generateCases, estimateGenerate, idCode, type GenCase } from '../compiler/generate.js';
import { documentText } from '../docs/text.js';
import { FIELDS, REQUIRED, autoMap, checkRows, headerSignature, readImportFile, scenariosFromText, type Mapping, type ReadFile } from '../docs/wizard.js';
import ExcelJS from 'exceljs';
import { analyseFailure, confirmedFacts, errorType, type AiAnalysis, type AnalysisInput, type StepRow } from '../compiler/failureAnalysis.js';
import { AREAS, AREA_LABEL, areaOf, confidencePct, signature, similarity } from '../analysis/groups.js';
import { buildReport, observations, type ReportFilters } from '../reports/analytics.js';
import { reportAdvice } from '../reports/ai.js';
import { customDef, customRows, REPORT_TITLE, REPORT_TYPES, reportWorkbook } from '../reports/export.js';
import { allowedRecipients, nextSend, savedReportInput, sendSavedReport, type SavedReportInput } from '../reports/scheduled.js';
import type { Mailer } from '../auth/mailer.js';
import { LiveRecorder, RecorderError, availableBrowsers, type LiveSession } from '../recorder/live.js';
import { codeFor, stepRowsFor } from '../recorder/steps.js';
import { CAN_APPROVE, CAN_AUTHOR, CAN_MANAGE, CAN_RUN, CAN_TEAMS } from '../access/roles.js';
import { allowedApps, loadPolicy, mayRunIn, mfaRequiredFor, type Policy } from '../access/policy.js';
import { audit } from '../access/audit.js';
import { registerAccessRoutes } from './access.js';
import { registerSettingsRoutes } from './settings.js';
import { NotificationService } from '../notify/service.js';
import { registerNotificationRoutes } from './notifications.js';
import { registerBillingRoutes } from './billing.js';
import { BillingService } from '../billing/service.js';
import { registerScheduleRoutes } from './schedules.js';
import type { Scheduler } from '../run/scheduler.js';
import { matchSuite, registerSetupRoutes } from './appSetup.js';
import { hashToken, registerIntegrationRoutes } from './integrations.js';
import type { IntegrationService } from '../integrations/service.js';
import { getSection } from '../settings/store.js';
import { cleanCustomValues, EDITORS } from '../settings/schema.js';
import { EnvironmentStore } from '../settings/environments.js';
import { BROWSER_LABEL, DEVICE_LABEL } from '../runner/stealth.js';
import { aiInsights, basicInsights } from '../recorder/insights.js';

export type { StartRun } from '../run/manager.js';

export interface DashboardDeps {
  db: Db;
  vault: Vault;
  auth: AuthService;
  /** Supply either the runner (a manager is made from it) or a manager shared with the scheduler. */
  startRun?: StartRun;
  manager?: RunManager;
  /** Sends failure alerts and the test alert. Without it the alert settings can be saved but not tested. */
  alerter?: Alerter;
  /** What the compile, map and record buttons use. Without it they answer that this copy cannot do them. */
  engine?: Engine;
  /** Most browsers one run may use at once. The Run button offers 1 up to this number. */
  maxParallel?: number;
  /** Hosts the browser may use to reach this page. Everything else is refused (DNS-rebinding guard). */
  allowedHosts?: string[];
  /** Mark the sign-in cookie Secure (true whenever the public address is https). */
  secureCookies?: boolean;
  /** Express "trust proxy" value, e.g. 1 behind Render's proxy, so rate limits see the real visitor address. */
  trustProxy?: number | boolean;
  /** Where account emails really go, shown on the sign-in page when links are only printed in the terminal. */
  mailKind?: 'resend' | 'console' | 'memory';
  /** Refuse applications on this machine or a private network (set for any hosted copy). */
  blockPrivateTargets?: boolean;
  /** Multiplies every attempt limit. Only tests raise it. */
  rateLimitScale?: number;
  /** Runs the Test Recorder's browser on this server. Without it the recorder page says it is not available. */
  liveRecorder?: LiveRecorder;
  /** Sends scheduled and "send now" reports. */
  reportMailer?: Mailer;
  /** The dashboard's address, for links in emails. */
  publicUrl?: string;
  /** For tests: how the connectivity check reaches the application. */
  fetchImpl?: typeof fetch;
  /** Outside tools: issues, results, messages, events. */
  integrations?: IntegrationService;
  scheduler?: Scheduler;
  notifier?: NotificationService;
  billing?: BillingService;
}

const uuid = z.string().uuid();
const caseId = z.string().min(1).max(60);
const idList = z.array(caseId).min(1).max(1000);

const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dashboard', 'index.html');

/** The compiled-test state of a case, in words the screen can show. */
export type CaseState = 'not_compiled' | 'pending_review' | 'approved' | 'rejected';

const COOKIE = 'qa_session';
const RUN_CONFIG_FORMAT = 'deemona-qa/run-config@1';
/** A production run that has not been confirmed by typing the application's name. */
class ProductionConfirmError extends Error {
  constructor(readonly apps: string[], readonly appIds: string[] = []) {
    super(`${apps.join(', ')} ${apps.length === 1 ? 'is a production application' : 'are production applications'}. Type the application's name to confirm the run.`);
  }
}
const TYPE_LABEL: Record<string, string> = { functional: 'Functional', api: 'API', ui: 'UI', integration: 'Integration', regression: 'Regression', security: 'Security', other: 'Other' };
/** How a suite is shown: "all" is the full regression, others name their filter. */
export function suiteLabel(suite: string): string {
  if (!suite || suite === 'all') return 'Full Regression';
  if (suite === 'custom') return 'Selected cases';
  if (suite === 'rerun') return 'Re-run';
  const [k, ...r] = suite.split(':');
  const v = r.join(':');
  if (k === 'type') return TYPE_LABEL[v] ?? v;
  if (k === 'tag') return v.charAt(0).toUpperCase() + v.slice(1);
  if (k === 'priority') return v.charAt(0).toUpperCase() + v.slice(1) + ' priority';
  if (k === 'saved') return /^[0-9a-f-]{36}$/.test(v) ? 'Saved suite' : v;
  return v || suite;
}
const MAX_DOC_BYTES = 15 * 1024 * 1024;
const SECRET_LIKE = /password|passwd|secret|token|api.?key|otp|pin\b|@.*\.|^\+?\d[\d -]{8,}$/i;
const DOC_TYPES: Record<string, (b: Buffer) => boolean> = {
  '.pdf': (b) => b.subarray(0, 5).toString('latin1') === '%PDF-',
  '.docx': (b) => b[0] === 0x50 && b[1] === 0x4b,
  '.xlsx': (b) => b[0] === 0x50 && b[1] === 0x4b,
  '.md': (b) => !b.subarray(0, 4096).includes(0),
  '.csv': (b) => !b.subarray(0, 4096).includes(0),
  '.markdown': (b) => !b.subarray(0, 4096).includes(0),
};
const newApp = z.object({
  name: z.string().trim().min(2).max(80),
  baseUrl: z.string().trim().max(500).url().refine((u) => /^https?:\/\//i.test(u), 'Use an address starting with http:// or https://'),
  environment: z.enum(['production', 'staging', 'uat', 'development', 'other']).default('staging'),
  stack: z.string().trim().max(200).optional(),
  loginPath: z.string().trim().max(200).regex(/^\//, 'The sign-in page path must start with /').default('/login'),
  successUrlContains: z.string().trim().max(200).optional(),
  description: z.string().trim().max(300).optional(),
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9_-]{1,19}$/, 'Use 2 to 20 letters, digits, - or _, e.g. FINANCEOS').optional(),
  appType: z.enum(['web', 'mobile', 'api', 'desktop']).optional(),
  tech: z.object({ frontend: z.string().trim().max(60).optional(), backend: z.string().trim().max(60).optional(), database: z.string().trim().max(60).optional() }).strict().optional(),
  tags: z.array(z.string().trim().min(1).max(30)).max(20).optional(),
  /** Register as a draft ("In Setup"); it cannot run until it is published. */
  draft: z.boolean().optional(),
});
const appPatch = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  baseUrl: z.string().trim().max(500).url().refine((u) => /^https?:\/\//i.test(u), 'Use an address starting with http:// or https://').optional(),
  environment: z.enum(['production', 'staging', 'uat', 'development', 'other']).optional(),
  description: z.string().trim().max(300).optional(),
  status: z.enum(['active', 'inactive', 'archived']).optional(),
});
const loginBody = z.object({
  label: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/, 'Use letters, digits, dot, dash or underscore, up to 40 characters, e.g. A-owner'),
  username: z.string().trim().min(1).max(320),
  password: z.string().min(1).max(500),
});

const email = z.string().trim().min(3).max(254);
const password = z.string().min(1).max(200);
const secret = z.string().min(20).max(200);

function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.header('cookie') ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

/**
 * The dashboard: pages and a small JSON API over the same stores the command line uses, behind
 * email-and-password sign-in. Every request is limited to the workspace of the person signed in.
 */
export function createDashboard(deps: DashboardDeps) {
  const { db, vault, auth } = deps;
  const hosts = new Set((deps.allowedHosts ?? []).map((h) => h.toLowerCase()));
  const app = express();
  app.disable('x-powered-by');
  if (deps.trustProxy !== undefined) app.set('trust proxy', deps.trustProxy);
  app.use(express.json({ limit: '100kb' }));

  const k = deps.rateLimitScale ?? 1;
  const loginByAddress = new RateLimiter(30 * k, 15 * 60_000);
  const loginByEmail = new RateLimiter(8 * k, 15 * 60_000);
  const forgotByAddress = new RateLimiter(20 * k, 3600_000);
  const forgotByEmail = new RateLimiter(5 * k, 3600_000);
  const registerByAddress = new RateLimiter(5 * k, 3600_000);
  const tokenByAddress = new RateLimiter(30 * k, 3600_000);
  const tooMany = () => new AuthError('Too many attempts. Please wait a while and try again.', 429);

  // For the host's health check (Render, load balancers). Before the address check on purpose:
  // their probe arrives with the server's internal address. It reveals nothing.
  app.get('/health', (_req, res) => {
    res.type('text').send('ok');
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');
    // Only the addresses we were told about (protects against DNS rebinding), and only requests our
    // own page can make (protects against forged cross-site posts).
    const host = (req.header('host') ?? '').toLowerCase();
    if (hosts.size && !hosts.has(host)) {
      res.status(403).json({ error: 'This address is not allowed.' });
      return;
    }
    // CI calls (/api/ci) carry a bearer access token and never use the session cookie, so a forged cross-site post cannot use them.
    if (req.method !== 'GET' && req.method !== 'HEAD' && !req.path.startsWith('/api/ci/')) {
      const origin = req.header('origin');
      let originHost = '';
      try {
        originHost = origin ? new URL(origin).host.toLowerCase() : '';
      } catch {
        originHost = '?';
      }
      if (req.header('x-qa-dashboard') !== '1' || (origin && hosts.size && !hosts.has(originHost))) {
        res.status(403).json({ error: 'Request refused.' });
        return;
      }
    }
    next();
  });

  if (!deps.manager && !deps.startRun) throw new Error('createDashboard needs startRun or manager.');
  const manager = deps.manager ?? new RunManager(deps.startRun!);
  const maxParallel = Math.max(1, Math.min(8, deps.maxParallel ?? 4));

  const setCookie = (res: Response, token: string, maxAgeSeconds: number) => {
    res.append('Set-Cookie', `${COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${deps.secureCookies ? '; Secure' : ''}`);
  };
  const clearCookie = (res: Response) => setCookie(res, '', 0);

  const sessionOf = async (req: Request): Promise<{ user: SessionUser; token: string } | null> => {
    const token = readCookie(req, COOKIE);
    if (!token || token.length > 200) return null;
    const user = await auth.resolveSession(token);
    return user ? { user, token } : null;
  };

  /** Everything below the sign-in routes needs a signed-in person with one of these roles. */
  const need = (roles?: Role[]) => async (req: Request, res: Response, next: NextFunction) => {
    const s = await sessionOf(req);
    if (!s) {
      clearCookie(res);
      res.status(401).json({ error: 'Please sign in.' });
      return;
    }
    const policy = await loadPolicy(db, s.user.tenantId);
    res.locals.user = s.user;
    res.locals.token = s.token;
    res.locals.policy = policy;
    // Two-step sign-in required by the workspace and not set up yet: only the setup itself is allowed.
    if (mfaRequiredFor(policy, s.user.role) && !s.user.mfa && !req.path.startsWith('/api/me/')) {
      res.status(403).json({ error: 'Your workspace requires two-step sign-in. Set it up to continue.', mfaSetupRequired: true });
      return;
    }
    if (roles && !roles.includes(s.user.role)) {
      res.status(403).json({ error: 'Your role does not allow this.' });
      return;
    }
    const allowed = await allowedApps(db, s.user.tenantId, s.user.userId, s.user.role, policy);
    res.locals.allowed = allowed;
    if (allowed && !(await resourceVisible(req, s.user.tenantId, new Set(allowed)))) {
      res.status(404).json({ error: 'Not found.' });
      return;
    }
    next();
  };

  /** With application-level access on: is the application behind this address one the person may see? */
  const resourceVisible = async (req: Request, tenantId: string, ok: Set<string>): Promise<boolean> => {
    const isId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);
    const p = req.params as Record<string, string | undefined>;
    const one = async (sql: string, id: string) => {
      const r = (await db.query(sql, [tenantId, id])).rows[0] as any;
      return !r || ok.has(r.application_id); // unknown ids fall through to the route's own "not found"
    };
    if (req.path.startsWith('/api/apps/') && isId(p.id)) return ok.has(p.id);
    if (isId(p.rid) && req.path.startsWith('/api/run-results/')) return one(`SELECT r.application_id FROM run_results rr JOIN runs r ON r.id = rr.run_id WHERE rr.tenant_id = $1 AND rr.id = $2`, p.rid);
    if (isId(p.id) && req.path.startsWith('/api/test-runs/')) return one(`SELECT application_id FROM runs WHERE tenant_id = $1 AND id = $2`, p.id);
    if (isId(p.runId)) return one(`SELECT application_id FROM runs WHERE tenant_id = $1 AND id = $2`, p.runId);
    if (isId(p.id) && req.path.startsWith('/api/defects/')) return one(`SELECT application_id FROM defects WHERE tenant_id = $1 AND id = $2`, p.id);
    if (isId(p.id) && req.path.startsWith('/api/schedules/')) return one(`SELECT application_id FROM schedules WHERE tenant_id = $1 AND id = $2`, p.id);
    if (p.id && req.path.startsWith('/api/queue/')) {
      const q = manager.queuedFor(tenantId).find((x) => x.id === p.id);
      return !q || ok.has(q.applicationId);
    }
    return true;
  };
  /** The applications the person may see (null: all). */
  const scope = (res: Response) => (res.locals.allowed ?? null) as string[] | null;
  const visible = (res: Response, appIdV: string) => { const a = scope(res); return !a || a.includes(appIdV); };
  const policyOf = (res: Response) => res.locals.policy as Policy;
  const clientOf = (req: Request) => ({ ip: req.ip ?? '', userAgent: (req.header('user-agent') ?? '').slice(0, 300) });

  const me = (res: Response) => res.locals.user as SessionUser;
  const stores = (res: Response) => {
    const tenantId = me(res).tenantId;
    return {
      tenantId,
      registry: new TenantRegistry(db, vault, tenantId, scope(res)),
      compiledStore: new CompiledTestStore(db, tenantId),
      scenarioStore: new ScenarioStore(db, tenantId),
      recordingStore: new RecordingStore(db, tenantId),
      repairStore: new RepairStore(db, tenantId),
    };
  };
  const publicUser = (u: SessionUser, policy?: Policy) => ({
    email: u.email, fullName: u.fullName, role: u.role, workspace: u.workspace, mfa: Boolean(u.mfa),
    mfaSetupRequired: policy ? mfaRequiredFor(policy, u.role) && !u.mfa : false,
    canRun: CAN_RUN.includes(u.role), canAuthor: CAN_AUTHOR.includes(u.role), canApprove: CAN_APPROVE.includes(u.role), canTeams: CAN_TEAMS.includes(u.role), canManage: CAN_MANAGE.includes(u.role),
  });

  // ---- sign-in, sign-up and passwords (no session needed) ----
  app.get('/auth/config', (_req, res) => {
    res.json({ allowRegistration: auth.allowRegistration, emailsPrinted: deps.mailKind === 'console' });
  });

  app.get('/auth/me', async (req, res) => {
    const s = await sessionOf(req);
    res.json({ user: s ? publicUser(s.user, await loadPolicy(db, s.user.tenantId)) : null });
  });

  app.post('/auth/register', async (req, res) => {
    if (!registerByAddress.take(req.ip ?? '?')) throw tooMany();
    const b = z
      .object({
        fullName: z.string().max(200), email, companyName: z.string().max(200), designation: z.string().max(200),
        phone: z.string().max(40).optional(), password, confirmPassword: password, acceptTerms: z.boolean(),
      })
      .parse(req.body);
    if (b.password !== b.confirmPassword) throw new AuthError('The two passwords are different.');
    await auth.register(b);
    res.json({ ok: true, message: 'Check your email for a link to confirm your address.' });
  });

  app.post('/auth/verify', async (req, res) => {
    if (!tokenByAddress.take(req.ip ?? '?')) throw tooMany();
    await auth.verifyEmail(z.object({ token: secret }).parse(req.body).token);
    res.json({ ok: true });
  });

  app.post('/auth/resend-verification', async (req, res) => {
    const b = z.object({ email }).parse(req.body);
    if (!forgotByAddress.take(req.ip ?? '?') || !forgotByEmail.take(b.email.toLowerCase())) throw tooMany();
    await auth.resendVerification(b.email);
    res.json({ ok: true, message: 'If that address has an unconfirmed account, we have sent a new link.' });
  });

  app.post('/auth/login', async (req, res) => {
    const b = z.object({ email, password }).parse(req.body);
    const ip = req.ip ?? '?';
    const key = `${ip}|${b.email.toLowerCase()}`;
    if (!loginByAddress.take(ip) || !loginByEmail.take(key)) throw tooMany();
    let r;
    try {
      r = await auth.login(b.email, b.password, clientOf(req));
    } catch (e) {
      const t = await auth.tenantOfEmail(b.email).catch(() => null);
      if (t) await audit(db, t, b.email.toLowerCase(), 'auth.login_failed', b.email.toLowerCase(), {}, ip);
      throw e;
    }
    if (r.mfaTicket) {
      res.json({ mfaRequired: true, ticket: r.mfaTicket });
      return;
    }
    loginByEmail.clear(key);
    setCookie(res, r.token!, r.maxAgeSeconds!);
    await audit(db, r.user.tenantId, r.user.email, 'auth.login', r.user.email, {}, ip);
    res.json({ user: publicUser(r.user, await loadPolicy(db, r.user.tenantId)) });
  });

  // The second step of signing in, with a code from the authenticator app.
  const mfaByAddress = new RateLimiter(20 * k, 15 * 60_000);
  app.post('/auth/login/mfa', async (req, res) => {
    const b = z.object({ ticket: secret, code: z.string().trim().min(6).max(20) }).parse(req.body);
    const ip = req.ip ?? '?';
    if (!mfaByAddress.take(ip) || !loginByAddress.take(ip)) throw tooMany();
    let r;
    try {
      r = await auth.loginMfa(b.ticket, b.code, clientOf(req));
    } catch (e) {
      const who = (await db.query(`SELECT u.tenant_id, u.email FROM auth_tokens a JOIN users u ON u.id = a.user_id WHERE a.token_hash = encode(sha256(convert_to($1, 'UTF8')), 'hex')`, [b.ticket]).catch(() => ({ rows: [] }))).rows[0] as any;
      if (who) await audit(db, who.tenant_id, who.email, 'auth.mfa_failed', who.email, {}, ip);
      throw e;
    }
    setCookie(res, r.token, r.maxAgeSeconds);
    await audit(db, r.user.tenantId, r.user.email, 'auth.login', r.user.email, { mfa: true }, ip);
    if (r.usedRecovery) await audit(db, r.user.tenantId, r.user.email, 'mfa.recovery_used', r.user.email, {}, ip);
    res.json({ user: publicUser(r.user, await loadPolicy(db, r.user.tenantId)), usedRecovery: r.usedRecovery });
  });

  app.post('/auth/logout', async (req, res) => {
    const token = readCookie(req, COOKIE);
    const s = await sessionOf(req);
    if (token) await auth.logout(token);
    if (s) await audit(db, s.user.tenantId, s.user.email, 'auth.logout', s.user.email, {}, req.ip ?? '');
    clearCookie(res);
    res.json({ ok: true });
  });

  app.post('/auth/forgot', async (req, res) => {
    const b = z.object({ email }).parse(req.body);
    if (!forgotByAddress.take(req.ip ?? '?') || !forgotByEmail.take(b.email.toLowerCase())) throw tooMany();
    await auth.forgotPassword(b.email);
    res.json({ ok: true, message: 'If that address has an account, we have emailed a link to reset the password.' });
  });

  app.post('/auth/reset', async (req, res) => {
    if (!tokenByAddress.take(req.ip ?? '?')) throw tooMany();
    const b = z.object({ token: secret, password }).parse(req.body);
    await auth.resetPassword(b.token, b.password);
    clearCookie(res);
    res.json({ ok: true });
  });

  app.post('/auth/change-password', need(), async (req, res) => {
    const b = z.object({ current: password, next: password }).parse(req.body);
    await auth.changePassword(me(res).userId, b.current, b.next, res.locals.token);
    res.json({ ok: true });
  });

  // ---- team & access (users, roles, teams, policies, approvals, audit, sessions, two-step sign-in) ----
  registerAccessRoutes(app, { db, auth, need, me, publicUser, policyOf, clientOf, scope, notifyApproval: (tenantId: string, summary: string, by: string) => notifyApprovers(tenantId, ['owner', 'admin'], 'Deemona QA: a change waits for your approval', [`${by} asked for: ${summary}.`, 'Approve or reject it in Team & Access > Approval Workflows.']) });
  /** Emails the people who can approve, when approval notifications are on. */
  const notifyApprovers = async (tenantId: string, roles: Role[], subject: string, lines: string[]) => {
    if (!deps.alerter) return;
    const to = ((await db.query(`SELECT email FROM users WHERE tenant_id = $1 AND role = ANY($2::text[]) AND disabled_at IS NULL AND password_hash IS NOT NULL`, [tenantId, roles])).rows as any[]).map((r) => r.email as string);
    await deps.alerter.event(tenantId, 'approval', subject, lines, to);
    if (deps.notifier) await deps.notifier.emit(tenantId, { kind: 'approval_needed', level: 'action', severity: 'medium', title: subject.replace(/^Deemona QA: /, ''), body: lines.join(' '), link: '/#/approvals' }).catch(() => undefined);
  };

  const appId = (req: Request) => uuid.parse(req.params.id);

  app.get('/favicon.ico', (_req, res) => {
    res.status(204).end();
  });

  // ---- page ----
  app.get('/', async (_req, res, next) => {
    try {
      res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'");
      let page: string;
      try {
        page = await readFile(PAGE, 'utf8');
      } catch {
        // The dashboard lives in its own repository (deemona-qa-frontend); this is the backend only.
        res.type('text').send('Deemona QA backend is running. The dashboard is served by the separate deemona-qa-frontend site.');
        return;
      }
      res.type('html').send(page);
    } catch (e) {
      next(e);
    }
  });

  // ---- applications ----
  app.get('/api/apps', need(), async (_req, res) => {
    const { tenantId, registry, compiledStore, scenarioStore, recordingStore } = stores(res);
    const apps = await registry.listApplications();
    const out = [];
    for (const a of apps) {
      const total = Number(
        (await db.query('SELECT count(*)::int AS n FROM scenarios WHERE tenant_id = $1 AND application_id = $2', [tenantId, a.id])).rows[0]?.n ?? 0,
      );
      const compiled = await compiledStore.currentFor(a.id);
      const states = { approved: 0, pending_review: 0, rejected: 0 };
      for (const c of compiled.values()) states[c.status]++;
      const last = (
        await db.query(
          `SELECT id, status, started_at, finished_at, created_at FROM runs
            WHERE tenant_id = $1 AND application_id = $2 AND status IN ('completed','cancelled','failed')
            ORDER BY created_at DESC LIMIT 1`,
          [tenantId, a.id],
        )
      ).rows[0] as any;
      let lastRun = null;
      if (last) {
        const counts = (
          await db.query(`SELECT status, count(*)::int AS n FROM run_results WHERE tenant_id = $1 AND run_id = $2 GROUP BY status`, [tenantId, last.id])
        ).rows as { status: string; n: number }[];
        lastRun = {
          id: last.id,
          status: last.status,
          at: new Date(last.finished_at ?? last.created_at).toISOString(),
          counts: Object.fromEntries(counts.map((c) => [c.status, c.n])),
        };
      }
      // Where each approved test stands by its own latest result, however long ago it ran.
      const approvedIds = [...compiled.entries()].filter(([, c]) => c.status === 'approved').map(([id]) => id);
      const latest = approvedIds.length
        ? ((
            await db.query(
              `SELECT DISTINCT ON (rr.scenario_external_id) rr.scenario_external_id AS id, rr.status
                 FROM run_results rr JOIN runs r ON r.id = rr.run_id
                WHERE rr.tenant_id = $1 AND r.application_id = $2 AND rr.status <> 'not_run' AND rr.scenario_external_id = ANY($3)
                ORDER BY rr.scenario_external_id, rr.created_at DESC`,
              [tenantId, a.id, approvedIds],
            )
          ).rows as { id: string; status: string }[])
        : [];
      const health = {
        failing: latest.filter((x) => x.status === 'fail' || x.status === 'blocked').length,
        passing: latest.filter((x) => x.status === 'pass').length,
        neverRun: approvedIds.length - latest.length,
      };
      // Pass rate of each of the last 7 finished runs (oldest first), and how many runs there were.
      const recent = (
        await db.query(
          `SELECT r.id,
                  count(*) FILTER (WHERE rr.status = 'pass')::int AS p,
                  count(*) FILTER (WHERE rr.status IN ('fail','blocked'))::int AS f
             FROM runs r LEFT JOIN run_results rr ON rr.run_id = r.id
            WHERE r.tenant_id = $1 AND r.application_id = $2 AND r.status IN ('completed','cancelled','failed')
            GROUP BY r.id, r.created_at ORDER BY r.created_at DESC LIMIT 7`,
          [tenantId, a.id],
        )
      ).rows as { p: number; f: number }[];
      const passTrend = recent.filter((x) => x.p + x.f > 0).map((x) => Math.round((x.p / (x.p + x.f)) * 1000) / 10).reverse();
      const runCount = Number(
        (await db.query(`SELECT count(*)::int AS n FROM runs WHERE tenant_id = $1 AND application_id = $2 AND status IN ('completed','cancelled','failed')`, [tenantId, a.id])).rows[0]?.n ?? 0,
      );
      out.push({
        health,
        description: a.description, status: a.status, runCount, passTrend,
        // Coverage: share of the application's cases that have an approved test.
        coverage: total ? Math.round((states.approved / total) * 1000) / 10 : 0,
        id: a.id, name: a.name, baseUrl: a.baseUrl, environment: a.environment, stack: a.stack, code: a.code, appType: a.appType, tags: a.tags,
        cases: total, ...states, notCompiled: Math.max(0, total - compiled.size), lastRun,
      });
    }
    res.json({ apps: out, active: publicActive(tenantId), maxParallel });
  });

  // ---- setting up an application ----
  app.post('/api/apps', need(CAN_APPROVE), async (req, res) => {
    const { registry } = stores(res);
    const b = newApp.parse(req.body);
    if (deps.blockPrivateTargets && isPrivateTarget(b.baseUrl)) {
      throw new AuthError('This address points at a private or local network, which a hosted QA server cannot test. Use the application\'s public address.', 400);
    }
    const created = await registry.createApplication({
      name: b.name, baseUrl: b.baseUrl, environment: b.environment, stack: b.stack ?? [b.tech?.frontend, b.tech?.backend, b.tech?.database].filter(Boolean).join(' · '),
      loginRecipe: { path: b.loginPath, ...(b.successUrlContains ? { successUrlContains: b.successUrlContains } : {}) },
      description: b.description, code: b.code, appType: b.appType, tech: b.tech, tags: b.tags ? [...new Set(b.tags.map((t) => t.toLowerCase()))] : [], status: b.draft ? 'setup' : 'active',
    });
    await audit(db, me(res).tenantId, me(res).email, 'application.registered', created.name, { code: created.code, environment: b.environment, draft: Boolean(b.draft) }, req.ip ?? '');
    res.status(201).json({ id: created.id, name: created.name, code: created.code, status: created.status });
  });

  // Edit an application's details, or mark it inactive / archived (and back).
  app.patch('/api/apps/:id', need(CAN_APPROVE), async (req, res) => {
    const { registry, tenantId } = stores(res);
    const b = appPatch.parse(req.body ?? {});
    if (b.baseUrl && deps.blockPrivateTargets && isPrivateTarget(b.baseUrl)) {
      throw new AuthError('This address points at a private or local network, which a hosted QA server cannot test. Use the application\'s public address.', 400);
    }
    const id = appId(req);
    if (b.status === 'active' && (await registry.getApplication(id)).status === 'setup') throw new ConflictError('This application is still in setup. Publish it from its setup page.');
    if (b.status && b.status !== 'active' && manager.hasRunFor(tenantId, id)) {
      throw new AuthError('A run of this application is going or waiting. Wait for it to finish, or cancel it, first.', 409);
    }
    const a = await registry.updateApplication(id, b);
    res.json({ id: a.id, name: a.name, status: a.status, description: a.description });
  });

  // Test logins: the password goes in, is encrypted at once, and never comes back out.
  app.get('/api/apps/:id/logins', need(), async (req, res) => {
    res.json({ logins: (await stores(res).registry.listCredentials(appId(req))).map((c) => ({ label: c.label, createdAt: c.createdAt, environmentId: c.environmentId, environmentName: c.environmentName, environmentKind: c.environmentKind })) });
  });
  /** Production logins are a separate permission: only owners and admins add or remove them. */
  const loginScope = async (res: Response, applicationId: string, environmentId: string | null) => {
    if (!environmentId) return null;
    const e = await new EnvironmentStore(db, me(res).tenantId).get(environmentId);
    if (e.applicationId !== applicationId) throw new NotFoundError('That environment belongs to another application.');
    if (e.kind === 'production' && !CAN_MANAGE.includes(me(res).role)) throw new AuthError('Only owners and admins can add or remove production logins.', 403);
    return e;
  };
  app.post('/api/apps/:id/logins', need(CAN_APPROVE), async (req, res) => {
    const b = loginBody.extend({ environmentId: uuid.nullable().optional() }).parse(req.body);
    // Without the field (older screens): a login for an application that is itself production belongs to that production environment.
    let envId = b.environmentId ?? null;
    if (b.environmentId === undefined) {
      const p = (await db.query(`SELECT id, kind FROM app_environments WHERE tenant_id = $1 AND application_id = $2 AND is_primary`, [me(res).tenantId, appId(req)])).rows[0] as any;
      if (p?.kind === 'production') envId = p.id;
    }
    const e = await loginScope(res, appId(req), envId);
    const meta = await stores(res).registry.saveCredential(appId(req), b.label, { username: b.username, password: b.password }, e?.id ?? null);
    const a = await stores(res).registry.getApplication(appId(req));
    await audit(db, me(res).tenantId, me(res).email, 'login.saved', `${a.name} · ${b.label}`, { environment: e ? e.name : 'all except production' }, req.ip ?? '');
    res.status(201).json({ label: meta.label, environmentId: meta.environmentId });
  });
  app.delete('/api/apps/:id/logins/:label', need(CAN_APPROVE), async (req, res) => {
    const envId = typeof req.query.environmentId === 'string' && req.query.environmentId ? uuid.parse(req.query.environmentId) : null;
    const e = await loginScope(res, appId(req), envId);
    const label = z.string().max(80).parse(req.params.label);
    await stores(res).registry.deleteCredential(appId(req), label, e?.id ?? null);
    const a = await stores(res).registry.getApplication(appId(req));
    await audit(db, me(res).tenantId, me(res).email, 'login.removed', `${a.name} · ${label}`, { environment: e ? e.name : 'all except production' }, req.ip ?? '');
    res.json({ ok: true });
  });

  // The scenario document arrives as the raw body; its name comes in a header.
  // ---- import wizard: upload, map columns, preview and check, then import ----
  // Uploaded files wait here (in memory, never on disk) for 30 minutes while the person maps and checks them.
  const uploads = new Map<string, { tenantId: string; appId: string; fileName: string; size: number; read: ReadFile; at: number }>();
  const sweep = () => { const cut = Date.now() - 30 * 60_000; for (const [k, v] of uploads) if (v.at < cut) uploads.delete(k); while (uploads.size > 50) uploads.delete(uploads.keys().next().value!); };
  const getUpload = (res: Response, appIdValue: string, token: string) => {
    const u = uploads.get(token);
    if (!u || u.tenantId !== me(res).tenantId || u.appId !== appIdValue) throw new NotFoundError('That upload has expired. Upload the file again.');
    u.at = Date.now();
    return u;
  };
  const mappingSchema = z.object(Object.fromEntries(FIELDS.map((f) => [f, z.string().max(200).optional()]))) as z.ZodType<Mapping>;
  const wizOpts = z.object({ updateExisting: z.boolean().default(true), skipDuplicates: z.boolean().default(true), autoTags: z.boolean().default(false) }).default({ updateExisting: true, skipDuplicates: true, autoTags: false });
  const pickTables = (u: { read: ReadFile }, table: number | 'all') => (table === 'all' ? u.read.tables : [u.read.tables[table]].filter(Boolean)) as ReadFile['tables'];
  const existingHashes = async (tenantId: string, id: string) =>
    new Map(((await db.query('SELECT external_id, source_hash FROM scenarios WHERE tenant_id = $1 AND application_id = $2', [tenantId, id])).rows as any[]).map((r) => [r.external_id as string, r.source_hash as string]));

  app.post('/api/apps/:id/import/upload', need(CAN_AUTHOR), express.raw({ type: 'application/octet-stream', limit: MAX_DOC_BYTES }), async (req, res) => {
    const { tenantId, registry } = stores(res);
    const id = appId(req);
    await registry.getApplication(id);
    const body = req.body as Buffer;
    if (!Buffer.isBuffer(body) || !body.length) throw new AuthError('No file was received.', 400);
    let fileName = '';
    try { fileName = decodeURIComponent(req.header('x-file-name') ?? ''); } catch { /* unnamed */ }
    fileName = fileName.replace(/[\\/\u0000-\u001f]/g, '').slice(0, 160);
    const ext = (/\.[A-Za-z0-9]{1,8}$/.exec(fileName)?.[0] ?? '').toLowerCase();
    if (ext === '.xls') throw new AuthError('Old .xls files cannot be read. Open the file in Excel and save it as .xlsx.', 400);
    const looksRight = DOC_TYPES[ext];
    if (!looksRight) throw new AuthError('Use an Excel (.xlsx), CSV, Word (.docx), PDF or Markdown (.md) file.', 400);
    if (!looksRight(body)) throw new AuthError(`That file does not look like a real ${ext} file.`, 400);
    const tmp = path.join(os.tmpdir(), `qa-wizard-${randomBytes(8).toString('hex')}${ext}`);
    await writeFile(tmp, body, { mode: 0o600 });
    let read: ReadFile;
    try {
      read = await readImportFile(tmp, ext);
    } catch (e) {
      throw new AuthError(`The file could not be read: ${e instanceof Error ? e.message : String(e)}`, 400);
    } finally {
      await rm(tmp, { force: true });
    }
    sweep();
    const token = randomBytes(18).toString('base64url');
    uploads.set(token, { tenantId, appId: id, fileName, size: body.length, read, at: Date.now() });
    const saved = (await db.query('SELECT id, name, header_sig, mapping FROM import_mappings WHERE tenant_id = $1 ORDER BY name', [tenantId])).rows as any[];
    res.json({
      token, fileName, size: body.length, kind: read.kind, warnings: read.warnings.slice(0, 20),
      textCases: read.kind === 'text' ? read.textScenarios?.length ?? 0 : undefined,
      tables: read.tables.map((t) => {
        const sig = headerSignature(t.header);
        const match = saved.find((m) => m.header_sig === sig);
        return { name: t.name, header: t.header, rowCount: t.rows.length, sample: t.rows.slice(0, 5), mapping: match ? match.mapping : autoMap(t.header), savedMapping: match ? match.name : null };
      }),
      savedMappings: saved.map((m) => ({ id: m.id, name: m.name, mapping: m.mapping })),
      fields: FIELDS, required: REQUIRED,
    });
  });

  app.post('/api/apps/:id/import/preview', need(CAN_AUTHOR), async (req, res) => {
    const { tenantId } = stores(res);
    const id = appId(req);
    const b = z.object({ token: z.string().max(60), table: z.union([z.number().int().min(0), z.literal('all')]).default(0), mapping: mappingSchema.default({}), options: wizOpts }).parse(req.body ?? {});
    const u = getUpload(res, id, b.token);
    const existing = await existingHashes(tenantId, id);
    const rows = u.read.kind === 'text' ? scenariosFromText(u.read.textScenarios ?? [], existing, b.options) : checkRows(pickTables(u, b.table), b.mapping, existing, b.options);
    const count = (st: string) => rows.filter((r) => r.status === st).length;
    const ok = rows.filter((r) => r.scenario && r.status !== 'duplicate');
    const types = new Map<string, number>();
    for (const r of ok) types.set(r.testType || 'not set', (types.get(r.testType || 'not set') ?? 0) + 1);
    const missing = u.read.kind === 'tables' ? REQUIRED.filter((f) => !b.mapping[f]) : [];
    res.json({
      summary: {
        rows: rows.length, valid: ok.length, new: count('new'), update: count('update'), unchanged: count('unchanged'), duplicate: count('duplicate'), invalid: count('invalid'),
        willImport: count('new') + (b.options.updateExisting ? count('update') : 0),
      },
      insights: {
        modules: new Set(ok.map((r) => r.module)).size, types: Object.fromEntries(types), missingRequired: missing,
        alreadyInApp: count('update') + count('unchanged'), duplicatesInFile: count('duplicate'),
      },
      records: rows.slice(0, 1000).map(({ scenario, ...r }) => r),
    });
  });

  app.post('/api/apps/:id/import/commit', need(CAN_AUTHOR), async (req, res) => {
    const { tenantId, scenarioStore } = stores(res);
    const id = appId(req);
    const b = z.object({ token: z.string().max(60), table: z.union([z.number().int().min(0), z.literal('all')]).default(0), mapping: mappingSchema.default({}), options: wizOpts }).parse(req.body ?? {});
    const u = getUpload(res, id, b.token);
    if (manager.hasRunFor(tenantId, id)) throw new ConflictError('A run or job of this application is going or waiting. Import once it has finished.');
    const existing = await existingHashes(tenantId, id);
    const rows = u.read.kind === 'text' ? scenariosFromText(u.read.textScenarios ?? [], existing, b.options) : checkRows(pickTables(u, b.table), b.mapping, existing, b.options);
    const dup = rows.filter((r) => r.status === 'duplicate');
    if (dup.length && !b.options.skipDuplicates) throw new ConflictError(`${dup.length} row(s) repeat an ID that appears earlier in the file (${dup.slice(0, 5).map((r) => r.id).join(', ')}). Fix the file or tick "Skip duplicate IDs".`);
    const take = rows.filter((r) => r.scenario && (r.status === 'new' || (r.status === 'update' && b.options.updateExisting)));
    const skipped = rows.filter((r) => !take.includes(r) && r.status !== 'unchanged').map((r) => ({
      row: r.row, table: r.table, id: r.id,
      reason: r.status === 'update' ? 'Already in the application; "Update existing" was off' : r.issues.join('; ') || 'Skipped',
    }));
    // Cases whose wording is unchanged still refresh priority, type and tags.
    const refresh = rows.filter((r) => r.scenario && r.status === 'unchanged');
    const sum = await scenarioStore.importScenarios(id, [...take, ...refresh].map((r) => r.scenario!), { by: me(res).email });
    uploads.delete(b.token);
    res.json({ added: sum.added.length, updated: sum.changed.length, unchanged: sum.unchanged, skipped: skipped.length, failed: 0, skippedRows: skipped.slice(0, 500), file: u.fileName, addedIds: sum.added.slice(0, 1000), updatedIds: sum.changed.slice(0, 1000) });
  });

  // Suggests a mapping with the AI, from the headers and a few cells (cut short) of the chosen table.
  app.post('/api/apps/:id/import/ai-map', need(CAN_AUTHOR), async (req, res) => {
    const e = await engineFor(res, 'mapping', req);
    if (!e.aiConfigured) throw new ConflictError('The AI key is not set. Auto-detect still works without it.');
    const b = z.object({ token: z.string().max(60), table: z.number().int().min(0).default(0) }).parse(req.body ?? {});
    const u = getUpload(res, appId(req), b.token);
    const t = u.read.tables[b.table];
    if (!t) throw new NotFoundError('Table not found.');
    const sample = t.rows.slice(0, 3).map((r) => r.map((c) => (SECRET_LIKE.test(c) ? '***' : c.slice(0, 60))));
    const llm = e.makeLlm();
    const r = await llm.complete({
      system: 'You map spreadsheet columns to test-case fields. Answer with one JSON object and nothing else.',
      messages: [{ role: 'user', content: `Fields: ${FIELDS.join(', ')} (testData = input values; preconditions = setup that must be true first; expected = expected result).\nColumns: ${JSON.stringify(t.header)}\nFirst rows: ${JSON.stringify(sample)}\nReturn {"field": "exact column name"} for each field that has a matching column. Leave out fields with no column. Use each column once.` }],
      maxTokens: 400,
    });
    const m = /\{[\s\S]*\}/.exec(r.text);
    let parsed: Record<string, unknown> = {};
    try { parsed = m ? JSON.parse(m[0]) : {}; } catch { parsed = {}; }
    const mapping: Mapping = {};
    for (const f of FIELDS) { const v = parsed[f]; if (typeof v === 'string' && t.header.includes(v)) mapping[f] = v; }
    res.json({ mapping, model: llm.model, tokens: { input: r.inputTokens, output: r.outputTokens } });
  });

  app.post('/api/import-mappings', need(CAN_AUTHOR), async (req, res) => {
    const { tenantId } = stores(res);
    const b = z.object({ name: z.string().trim().min(2).max(60), header: z.array(z.string().max(200)).max(200).default([]), mapping: mappingSchema }).parse(req.body ?? {});
    await db.query(
      `INSERT INTO import_mappings (tenant_id, name, header_sig, mapping, created_by) VALUES ($1,$2,$3,$4::jsonb,$5)
       ON CONFLICT (tenant_id, name) DO UPDATE SET header_sig = EXCLUDED.header_sig, mapping = EXCLUDED.mapping`,
      [tenantId, b.name, headerSignature(b.header), JSON.stringify(b.mapping), me(res).email]);
    res.json({ ok: true });
  });
  app.delete('/api/import-mappings/:mid', need(CAN_AUTHOR), async (req, res) => {
    const { tenantId } = stores(res);
    await db.query('DELETE FROM import_mappings WHERE tenant_id = $1 AND id = $2', [tenantId, z.string().uuid().parse(req.params.mid)]);
    res.json({ ok: true });
  });

  // ---- AI Test Generation: requirements in, draft test cases out (nothing runs until reviewed and approved) ----
  const genSettings = z.object({
    source: z.enum(['requirements', 'feature', 'document', 'prompt']).default('requirements'),
    text: z.string().trim().min(20, 'Write at least a sentence or two of requirements.').max(60_000),
    instructions: z.string().trim().max(2000).default(''),
    types: z.array(z.enum(TEST_TYPES)).min(1).max(7),
    coverage: z.enum(['basic', 'standard', 'comprehensive']).default('standard'),
    modules: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
    format: z.enum(['steps', 'bdd']).default('steps'),
    language: z.enum(['english', 'hindi']).default('english'),
  });
  const genContext = async (res: Response, id: string, b: z.infer<typeof genSettings>) => {
    const a = await stores(res).registry.getApplication(id);
    const existing = await stores(res).scenarioStore.list(id);
    const ai = await getSection(db, me(res).tenantId, 'ai');
    return { a, existing, settings: { ...b, appName: a.name, existingTitles: existing.map((s) => s.title), maxCases: ai.maxCasesPerRequest, orgPrompt: ai.useOrgPrompt ? ai.orgPrompt : undefined } };
  };
  app.post('/api/apps/:id/generate/extract', need(CAN_AUTHOR), express.raw({ type: 'application/octet-stream', limit: MAX_DOC_BYTES }), async (req, res) => {
    await stores(res).registry.getApplication(appId(req));
    const body = req.body as Buffer;
    if (!Buffer.isBuffer(body) || !body.length) throw new AuthError('No file was received.', 400);
    let name = '';
    try { name = decodeURIComponent(req.header('x-file-name') ?? ''); } catch { /* unnamed */ }
    const ext = (/\.[A-Za-z0-9]{1,8}$/.exec(name)?.[0] ?? '').toLowerCase();
    const ok: Record<string, (b: Buffer) => boolean> = { ...DOC_TYPES, '.txt': (b) => !b.subarray(0, 4096).includes(0) };
    if (!ok[ext]) throw new AuthError('Use a Word (.docx), PDF, Excel (.xlsx), Markdown, text or CSV file.', 400);
    if (!ok[ext]!(body)) throw new AuthError(`That file does not look like a real ${ext} file.`, 400);
    let text = '';
    try { text = await documentText(body, ext); } catch (e) { throw new AuthError(`The document could not be read: ${e instanceof Error ? e.message : String(e)}`, 400); }
    if (text.length < 20) throw new AuthError('No readable text was found in that file. A scanned PDF has no text; copy the requirements in instead.', 400);
    res.json({ text, chars: text.length, cut: text.length >= 60_000 });
  });
  app.post('/api/apps/:id/generate/estimate', need(CAN_AUTHOR), async (req, res) => {
    const e = await engineFor(res, 'generation', req);
    const b = genSettings.parse(req.body ?? {});
    const { settings } = await genContext(res, appId(req), b);
    res.json({ estimate: estimateGenerate(settings, e.model), aiConfigured: e.aiConfigured, model: e.model });
  });
  const suggestIds = (cases: GenCase[], appName: string, taken: Set<string>) => {
    const app3 = idCode(appName, 3);
    return cases.map((c) => {
      const prefix = `${app3}-${idCode(c.module, 4)}`;
      let n = 1;
      let id = '';
      do { id = `${prefix}-${String(n).padStart(3, '0')}`; n++; } while (taken.has(id) && n < 1000);
      taken.add(id);
      return { ...c, id };
    });
  };
  app.post('/api/apps/:id/generate', need(CAN_AUTHOR), async (req, res) => {
    const e = await engineFor(res, 'generation', req);
    if (!e.aiConfigured) throw new ConflictError('The AI key is not set. Put ANTHROPIC_API_KEY in the .env file and restart.');
    const id = appId(req);
    const b = genSettings.extend({ confirm: z.literal(true) }).parse(req.body ?? {});
    const { a, existing, settings } = await genContext(res, id, b);
    let out;
    try { out = await generateCases(e.makeLlm(), settings); }
    catch (err) { throw new ConflictError(err instanceof Error ? err.message : String(err)); }
    const cases = suggestIds(out.cases, a.name, new Set(existing.map((s) => s.id)));
    const result = { requirements: out.requirements, cases, truncated: out.truncated };
    const r = await db.query(
      `INSERT INTO generation_batches (tenant_id, application_id, created_by, source, input_preview, settings, result, model, input_tokens, output_tokens, duration_ms)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,$11) RETURNING id, created_at`,
      [me(res).tenantId, id, me(res).email, b.source, b.text.slice(0, 300), JSON.stringify({ ...b, text: undefined }), JSON.stringify(result), out.model, out.inputTokens, out.outputTokens, out.ms]);
    const row = r.rows[0] as any;
    res.json({ id: row.id, at: new Date(row.created_at).toISOString(), ...result, model: out.model, tokens: { input: out.inputTokens, output: out.outputTokens }, ms: out.ms, saved: [] });
  });
  const loadBatch = async (res: Response, appIdValue: string, bid: string) => {
    const row = (await db.query(`SELECT * FROM generation_batches WHERE tenant_id = $1 AND application_id = $2 AND id = $3`, [me(res).tenantId, appIdValue, z.string().uuid().parse(bid)])).rows[0] as any;
    if (!row) throw new NotFoundError('That generation was not found.');
    return row;
  };
  app.get('/api/apps/:id/generate/batches', need(), async (req, res) => {
    await stores(res).registry.getApplication(appId(req));
    const rows = (await db.query(`SELECT id, created_by, source, input_preview, model, created_at, jsonb_array_length(result->'cases') AS n, cardinality(saved) AS s
      FROM generation_batches WHERE tenant_id = $1 AND application_id = $2 ORDER BY created_at DESC LIMIT 15`, [me(res).tenantId, appId(req)])).rows as any[];
    res.json({ batches: rows.map((r) => ({ id: r.id, by: r.created_by, source: r.source, preview: r.input_preview, model: r.model, at: new Date(r.created_at).toISOString(), cases: Number(r.n), saved: Number(r.s) })) });
  });
  app.get('/api/apps/:id/generate/:bid', need(), async (req, res) => {
    const r = await loadBatch(res, appId(req), String(req.params.bid));
    res.json({ id: r.id, at: new Date(r.created_at).toISOString(), ...r.result, settings: r.settings, model: r.model, tokens: { input: r.input_tokens, output: r.output_tokens }, ms: r.duration_ms, saved: r.saved });
  });
  app.post('/api/apps/:id/generate/:bid/save', need(CAN_AUTHOR), async (req, res) => {
    const { scenarioStore } = stores(res);
    const id = appId(req);
    const batch = await loadBatch(res, id, String(req.params.bid));
    const b = z.object({ cases: z.array(z.object({
      key: z.string().max(20), id: z.string().trim().toUpperCase().max(30), title: z.string().trim().min(3).max(120), module: z.string().trim().max(80).default('General'),
      testType: z.enum(TEST_TYPES), priority: z.enum(PRIORITIES), preconditions: z.string().trim().max(500).default(''),
      steps: stepRowsSchema, expected: z.string().trim().min(3).max(3000), tags: tagList.default([]),
    })).min(1).max(100) }).parse(req.body ?? {});
    const saved: string[] = [];
    const skipped: { key: string; id: string; reason: string }[] = [];
    for (const c of b.cases) {
      if (!CASE_ID.test(c.id)) { skipped.push({ key: c.key, id: c.id, reason: 'The ID must look like FIN-AUTH-001: capital letters, a dash, then 1 to 3 digits.' }); continue; }
      const rows = c.preconditions ? [{ action: `Preconditions: ${c.preconditions}`, data: '', expected: '' }, ...c.steps] : c.steps;
      try {
        await scenarioStore.create(id, c.id, {
          title: c.title, section: c.module || 'General', steps: '', stepRows: rows, expected: c.expected,
          priority: c.priority, testType: c.testType, tags: [...new Set([...c.tags, 'ai-generated'])].slice(0, 12),
        }, me(res).email, `generated by AI (${batch.model})`, 'ai');
        saved.push(c.key);
      } catch (err) {
        skipped.push({ key: c.key, id: c.id, reason: err instanceof CaseExistsError ? err.message : err instanceof Error ? err.message : String(err) });
      }
    }
    if (saved.length) await db.query(`UPDATE generation_batches SET saved = (SELECT array_agg(DISTINCT x) FROM unnest(saved || $2::text[]) x) WHERE id = $1`, [batch.id, saved]);
    res.json({ saved: saved.length, savedKeys: saved, skipped });
  });
  app.get('/api/apps/:id/generate/:bid/export.xlsx', need(), async (req, res) => {
    const r = await loadBatch(res, appId(req), String(req.params.bid));
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Test Cases');
    ws.columns = [
      { header: 'ID', key: 'id', width: 16 }, { header: 'Case Description', key: 'title', width: 44 }, { header: 'Module', key: 'module', width: 20 },
      { header: 'Preconditions', key: 'pre', width: 30 }, { header: 'Steps', key: 'steps', width: 70 }, { header: 'Expected', key: 'expected', width: 50 },
      { header: 'Priority', key: 'priority', width: 10 }, { header: 'Test Type', key: 'type', width: 13 }, { header: 'Covers', key: 'covers', width: 14 },
    ];
    ws.getRow(1).font = { bold: true };
    const safe = (v: string) => (/^[=+\-@\t\r]/.test(v) ? "'" + v : v);
    for (const c of r.result.cases as (GenCase & { id: string })[]) {
      ws.addRow({ id: c.id, title: safe(c.title), module: safe(c.module), pre: safe(c.preconditions), steps: safe(c.steps.map((s, i) => `${i + 1}. ${s.action}${s.data ? ` Test data: ${s.data}.` : ''}${s.expected ? ` Expected: ${s.expected}` : ''}`).join('\n')),
        expected: safe(c.expected), priority: c.priority, type: c.testType, covers: c.covers.join(', ') });
    }
    ws.getColumn('steps').alignment = { wrapText: true, vertical: 'top' };
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="AI generated test cases.xlsx"');
    res.send(Buffer.from(await wb.xlsx.writeBuffer()));
  });

  app.post('/api/apps/:id/import', need(CAN_AUTHOR), express.raw({ type: 'application/octet-stream', limit: MAX_DOC_BYTES }), async (req, res) => {
    const { tenantId, registry } = stores(res);
    const id = appId(req);
    await registry.getApplication(id);
    const body = req.body as Buffer;
    if (!Buffer.isBuffer(body) || !body.length) throw new AuthError('No file was received.', 400);
    let fileName = '';
    try {
      fileName = decodeURIComponent(req.header('x-file-name') ?? '');
    } catch { /* treated as unnamed */ }
    const ext = (/\.[A-Za-z0-9]{1,8}$/.exec(fileName)?.[0] ?? '').toLowerCase();
    const looksRight = DOC_TYPES[ext];
    if (!looksRight) throw new AuthError('Use a .pdf, .docx, .xlsx or .md file.', 400);
    if (!looksRight(body)) throw new AuthError(`That file does not look like a real ${ext} document.`, 400);
    const tmp = path.join(os.tmpdir(), `qa-import-${randomBytes(8).toString('hex')}${ext}`);
    await writeFile(tmp, body, { mode: 0o600 });
    try {
      let parsed;
      try {
        parsed = await parseDocument(tmp);
      } catch (e) {
        throw new AuthError(`The document could not be read: ${e instanceof Error ? e.message : String(e)}`, 400);
      }
      if (!parsed.scenarios.length) throw new AuthError('No test cases were found. The document needs tables with ID, Steps and Expected columns.', 400);
      const sum = await new ScenarioStore(db, tenantId).importScenarios(id, parsed.scenarios, { by: me(res).email });
      res.json({ read: parsed.scenarios.length, added: sum.added.length, changed: sum.changed.length, unchanged: sum.unchanged, notInDocument: sum.removed.length, warnings: parsed.warnings.slice(0, 20) });
    } finally {
      await rm(tmp, { force: true });
    }
  });

  // ---- cases of one application ----
  app.get('/api/apps/:id/cases', need(), async (req, res) => {
    const { tenantId, registry, compiledStore, scenarioStore, recordingStore } = stores(res);
    const id = appId(req);
    const a = await registry.getApplication(id);
    const scenarios = await scenarioStore.list(id);
    const compiled = await compiledStore.currentFor(id);
    const recordings = await recordingStore.all(id);
    const lastRows = (
      await db.query(
        `SELECT DISTINCT ON (rr.scenario_external_id)
                rr.scenario_external_id AS id, rr.status, rr.message, rr.duration_ms, rr.created_at, rr.run_id
           FROM run_results rr JOIN runs r ON r.id = rr.run_id
          WHERE rr.tenant_id = $1 AND r.application_id = $2 AND rr.status <> 'not_run'
          ORDER BY rr.scenario_external_id, rr.created_at DESC`,
        [tenantId, id],
      )
    ).rows as any[];
    const last = new Map(lastRows.map((r) => [r.id as string, r]));
    res.json({
      application: { id: a.id, name: a.name, baseUrl: a.baseUrl, environment: a.environment },
      cases: scenarios.map((s) => {
        const c = compiled.get(s.id);
        const l = last.get(s.id);
        const state: CaseState = c ? c.status : 'not_compiled';
        return {
          id: s.id, section: s.section, title: s.title, state,
          priority: s.priority, testType: s.testType, tags: s.tags, origin: s.origin, updatedAt: s.updatedAt,
          // A short part of the steps, so the list can be searched by description too.
          summary: s.steps.slice(0, 240),
          recorded: recordings.has(s.id), kind: c?.kind ?? null,
          last: l ? { status: l.status, message: String(l.message).slice(0, 400), at: new Date(l.created_at).toISOString(), runId: l.run_id } : null,
        };
      }),
    });
  });

  // ---- the test case repository: create, edit, duplicate, bulk changes, history, export ----
  const tagList = z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9._-]{0,29}$/, 'Tags use letters, digits, dot, dash or underscore, up to 30 characters')).max(12);
  const stepRowsSchema = z.array(z.object({
    action: z.string().trim().min(2).max(500), data: z.string().trim().max(300).default(''), expected: z.string().trim().max(500).default(''),
  })).min(1).max(50);
  const caseFields = z.object({
    title: z.string().trim().min(3).max(120),
    section: z.string().trim().max(80).default('General'),
    steps: z.string().trim().max(6000).default(''),
    stepRows: stepRowsSchema.optional(),
    expected: z.string().trim().min(3).max(3000),
    priority: z.enum(PRIORITIES).default('medium'),
    testType: z.enum(TEST_TYPES).default('functional'),
    tags: tagList.default([]),
  });
  const customValues = async (res: Response, values: Record<string, unknown>, partial: boolean) => {
    const { fields } = await getSection(db, me(res).tenantId, 'customFields');
    try { return cleanCustomValues(fields, values, partial); } catch (e) { throw new AuthError(e instanceof Error ? e.message : String(e), 400); }
  };
  const newCaseId = z.string().trim().toUpperCase().regex(CASE_ID, 'Use an ID like AUTH-01 or TC-FIN-001: capital letters, a dash, then 1 to 3 digits.');
  const wrapExists = async <T>(f: () => Promise<T>) => { try { return await f(); } catch (e) { if (e instanceof CaseExistsError) throw new ConflictError(e.message); throw e; } };

  app.post('/api/apps/:id/cases', need(CAN_AUTHOR), async (req, res) => {
    const { scenarioStore, registry } = stores(res);
    const id = appId(req);
    await registry.getApplication(id);
    const b = caseFields.extend({ id: newCaseId, custom: z.record(z.string(), z.unknown()).optional() }).parse(req.body ?? {});
    if (!b.stepRows?.length && b.steps.length < 5) throw new AuthError('Write the steps.', 400);
    const custom = await customValues(res, b.custom ?? {}, false);
    // Priority and type the person did not choose come from Settings > Project & Test Settings.
    const proj = await getSection(db, me(res).tenantId, 'project');
    if (!(req.body ?? {}).priority) b.priority = proj.defaultPriority;
    if (!(req.body ?? {}).testType) b.testType = proj.defaultType;
    const sc = await wrapExists(() => scenarioStore.create(id, b.id, b, me(res).email));
    if (Object.keys(custom).length) await db.query(`UPDATE scenarios SET custom = $4 WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3`, [me(res).tenantId, id, sc.id, JSON.stringify(custom)]);
    res.status(201).json({ id: sc.id });
  });

  app.patch('/api/apps/:id/cases/:cid', need(CAN_AUTHOR), async (req, res) => {
    const { scenarioStore } = stores(res);
    const id = appId(req);
    const cid = caseId.parse(req.params.cid);
    if (!(await scenarioStore.get(id, cid))) throw new NotFoundError('Case not found.');
    // No defaults here: a field left out keeps its current value.
    const b = z.object({
      title: z.string().trim().min(3).max(120), section: z.string().trim().max(80), steps: z.string().trim().min(5).max(6000),
      expected: z.string().trim().min(3).max(3000), priority: z.enum(PRIORITIES), testType: z.enum(TEST_TYPES), tags: tagList,
      stepRows: stepRowsSchema, custom: z.record(z.string(), z.unknown()),
    }).partial().parse(req.body ?? {});
    // Custom fields describe the case; they are not part of what the test checks, so they change at once.
    if (b.custom) {
      const cur = ((await db.query(`SELECT custom FROM scenarios WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3`, [me(res).tenantId, id, cid])).rows[0] as any)?.custom ?? {};
      const next = { ...cur, ...(await customValues(res, b.custom, true)) };
      await db.query(`UPDATE scenarios SET custom = $4 WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3`, [me(res).tenantId, id, cid, JSON.stringify(next)]);
    }
    const { custom: _c, ...wording } = b;
    if (!Object.keys(wording).length) { res.json({ id: cid, wordingChanged: false, revision: null }); return; }
    // An approved case keeps its approved wording and test; a change to the wording waits for approval.
    const approved = (await stores(res).compiledStore.currentFor(id)).get(cid)?.status === 'approved';
    const r = await scenarioStore.update(id, cid, wording, me(res).email, { protectApproved: approved });
    res.json({ id: cid, wordingChanged: r.wordingChanged, revision: r.revision ? { id: r.revision.id } : null });
  });

  app.post('/api/apps/:id/cases/:cid/duplicate', need(CAN_AUTHOR), async (req, res) => {
    const { scenarioStore } = stores(res);
    const id = appId(req);
    const cid = caseId.parse(req.params.cid);
    const src = await scenarioStore.get(id, cid);
    if (!src) throw new NotFoundError('Case not found.');
    const b = z.object({ newId: newCaseId }).parse(req.body ?? {});
    const sc = await wrapExists(() => scenarioStore.create(id, b.newId, {
      title: (src.title + ' (copy)').slice(0, 120), section: src.section, steps: src.steps, expected: src.expected,
      priority: src.priority, testType: src.testType, tags: src.tags,
    }, me(res).email, 'duplicated from ' + cid));
    res.status(201).json({ id: sc.id });
  });

  app.post('/api/apps/:id/cases/bulk', need(CAN_AUTHOR), async (req, res) => {
    const { scenarioStore } = stores(res);
    const id = appId(req);
    const b = z.object({
      ids: idList, priority: z.enum(PRIORITIES).optional(), testType: z.enum(TEST_TYPES).optional(),
      addTags: tagList.optional(), removeTags: tagList.optional(),
    }).parse(req.body ?? {});
    const n = await scenarioStore.bulkSet(id, b.ids, b, me(res).email);
    res.json({ changed: n });
  });

  app.post('/api/apps/:id/cases/delete', need(CAN_APPROVE), async (req, res) => {
    const { scenarioStore, tenantId } = stores(res);
    const id = appId(req);
    if (manager.hasRunFor(tenantId, id)) throw new ConflictError('A run or job of this application is going or waiting. Wait for it to finish first.');
    const b = z.object({ ids: idList }).parse(req.body ?? {});
    res.json({ deleted: await scenarioStore.remove(id, b.ids) });
  });

  app.get('/api/apps/:id/cases/:cid/versions', need(), async (req, res) => {
    const { scenarioStore, registry } = stores(res);
    await registry.getApplication(appId(req));
    res.json({ versions: await scenarioStore.versions(appId(req), caseId.parse(req.params.cid)) });
  });

  // The cases as an Excel file in the same columns the importer reads, so it can be edited and imported back.
  app.get('/api/apps/:id/export/cases.xlsx', need(), async (req, res) => {
    const { registry, scenarioStore, compiledStore, tenantId } = stores(res);
    const id = appId(req);
    const a = await registry.getApplication(id);
    const want = typeof req.query.ids === 'string' && req.query.ids ? new Set(req.query.ids.split(',').slice(0, 5000)) : null;
    const list = (await scenarioStore.list(id)).filter((s) => !want || want.has(s.id));
    const compiled = await compiledStore.currentFor(id);
    const last = new Map(((await db.query(
      `SELECT DISTINCT ON (rr.scenario_external_id) rr.scenario_external_id AS id, rr.status, rr.created_at
         FROM run_results rr JOIN runs r ON r.id = rr.run_id
        WHERE rr.tenant_id = $1 AND r.application_id = $2 AND rr.status <> 'not_run'
        ORDER BY rr.scenario_external_id, rr.created_at DESC`, [tenantId, id])).rows as any[]).map((r) => [r.id, r]));
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Test Cases');
    ws.columns = [
      { header: 'ID', key: 'id', width: 14 }, { header: 'Case Description', key: 'title', width: 44 }, { header: 'Module', key: 'section', width: 24 },
      { header: 'Steps', key: 'steps', width: 70 }, { header: 'Expected', key: 'expected', width: 50 }, { header: 'Priority', key: 'priority', width: 10 },
      { header: 'Test Type', key: 'type', width: 13 }, { header: 'Tags', key: 'tags', width: 24 }, { header: 'Test', key: 'test', width: 16 },
      { header: 'Last Result', key: 'result', width: 12 }, { header: 'Last Executed', key: 'at', width: 20 },
    ];
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    // A spreadsheet treats a leading = + - @ as a formula; keep every cell as plain text.
    const safe = (v: string) => (/^[=+\-@\t\r]/.test(v) ? "'" + v : v);
    for (const s of list) {
      const l = last.get(s.id);
      ws.addRow({
        id: s.id, title: safe(s.title), section: safe(s.section), steps: safe(s.steps), expected: safe(s.expected),
        priority: s.priority, type: s.testType, tags: (s.tags ?? []).join(', '),
        test: compiled.get(s.id)?.status ?? 'not compiled', result: l?.status ?? '', at: l ? new Date(l.created_at).toISOString().replace('T', ' ').slice(0, 16) : '',
      });
    }
    ws.getColumn('steps').alignment = { wrapText: true, vertical: 'top' };
    ws.getColumn('expected').alignment = { wrapText: true, vertical: 'top' };
    const name = (a.name.replace(/[^A-Za-z0-9 _-]/g, '').trim() || 'application') + ' test cases.xlsx';
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.send(Buffer.from(await wb.xlsx.writeBuffer()));
  });

  app.get('/api/apps/:id/cases/:cid', need(), async (req, res) => {
    const { tenantId, registry, compiledStore, scenarioStore, recordingStore } = stores(res);
    const id = appId(req);
    const cid = caseId.parse(req.params.cid);
    const a = await registry.getApplication(id);
    const scenario = await scenarioStore.get(id, cid);
    if (!scenario) throw new NotFoundError('Case not found.');
    const c = (await compiledStore.currentFor(id)).get(cid);
    const rec = (await recordingStore.all(id)).get(cid);
    const proposal = await stores(res).repairStore.pendingFor(id, cid);
    const visuals = await new DbVisualStore(db, tenantId, id).list(cid);
    const history = (
      await db.query(
        `SELECT rr.status, rr.message, rr.duration_ms, rr.created_at, rr.run_id, rr.steps, r.trigger, r.seq
           FROM run_results rr
           JOIN (SELECT id, trigger, ROW_NUMBER() OVER (ORDER BY created_at ASC, id) AS seq FROM runs WHERE tenant_id = $1) r ON r.id = rr.run_id
           JOIN runs rx ON rx.id = rr.run_id
          WHERE rr.tenant_id = $1 AND rx.application_id = $2 AND rr.scenario_external_id = $3 AND rr.status <> 'not_run'
          ORDER BY rr.created_at DESC LIMIT 50`,
        [tenantId, id, cid],
      )
    ).rows as any[];
    // The test that runs today, and who approved it.
    const approvedRow = c && c.status === 'approved'
      ? ((await db.query(`SELECT approved_by, approved_at, created_at FROM compiled_tests WHERE tenant_id = $1 AND application_id = $2 AND scenario_external_id = $3 AND source_hash = $4`,
        [tenantId, id, cid, c.sourceHash])).rows[0] as any)
      : null;
    const firstVersion = (await db.query(`SELECT changed_by, created_at FROM scenario_versions WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3 ORDER BY version ASC LIMIT 1`,
      [tenantId, id, cid])).rows[0] as any;
    const revision = await scenarioStore.pendingRevision(id, cid);
    // A revision's own test, once written, waits next to it for review.
    const revTest = revision
      ? ((await db.query(`SELECT code, model, attempts, note, kind, status FROM compiled_tests WHERE tenant_id = $1 AND application_id = $2 AND scenario_external_id = $3 AND source_hash = $4`,
        [tenantId, id, cid, revision.sourceHash])).rows[0] as any)
      : null;
    const counts = (await db.query(`SELECT count(*) FILTER (WHERE rr.status = 'pass')::int AS p, count(*)::int AS n FROM run_results rr JOIN runs r ON r.id = rr.run_id
        WHERE rr.tenant_id = $1 AND r.application_id = $2 AND rr.scenario_external_id = $3 AND rr.status <> 'not_run'`, [tenantId, id, cid])).rows[0] as any;
    const attachments = (await db.query(`SELECT id, name, mime, size, uploaded_by, created_at FROM case_attachments WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3 ORDER BY created_at`,
      [tenantId, id, cid])).rows as any[];
    const comments = Number((await db.query(`SELECT count(*)::int AS n FROM case_comments WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3`, [tenantId, id, cid])).rows[0]?.n ?? 0);
    const passedSinceApproval = approvedRow ? history.some((h) => h.status === 'pass' && new Date(h.created_at) >= new Date(approvedRow.approved_at ?? 0)) : false;
    res.json({
      id: scenario.id, section: scenario.section, title: scenario.title, steps: scenario.steps, expected: scenario.expected, stepRows: scenario.stepRows ?? null,
      priority: scenario.priority, testType: scenario.testType, tags: scenario.tags, origin: scenario.origin,
      custom: ((await db.query(`SELECT custom FROM scenarios WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3`, [tenantId, id, cid])).rows[0] as any)?.custom ?? {},
      customFields: (await getSection(db, tenantId, 'customFields')).fields,
      createdAt: scenario.createdAt, updatedAt: scenario.updatedAt,
      createdBy: firstVersion?.changed_by || (scenario.origin === 'import' ? 'Imported from a document' : ''),
      application: { id: a.id, name: a.name, environment: a.environment, status: a.status },
      state: (c ? c.status : 'not_compiled') as CaseState,
      code: c?.code ?? null, model: c?.model ?? null, attempts: c?.attempts ?? null, note: c?.note ?? '', kind: c?.kind ?? null, visuals,
      approval: approvedRow ? { by: approvedRow.approved_by, at: approvedRow.approved_at ? new Date(approvedRow.approved_at).toISOString() : null, published: passedSinceApproval } : null,
      revision: revision ? { ...revision, test: revTest ? { code: revTest.code, model: revTest.model, attempts: revTest.attempts, note: revTest.note, kind: revTest.kind } : null } : null,
      totals: { runs: counts?.n ?? 0, passes: counts?.p ?? 0 },
      attachments: attachments.map((x) => ({ id: x.id, name: x.name, mime: x.mime, size: x.size, by: x.uploaded_by, at: new Date(x.created_at).toISOString() })),
      comments,
      repair: proposal && proposal.sourceHash === c?.sourceHash && proposal.oldCode === c?.code ? { id: proposal.id, oldCode: proposal.oldCode, newCode: proposal.newCode, failure: proposal.failure, verified: proposal.verified, note: proposal.note, model: proposal.model, at: proposal.createdAt } : null,
      recording: rec ? { steps: rec.steps, mustProve: rec.mustProve, loginLabel: rec.loginLabel } : null,
      history: history.map((h) => ({ status: h.status, message: String(h.message).slice(0, 1200), durationMs: h.duration_ms, at: new Date(h.created_at).toISOString(), runId: h.run_id, run: Number(h.seq), trigger: h.trigger, steps: h.steps ?? null })),
    });
  });

  // A change to an approved case: approve it (with its new test, or without and write one later) or reject it.
  app.post('/api/apps/:id/cases/:cid/revision', need(CAN_APPROVE), async (req, res) => {
    const { scenarioStore, compiledStore, tenantId } = stores(res);
    const id = appId(req);
    const cid = caseId.parse(req.params.cid);
    const b = z.object({ revisionId: z.string().uuid(), decision: z.enum(['approve', 'approve_without_test', 'reject']) }).parse(req.body ?? {});
    if (manager.hasRunFor(tenantId, id)) throw new ConflictError('A run or job of this application is going or waiting. Decide once it has finished, so the run keeps the version it started with.');
    const by = me(res).email;
    if (b.decision === 'approve') {
      const r = await scenarioStore.pendingRevision(id, cid);
      if (!r || r.id !== b.revisionId) throw new ConflictError('This change was already decided or replaced. Reload the case.');
      if ((await getSection(db, tenantId, 'workflow')).fourEyes) {
        const who = (await db.query(`SELECT proposed_by FROM case_revisions WHERE tenant_id = $1 AND id = $2`, [tenantId, r.id])).rows[0] as any;
        if (who?.proposed_by?.toLowerCase() === by.toLowerCase()) throw new AuthError('You proposed this change, so someone else must approve it (Settings > Workflow & Approvals).', 403);
      }
      const t = (await db.query(`SELECT status FROM compiled_tests WHERE tenant_id = $1 AND application_id = $2 AND scenario_external_id = $3 AND source_hash = $4`, [tenantId, id, cid, r.sourceHash])).rows[0] as any;
      if (!t) throw new ConflictError('The new test for this change has not been written yet. Write it with AI first, or approve the change without a test.');
    }
    await scenarioStore.decideRevision(id, cid, b.revisionId, b.decision === 'reject' ? 'rejected' : 'approved', by, async (tx, hash) => {
      if (b.decision === 'approve') {
        await tx.query(`UPDATE compiled_tests SET status = 'approved', approved_by = $5, approved_at = now()
                         WHERE tenant_id = $1 AND application_id = $2 AND scenario_external_id = $3 AND source_hash = $4`, [tenantId, id, cid, hash, by]);
      }
    });
    void compiledStore;
    res.json({ ok: true });
  });

  // ---- attachments and comments on a case ----
  const ATTACH_TYPES: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf',
    txt: 'text/plain', csv: 'text/csv', json: 'application/json', log: 'text/plain',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', zip: 'application/zip',
  };
  const MAX_ATTACH = 5 * 1024 * 1024;
  app.post('/api/apps/:id/cases/:cid/attachments', need(CAN_RUN), express.raw({ type: 'application/octet-stream', limit: MAX_ATTACH }), async (req, res) => {
    const { scenarioStore, tenantId } = stores(res);
    const id = appId(req);
    const cid = caseId.parse(req.params.cid);
    if (!(await scenarioStore.get(id, cid))) throw new NotFoundError('Case not found.');
    let name = '';
    try { name = decodeURIComponent(String(req.headers['x-file-name'] ?? '')); } catch { name = ''; }
    name = name.replace(/[\\/\u0000-\u001f]/g, '').trim().slice(0, 120);
    const ext = (name.split('.').pop() ?? '').toLowerCase();
    if (!name || !ATTACH_TYPES[ext]) throw new AuthError('Attach images, PDF, text, CSV, JSON, Excel, Word or zip files.', 400);
    const data = req.body as Buffer;
    if (!Buffer.isBuffer(data) || !data.length) throw new AuthError('The file is empty.', 400);
    const n = Number((await db.query(`SELECT count(*)::int AS n FROM case_attachments WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3`, [tenantId, id, cid])).rows[0]?.n ?? 0);
    if (n >= 20) throw new ConflictError('A case can have up to 20 attachments. Remove one first.');
    const r = await db.query(`INSERT INTO case_attachments (tenant_id, application_id, external_id, name, mime, size, data, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [tenantId, id, cid, name, ATTACH_TYPES[ext], data.length, data, me(res).email]);
    res.status(201).json({ id: (r.rows[0] as any).id });
  });
  app.get('/api/apps/:id/cases/:cid/attachments/:aid', need(), async (req, res) => {
    const { tenantId, registry } = stores(res);
    await registry.getApplication(appId(req));
    const aid = z.string().uuid().parse(req.params.aid);
    const r = (await db.query(`SELECT name, mime, data FROM case_attachments WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3 AND id = $4`,
      [tenantId, appId(req), caseId.parse(req.params.cid), aid])).rows[0] as any;
    if (!r) throw new NotFoundError('Attachment not found.');
    // Always a download, never shown in the page: a file someone uploaded must not run as part of the dashboard.
    res.setHeader('Content-Type', r.mime);
    res.setHeader('Content-Disposition', `attachment; filename="${String(r.name).replace(/[^A-Za-z0-9._ -]/g, '_')}"`);
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.send(Buffer.from(r.data));
  });
  app.delete('/api/apps/:id/cases/:cid/attachments/:aid', need(CAN_RUN), async (req, res) => {
    const { tenantId } = stores(res);
    const u = me(res);
    const r = await db.query(`DELETE FROM case_attachments WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3 AND id = $4 AND (uploaded_by = $5 OR $6) RETURNING id`,
      [tenantId, appId(req), caseId.parse(req.params.cid), z.string().uuid().parse(req.params.aid), u.email, CAN_APPROVE.includes(u.role)]);
    if (!r.rows[0]) throw new NotFoundError('Attachment not found, or it is not yours to remove.');
    res.json({ ok: true });
  });
  app.get('/api/apps/:id/cases/:cid/comments', need(), async (req, res) => {
    const { tenantId, registry } = stores(res);
    await registry.getApplication(appId(req));
    const rows = (await db.query(`SELECT id, author, author_name, body, created_at FROM case_comments WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3 ORDER BY created_at`,
      [tenantId, appId(req), caseId.parse(req.params.cid)])).rows as any[];
    res.json({ comments: rows.map((r) => ({ id: r.id, author: r.author, name: r.author_name, body: r.body, at: new Date(r.created_at).toISOString(), mine: r.author === me(res).email })) });
  });
  app.post('/api/apps/:id/cases/:cid/comments', need(), async (req, res) => {
    const { tenantId, scenarioStore } = stores(res);
    const id = appId(req);
    const cid = caseId.parse(req.params.cid);
    if (!(await scenarioStore.get(id, cid))) throw new NotFoundError('Case not found.');
    const b = z.object({ body: z.string().trim().min(1).max(2000) }).parse(req.body ?? {});
    const u = me(res);
    const r = await db.query(`INSERT INTO case_comments (tenant_id, application_id, external_id, author, author_name, body) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [tenantId, id, cid, u.email, u.fullName ?? '', b.body]);
    res.status(201).json({ id: (r.rows[0] as any).id });
  });
  app.delete('/api/apps/:id/cases/:cid/comments/:mid', need(), async (req, res) => {
    const { tenantId } = stores(res);
    const u = me(res);
    const r = await db.query(`DELETE FROM case_comments WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3 AND id = $4 AND (author = $5 OR $6) RETURNING id`,
      [tenantId, appId(req), caseId.parse(req.params.cid), z.string().uuid().parse(req.params.mid), u.email, CAN_MANAGE.includes(u.role)]);
    if (!r.rows[0]) throw new NotFoundError('Comment not found, or it is not yours to remove.');
    res.json({ ok: true });
  });

  // Approving is a decision about code that will run against a live site, so it only ever works on
  // tests that exist and are current; ids with no compiled test are simply not counted.
  app.post('/api/apps/:id/cases/status', need(CAN_APPROVE), async (req, res) => {
    const { registry, compiledStore } = stores(res);
    const id = appId(req);
    await registry.getApplication(id);
    const body = z.object({ ids: idList, status: z.enum(['approved', 'rejected']) }).parse(req.body);
    let ids = body.ids, skipped: string[] = [];
    if (body.status === 'approved' && (await getSection(db, me(res).tenantId, 'workflow')).fourEyes) {
      const mine = await authoredBy(me(res).tenantId, id, body.ids, me(res).email);
      skipped = body.ids.filter((x) => mine.has(x.toUpperCase()));
      ids = body.ids.filter((x) => !mine.has(x.toUpperCase()));
      if (!ids.length) throw new AuthError('You wrote or changed these cases, so someone else must approve their tests (Settings > Workflow & Approvals).', 403);
    }
    const changed = await compiledStore.setStatus(id, ids, body.status, me(res).email);
    res.json({ changed, skipped, ...(skipped.length ? { note: `${skipped.length} case(s) you wrote or changed were left for someone else to approve.` } : {}) });
  });

  /** Cases this person wrote or changed (for the "someone else approves" rule). Upper-case ids. */
  const authoredBy = async (tenantId: string, applicationId: string, ids: string[], email: string): Promise<Set<string>> => {
    const { rows } = await db.query(
      `SELECT DISTINCT upper(external_id) AS id FROM scenario_versions WHERE tenant_id = $1 AND application_id = $2 AND upper(external_id) = ANY($3::text[]) AND lower(changed_by) = lower($4)
       UNION SELECT DISTINCT upper(external_id) FROM case_revisions WHERE tenant_id = $1 AND application_id = $2 AND upper(external_id) = ANY($3::text[]) AND lower(proposed_by) = lower($4)`,
      [tenantId, applicationId, ids.map((x) => x.toUpperCase()), email]);
    return new Set(rows.map((r: any) => r.id as string));
  };

  // ---- runs ----
  /** The run in progress, in full for its own workspace; others only learn that the runner is busy. */
  const publicActive = (tenantId: string) => {
    const cur = manager.current;
    const queued = manager.queuedFor(tenantId).map((q) => ({
      id: q.id, kind: q.kind, applicationId: q.applicationId, applicationName: q.applicationName, trigger: q.trigger, scheduleName: q.scheduleName ?? null, total: q.total,
    }));
    if (!cur) return queued.length ? { state: 'idle', queued } : null;
    if (cur.tenantId !== tenantId) return { busy: true, state: cur.state, queued };
    return {
      kind: cur.kind, note: cur.note ?? null, summary: cur.summary ?? null, caseId: cur.caseId ?? null,
      applicationId: cur.applicationId, applicationName: cur.applicationName, startedAt: cur.startedAt ?? cur.queuedAt,
      total: cur.total, done: cur.done, state: cur.state, runId: cur.runId ?? null, error: cur.error ?? null,
      trigger: cur.trigger, scheduleName: cur.scheduleName ?? null, workers: cur.workers,
      alone: cur.outcome?.parallel.alone.length ?? 0, queued,
    };
  };

  app.get('/api/active', need(), (_req, res) => {
    const act = publicActive(me(res).tenantId) as any;
    if (act && scope(res)) {
      act.queued = (act.queued ?? []).filter((q: any) => visible(res, q.applicationId));
      if (act.applicationId && !visible(res, act.applicationId)) { res.json({ active: { busy: true, state: act.state, queued: act.queued }, maxParallel }); return; }
    }
    res.json({ active: act, maxParallel });
  });

  // ---- starting runs: suites, the production safeguard, and one place every start goes through ----
  const runMetaSchema = {
    name: z.string().trim().max(120).optional(),
    suite: z.string().trim().max(80).optional(),
    confirmProduction: z.string().max(200).optional(),
    parallel: z.number().int().min(1).max(8).optional(),
    video: z.boolean().optional(),
    environmentId: uuid.optional(),
    browser: z.enum(['chromium', 'firefox', 'webkit']).optional(),
    device: z.enum(['desktop', 'android', 'ios']).optional(),
  };
  /** The workspace's environment rules decide who may run where; production also needs the name typed back. */
  const envAllowed = (res: Response, environment: string) => mayRunIn(policyOf(res), me(res).role, environment);
  const envRefusal = (a: { name: string; environment: string }) => new AuthError(`${a.name} is a ${a.environment} application. Your role is not allowed to run tests in ${a.environment}; ask an admin to change the environment access policy.`, 403);
  const productionCheck = (res: Response, a: { name: string; environment: string }, typed?: string) => {
    if (!envAllowed(res, a.environment)) throw envRefusal(a);
    if (a.environment !== 'production') return;
    if ((typed ?? '').trim().toLowerCase() !== a.name.trim().toLowerCase()) throw new ProductionConfirmError([a.name]);
  };
  /** The cases with an approved test that a suite names. */
  const suiteCases = async (res: Response, applicationId: string, suite: string) => {
    const { scenarioStore, compiledStore } = stores(res);
    const [list, compiled] = await Promise.all([scenarioStore.list(applicationId), compiledStore.currentFor(applicationId)]);
    const approved = list.filter((c) => compiled.get(c.id)?.status === 'approved');
    const [kind, ...rest] = suite.split(':');
    const v = rest.join(':').toLowerCase();
    if (kind === 'all') return approved;
    if (kind === 'type') return approved.filter((c) => (c.testType ?? 'functional') === v);
    if (kind === 'tag') return approved.filter((c) => (c.tags ?? []).some((t) => t.toLowerCase() === v));
    if (kind === 'module') return approved.filter((c) => c.section.toLowerCase() === v);
    if (kind === 'priority') return approved.filter((c) => (c.priority ?? 'medium') === v);
    if (kind === 'saved' && /^[0-9a-f-]{36}$/.test(v)) {
      const sv = (await db.query(`SELECT filter FROM app_suites WHERE tenant_id = $1 AND application_id = $2 AND id = $3`, [me(res).tenantId, applicationId, v])).rows[0] as any;
      if (!sv) throw new NotFoundError('That test suite no longer exists.');
      return approved.filter((c) => matchSuite(sv.filter, c));
    }
    throw new ConflictError('Unknown test suite.');
  };
  const launch = async (res: Response, a: Awaited<ReturnType<TenantRegistry['getApplication']>>, o: {
    ids?: string[]; sections?: string[]; suite?: string; name?: string; parallel?: number; headless?: boolean; rerunOf?: string; confirmProduction?: string; video?: boolean;
    environmentId?: string; browser?: 'chromium' | 'firefox' | 'webkit'; device?: 'desktop' | 'android' | 'ios'; ciRef?: string;
  }) => {
    const { tenantId, scenarioStore } = stores(res);
    if (a.status !== 'active') throw new AuthError(`${a.name} is ${a.status}. Mark it active before running its tests.`, 409);
    // Another environment of the application: its own address and kind, and its own permission check.
    let env: Awaited<ReturnType<EnvironmentStore['get']>> | null = null;
    if (o.environmentId) {
      env = await new EnvironmentStore(db, tenantId).get(o.environmentId);
      if (env.applicationId !== a.id) throw new NotFoundError('That environment belongs to another application.');
      if (env.status !== 'active') throw new ConflictError(`The ${env.name} environment of ${a.name} is inactive. Mark it active in Settings > Environments first.`);
      if (env.primary) env = null;
    }
    const target = env ? { ...a, environment: env.kind } : a;
    productionCheck(res, target, o.confirmProduction);
    const ex = await getSection(db, tenantId, 'execution');
    if (o.browser && !ex.browsers.includes(o.browser)) throw new ConflictError(`${BROWSER_LABEL[o.browser]} is not one of the browsers this workspace allows (Settings > Test Execution).`);
    if (o.device && !ex.devices.includes(o.device)) throw new ConflictError(`${DEVICE_LABEL[o.device]} is not one of the devices this workspace allows (Settings > Test Execution).`);
    if ((o.browser ?? ex.defaultBrowser) === 'firefox' && (o.device ?? ex.defaultDevice) !== 'desktop') throw new ConflictError('Firefox cannot emulate phones. Choose Chrome or Safari (WebKit) for mobile runs.');
    if (manager.hasRunFor(tenantId, a.id)) throw new ConflictError(`A run of ${a.name} is already in progress or waiting. Wait for it or cancel it.`);
    let ids = o.ids;
    if (!ids && o.suite && o.suite !== 'custom' && o.suite !== 'rerun') {
      ids = (await suiteCases(res, a.id, o.suite)).map((c) => c.id);
      if (!ids.length) throw new AuthError('No case in this suite has an approved test yet.', 400);
    }
    const selected = selectScenarios(await scenarioStore.list(a.id), ids, o.sections);
    if (!selected.length) throw new AuthError('No cases match.', 400);
    let suite = o.suite ?? (o.ids ? 'custom' : o.sections?.length ? `module:${o.sections[0]}` : 'all');
    // A saved suite is recorded by its name, which is what people see in the run list.
    if (suite.startsWith('saved:')) {
      const sv = (await db.query(`SELECT name FROM app_suites WHERE tenant_id = $1 AND id::text = $2`, [tenantId, suite.slice(6)])).rows[0] as any;
      if (sv) suite = 'saved:' + sv.name;
    }
    const workers = Math.min(o.parallel ?? 1, maxParallel);
    try {
      const run = manager.enqueue({
        tenantId, applicationId: a.id, applicationName: a.name, total: selected.length, ids, sections: o.sections, headless: o.headless ?? false, workers,
        meta: {
          name: o.name || `${a.name}${env ? ` (${env.name})` : ''} – ${suiteLabel(suite)}`, suite, triggeredBy: me(res).email, rerunOf: o.rerunOf,
          environment: env?.kind,
          plan: { ids, sections: o.sections, parallel: workers, ...(o.video ? { video: true } : {}), ...(env ? { environmentId: env.id } : {}), ...(o.browser ? { browser: o.browser } : {}), ...(o.device ? { device: o.device } : {}), ...(o.ciRef ? { ciRef: o.ciRef } : {}) },
        },
      });
      return { started: run.state === 'running', queued: run.state === 'queued', total: selected.length, workers: run.workers, application: a.name };
    } catch (e) {
      if (e instanceof QueueFullError) throw new ConflictError(e.message);
      throw e;
    }
  };

  app.post('/api/apps/:id/runs', need(CAN_RUN), async (req, res) => {
    const { registry } = stores(res);
    const a = await registry.getApplication(appId(req));
    const body = z.object({ ids: idList.optional(), sections: z.array(z.string().min(1).max(80)).max(20).optional(), headless: z.boolean().optional(), ...runMetaSchema }).parse(req.body ?? {});
    res.status(202).json(await launch(res, a, body));
  });

  // What a run would include, before starting it.
  app.post('/api/apps/:id/runs/preview', need(CAN_RUN), async (req, res) => {
    const { registry } = stores(res);
    const a = await registry.getApplication(appId(req));
    const b = z.object({ suite: z.string().max(80).default('all'), ids: idList.optional() }).parse(req.body ?? {});
    const cases = b.ids ? (await stores(res).scenarioStore.list(a.id)).filter((c) => b.ids!.map((x) => x.toUpperCase()).includes(c.id.toUpperCase())) : await suiteCases(res, a.id, b.suite);
    const ex = await getSection(db, me(res).tenantId, 'execution');
    const envs = (await new EnvironmentStore(db, me(res).tenantId).forApp(a.id)).map((e) => ({ id: e.id, name: e.name, kind: e.kind, baseUrl: e.baseUrl, status: e.status, primary: e.primary, canRun: envAllowed(res, e.kind) }));
    res.json({
      environments: envs, execution: { browsers: ex.browsers, defaultBrowser: ex.defaultBrowser, devices: ex.devices, defaultDevice: ex.defaultDevice, parallel: ex.parallel, video: ex.video },
      count: cases.length, ids: cases.slice(0, 200).map((c) => c.id), environment: a.environment, status: a.status,
      production: a.environment === 'production', canRunProduction: envAllowed(res, 'production'), canRunHere: envAllowed(res, a.environment), busy: manager.hasRunFor(me(res).tenantId, a.id),
    });
  });

  // The suites an application offers: everything approved, by type, by tag, by module.
  app.get('/api/apps/:id/suites', need(), async (req, res) => {
    const { registry } = stores(res);
    const a = await registry.getApplication(appId(req));
    const approved = await suiteCases(res, a.id, 'all');
    const count = (f: (c: (typeof approved)[number]) => string[]) => {
      const m = new Map<string, number>();
      for (const c of approved) for (const k of f(c)) m.set(k, (m.get(k) ?? 0) + 1);
      return [...m].sort((x, y) => y[1] - x[1]).map(([value, n]) => ({ value, count: n }));
    };
    res.json({
      all: approved.length,
      types: count((c) => [c.testType ?? 'functional']),
      tags: count((c) => c.tags ?? []).slice(0, 30),
      modules: count((c) => [c.section || 'General']).slice(0, 50),
      saved: await Promise.all(((await db.query(`SELECT id, name, description, filter FROM app_suites WHERE tenant_id = $1 AND application_id = $2 ORDER BY name`, [me(res).tenantId, a.id])).rows as any[])
        .map(async (x) => ({ id: x.id, name: x.name, description: x.description, filter: x.filter, count: approved.filter((c) => matchSuite(x.filter, c)).length }))),
    });
  });

  // ---- Test Runs screen ----
  const runRows = async (tenantId: string, appFilter: string | null, days: number, allowed: string[] | null = null) => {
    const rows = (await db.query(
      `SELECT * FROM (
         SELECT r.id, r.application_id, a.name AS app_name, r.status, r.trigger, r.started_at, r.finished_at, r.created_at,
                r.name, r.suite, COALESCE(NULLIF(r.environment, ''), a.environment) AS environment, r.triggered_by, r.rerun_of, r.plan,
                ROW_NUMBER() OVER (ORDER BY r.created_at ASC, r.id) AS seq,
                COALESCE(json_object_agg(c.status, c.n) FILTER (WHERE c.status IS NOT NULL), '{}'::json) AS counts
           FROM runs r
           JOIN applications a ON a.id = r.application_id
           LEFT JOIN (SELECT run_id, status, count(*)::int AS n FROM run_results WHERE tenant_id = $1 GROUP BY run_id, status) c ON c.run_id = r.id
          WHERE r.tenant_id = $1
          GROUP BY r.id, a.name, a.environment
       ) x WHERE created_at >= now() - make_interval(days => $2) AND ($3::uuid IS NULL OR application_id = $3::uuid) AND ($4::uuid[] IS NULL OR application_id = ANY($4::uuid[]))
       ORDER BY created_at DESC LIMIT 5000`,
      [tenantId, days, appFilter, allowed],
    )).rows as any[];
    const bySeq = new Map(rows.map((r) => [r.id as string, Number(r.seq)]));
    return rows.map((r) => {
      const c = r.counts as Record<string, number>;
      const passed = c.pass ?? 0, failed = c.fail ?? 0, blocked = (c.blocked ?? 0) + (c.needs_review ?? 0), notRun = c.not_run ?? 0;
      const lifecycle = r.status === 'running' || r.status === 'queued' || r.status === 'paused' ? 'in_progress' : r.status === 'failed' ? 'error' : r.status;
      const result = lifecycle === 'in_progress' ? 'in_progress' : failed ? 'failed' : blocked ? 'blocked' : lifecycle === 'completed' && passed ? 'passed' : lifecycle === 'cancelled' ? 'cancelled' : lifecycle === 'error' ? 'error' : 'not_run';
      const trig = String(r.trigger ?? '');
      const suite = r.suite || ((r.plan?.ids?.length) ? 'custom' : 'all');
      return {
        id: r.id as string, number: Number(r.seq), code: 'RUN-' + String(r.seq).padStart(4, '0'), appId: r.application_id as string, appName: r.app_name as string,
        name: r.name || `${r.app_name} – ${suiteLabel(r.rerun_of ? 'rerun' : suite)}`, suite: r.rerun_of ? 'rerun' : suite, suiteLabel: suiteLabel(r.rerun_of ? 'rerun' : suite),
        environment: r.environment as string, total: passed + failed + blocked + notRun, passed, failed, blocked, notRun,
        status: lifecycle as string, result, startedAt: new Date(r.started_at ?? r.created_at).toISOString(),
        seconds: r.started_at && r.finished_at ? Math.round((new Date(r.finished_at).getTime() - new Date(r.started_at).getTime()) / 1000) : r.started_at && lifecycle === 'in_progress' ? Math.round((Date.now() - new Date(r.started_at).getTime()) / 1000) : null,
        triggeredBy: (r.triggered_by as string) || (trig.startsWith('schedule') ? trig : trig === 'cli' ? 'command line' : ''),
        by: r.rerun_of ? 'rerun' : trig.startsWith('schedule') ? 'schedule' : 'manual',
        rerunOf: r.rerun_of ? { id: r.rerun_of as string, code: 'RUN-' + String(bySeq.get(r.rerun_of) ?? '?').padStart(4, '0') } : null,
      };
    });
  };
  type RunRow = Awaited<ReturnType<typeof runRows>>[number];

  app.get('/api/test-runs', need(), async (req, res) => {
    const { tenantId } = stores(res);
    const q = z.object({
      app: uuid.optional().or(z.literal('')), days: z.coerce.number().int().min(1).max(365).default(30),
      tab: z.enum(['all', 'mine', 'scheduled', 'progress', 'failed', 'completed']).default('all'),
      q: z.string().max(100).default(''), suite: z.string().max(80).default(''), env: z.string().max(20).default(''),
      status: z.string().max(20).default(''), by: z.enum(['', 'manual', 'schedule', 'rerun']).default(''),
      page: z.coerce.number().int().min(1).default(1), size: z.coerce.number().int().min(5).max(100).default(10),
    }).parse(req.query);
    const appF = q.app || null;
    if (appF) await stores(res).registry.getApplication(appF);
    const apps = await stores(res).registry.listApplications();
    const appById = new Map(apps.map((a) => [a.id, a]));
    let rows: (RunRow & { scheduleId?: string; queueId?: string })[] = await runRows(tenantId, appF, q.days, scope(res));
    // Waiting in line: not in the database until they start.
    const queued = manager.queuedFor(tenantId).filter((x) => x.kind === 'run' && (!appF || x.applicationId === appF) && visible(res, x.applicationId)).map((x) => ({
      id: x.id, queueId: x.id, number: 0, code: 'Queued', appId: x.applicationId, appName: x.applicationName, name: x.meta?.name || `${x.applicationName} – ${suiteLabel(x.meta?.suite ?? 'all')}`,
      suite: x.meta?.suite ?? 'all', suiteLabel: suiteLabel(x.meta?.suite ?? 'all'), environment: appById.get(x.applicationId)?.environment ?? '',
      total: x.total, passed: 0, failed: 0, blocked: 0, notRun: 0, status: 'queued', result: 'in_progress', startedAt: x.queuedAt, seconds: null,
      triggeredBy: x.meta?.triggeredBy ?? (x.scheduleName ? `schedule: ${x.scheduleName}` : ''), by: x.meta?.rerunOf ? 'rerun' : x.trigger === 'schedule' ? 'schedule' : 'manual', rerunOf: null,
    }));
    // Coming up: the next time of each schedule.
    const sched = (await db.query(
      `SELECT s.id, s.name, s.next_run_at, s.application_id, a.name AS app_name, a.environment FROM schedules s JOIN applications a ON a.id = s.application_id
        WHERE s.tenant_id = $1 AND s.enabled AND s.next_run_at IS NOT NULL AND a.status = 'active' AND ($2::uuid IS NULL OR s.application_id = $2::uuid) ORDER BY s.next_run_at LIMIT 200`,
      [tenantId, appF],
    )).rows.map((s: any) => ({
      id: 'sched-' + s.id, scheduleId: s.id as string, number: 0, code: 'Scheduled', appId: s.application_id, appName: s.app_name, name: s.name, suite: 'all', suiteLabel: suiteLabel('all'),
      environment: s.environment, total: 0, passed: 0, failed: 0, blocked: 0, notRun: 0, status: 'scheduled', result: 'scheduled',
      startedAt: new Date(s.next_run_at).toISOString(), seconds: null, triggeredBy: `schedule: ${s.name}`, by: 'schedule', rerunOf: null,
    }));
    const all = [...queued, ...rows];
    const kpi = {
      total: rows.length,
      passed: rows.filter((r) => r.result === 'passed').length,
      failed: rows.filter((r) => r.result === 'failed').length,
      blocked: rows.filter((r) => r.result === 'blocked').length,
      inProgress: rows.filter((r) => r.status === 'in_progress').length + queued.length,
      scheduled: sched.length,
    };
    const ql = q.q.trim().toLowerCase();
    const filt = (list: typeof all) => list.filter((r) =>
      (!ql || r.code.toLowerCase().includes(ql) || r.name.toLowerCase().includes(ql) || r.appName.toLowerCase().includes(ql)) &&
      (!q.suite || r.suite === q.suite || (q.suite.startsWith('type:') && r.suite === q.suite)) &&
      (!q.env || r.environment === q.env) &&
      (!q.status || r.status === q.status || r.result === q.status) &&
      (!q.by || r.by === q.by));
    const base = filt(all);
    const sbase = filt(sched as typeof all);
    const email = me(res).email;
    const tabs: Record<string, typeof all> = {
      all: base, mine: base.filter((r) => r.triggeredBy === email), scheduled: sbase,
      progress: base.filter((r) => r.status === 'in_progress' || r.status === 'queued'),
      failed: base.filter((r) => r.result === 'failed'), completed: base.filter((r) => r.status === 'completed'),
    };
    const list = tabs[q.tab]!;
    const done = rows.filter((r) => r.status === 'completed');
    const last = done[0] ?? null;
    // Pass rate per day for the last 7 days, from case results.
    const offset = Math.min(840, Math.max(-840, Math.round(Number(req.query.offset) || 0)));
    const trendRows = (await db.query(
      `SELECT to_char(date_trunc('day', (rr.created_at AT TIME ZONE 'UTC') + make_interval(mins => $2)), 'YYYY-MM-DD') AS day, rr.status, count(*)::int AS n
         FROM run_results rr JOIN runs r ON r.id = rr.run_id
        WHERE rr.tenant_id = $1 AND rr.status IN ('pass','fail','blocked','needs_review') AND ($3::uuid IS NULL OR r.application_id = $3::uuid)
          AND rr.created_at >= now() - interval '8 days'
        GROUP BY 1, 2`, [tenantId, offset, appF])).rows as { day: string; status: string; n: number }[];
    const today = new Date(Date.now() + offset * 60_000);
    const trend = [];
    for (let i = 6; i >= 0; i--) {
      const day = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - i)).toISOString().slice(0, 10);
      const pass = trendRows.filter((t) => t.day === day && t.status === 'pass').reduce((x, t) => x + t.n, 0);
      const tot = trendRows.filter((t) => t.day === day).reduce((x, t) => x + t.n, 0);
      trend.push({ day, pass, total: tot, rate: tot ? Math.round((pass / tot) * 1000) / 10 : null });
    }
    res.json({
      kpi, counts: Object.fromEntries(Object.entries(tabs).map(([k, v]) => [k, v.length])),
      total: list.length, page: q.page, size: q.size, rows: list.slice((q.page - 1) * q.size, q.page * q.size),
      lastRun: last && { id: last.id, code: last.code, name: last.name, passed: last.passed, failed: last.failed, blocked: last.blocked, notRun: last.notRun, total: last.total, startedAt: last.startedAt },
      trend, canRunProduction: envAllowed(res, 'production'), maxParallel,
    });
  });

  // Re-run the failed and blocked cases of chosen runs. Each becomes a new run linked to the one it repeats.
  app.post('/api/test-runs/rerun', need(CAN_RUN), async (req, res) => {
    const { tenantId, registry, scenarioStore } = stores(res);
    const b = z.object({ runIds: z.array(uuid).min(1).max(25), cases: idList.optional(), confirmProduction: z.record(z.string(), z.string().max(200)).default({}) }).parse(req.body ?? {});
    const src = (await db.query(
      `SELECT r.id, r.application_id, r.created_at, r.plan, (SELECT count(*) FROM runs r2 WHERE r2.tenant_id = $1 AND (r2.created_at, r2.id) <= (r.created_at, r.id))::int AS seq,
              ARRAY(SELECT scenario_external_id FROM run_results rr WHERE rr.run_id = r.id AND rr.status IN ('fail','blocked','needs_review') ORDER BY scenario_external_id) AS ids
         FROM runs r WHERE r.tenant_id = $1 AND r.id = ANY($2::uuid[]) ORDER BY r.created_at DESC`,
      [tenantId, b.runIds])).rows as { id: string; application_id: string; seq: number; ids: string[]; plan: any }[];
    for (let i = src.length - 1; i >= 0; i--) if (!visible(res, src[i]!.application_id)) src.splice(i, 1);
    if (!src.length) throw new NotFoundError('Those runs were not found.');
    const byApp = new Map<string, typeof src>();
    for (const r of src) byApp.set(r.application_id, [...(byApp.get(r.application_id) ?? []), r]);
    const apps = new Map<string, Awaited<ReturnType<typeof registry.getApplication>>>();
    for (const id of byApp.keys()) apps.set(id, await registry.getApplication(id));
    // Check production before starting anything, so a re-run never half-starts.
    for (const a of apps.values()) if (!envAllowed(res, a.environment)) throw envRefusal(a);
    const prod = [...apps.values()].filter((a) => a.environment === 'production');
    const unconfirmed = prod.filter((a) => (b.confirmProduction[a.id] ?? '').trim().toLowerCase() !== a.name.trim().toLowerCase());
    if (unconfirmed.length) throw new ProductionConfirmError(unconfirmed.map((a) => a.name), unconfirmed.map((a) => a.id));
    const started: { application: string; cases: number; from: string[] }[] = [];
    const skipped: { application: string; reason: string }[] = [];
    for (const [appIdV, runs] of byApp) {
      const a = apps.get(appIdV)!;
      const codes = runs.map((r) => 'RUN-' + String(r.seq).padStart(4, '0'));
      const exists = new Set((await scenarioStore.list(a.id)).map((c) => c.id));
      const only = b.cases ? new Set(b.cases.map((c) => c.toUpperCase())) : null;
      const ids = [...new Set(runs.flatMap((r) => r.ids))].filter((i) => exists.has(i) && (!only || only.has(i.toUpperCase())));
      if (!ids.length) { skipped.push({ application: a.name, reason: `${codes.join(', ')} had no failed or blocked cases.` }); continue; }
      try {
        await launch(res, a, { ids, suite: 'rerun', name: `Re-run failed: ${codes.join(', ')}`.slice(0, 120), rerunOf: runs[0]!.id, confirmProduction: a.name, parallel: 1, environmentId: runs[0]!.plan?.environmentId, browser: runs[0]!.plan?.browser, device: runs[0]!.plan?.device });
        started.push({ application: a.name, cases: ids.length, from: codes });
      } catch (e) {
        skipped.push({ application: a.name, reason: e instanceof Error ? e.message : String(e) });
      }
    }
    res.json({ started, skipped });
  });

  // Run the same cases again, as a new run.
  app.post('/api/test-runs/:id/repeat', need(CAN_RUN), async (req, res) => {
    const { tenantId, registry } = stores(res);
    const b = z.object({ confirmProduction: z.string().max(200).optional() }).parse(req.body ?? {});
    const r = (await db.query(`SELECT application_id, name, suite, plan FROM runs WHERE tenant_id = $1 AND id = $2`, [tenantId, uuid.parse(req.params.id)])).rows[0] as any;
    if (!r) throw new NotFoundError('Run not found.');
    const a = await registry.getApplication(r.application_id);
    const plan = r.plan ?? {};
    // The same cases as before (not the suite as it is today), under the same suite name.
    res.status(202).json(await launch(res, a, { ids: plan.ids, sections: plan.sections, suite: r.suite || (plan.ids ? 'custom' : 'all'), name: r.name || undefined, parallel: plan.parallel, video: plan.video, confirmProduction: b.confirmProduction, environmentId: plan.environmentId, browser: plan.browser, device: plan.device }));
  });

  // A run's configuration as a file, and starting a run from such a file.
  app.get('/api/test-runs/:id/config', need(), async (req, res) => {
    const { tenantId } = stores(res);
    const r = (await db.query(`SELECT r.name, r.suite, r.plan, a.id AS app_id, a.name AS app_name, a.environment FROM runs r JOIN applications a ON a.id = r.application_id WHERE r.tenant_id = $1 AND r.id = $2`, [tenantId, uuid.parse(req.params.id)])).rows[0] as any;
    if (!r) throw new NotFoundError('Run not found.');
    const cfg = { format: RUN_CONFIG_FORMAT, application: { id: r.app_id, name: r.app_name, environment: r.environment }, name: r.name, suite: r.suite || (r.plan?.ids ? 'custom' : 'all'), ids: r.plan?.ids ?? null, sections: r.plan?.sections ?? null, parallel: r.plan?.parallel ?? 1 };
    res.setHeader('Content-Disposition', `attachment; filename="run-config-${String(r.app_name).replace(/[^\w-]+/g, '-').slice(0, 40)}.json"`);
    res.type('application/json').send(JSON.stringify(cfg, null, 2));
  });
  app.post('/api/test-runs/import', need(CAN_RUN), async (req, res) => {
    const { registry } = stores(res);
    const b = z.object({
      config: z.object({
        format: z.literal(RUN_CONFIG_FORMAT), application: z.object({ id: z.string().max(60).optional(), name: z.string().max(200) }),
        name: z.string().max(120).default(''), suite: z.string().max(80).default('all'), ids: idList.nullable().optional(),
        sections: z.array(z.string().min(1).max(80)).max(20).nullable().optional(), parallel: z.number().int().min(1).max(8).default(1),
      }),
      appId: uuid.optional(), confirmProduction: z.string().max(200).optional(), dryRun: z.boolean().default(false),
    }).parse(req.body ?? {});
    const c = b.config;
    const apps = await registry.listApplications();
    const a0 = (b.appId && apps.find((x) => x.id === b.appId)) || apps.find((x) => x.id === c.application.id) || apps.find((x) => x.name.toLowerCase() === c.application.name.toLowerCase());
    if (!a0) throw new NotFoundError(`No application called ${c.application.name} in this workspace. Choose one.`);
    const a = await registry.getApplication(a0.id);
    if (b.dryRun) {
      const cases = c.ids ? c.ids : (await suiteCases(res, a.id, c.suite === 'custom' || c.suite === 'rerun' ? 'all' : c.suite)).map((x) => x.id);
      res.json({ application: { id: a.id, name: a.name, environment: a.environment }, name: c.name, suite: c.suite, suiteLabel: suiteLabel(c.suite), cases: cases.length, parallel: c.parallel });
      return;
    }
    res.status(202).json(await launch(res, a, { ids: c.ids ?? undefined, sections: c.sections ?? undefined, suite: c.ids ? (c.suite === 'rerun' ? 'custom' : c.suite) : c.suite, name: c.name || undefined, parallel: c.parallel, confirmProduction: b.confirmProduction }));
  });

  app.post('/api/active/cancel', need(CAN_RUN), (_req, res) => {
    manager.cancelRunning(me(res).tenantId);
    res.json({ ok: true });
  });

  app.delete('/api/queue/:id', need(CAN_RUN), (req, res) => {
    const id = z.string().min(1).max(40).parse(req.params.id);
    res.json({ removed: manager.removeQueued(me(res).tenantId, id) });
  });

  // ---- compile, map and record (the engine) ----
  const pending = new PendingRecordings();
  const needEngine = (): Engine => {
    if (!deps.engine) throw new ConflictError('This copy cannot compile or record tests.');
    return deps.engine;
  };
  const AI_OFF: Record<string, string> = {
    generation: 'AI test generation is turned off for this workspace (Settings > AI & Test Generation).',
    failureAnalysis: 'AI failure analysis is turned off for this workspace (Settings > AI & Test Generation).',
    assistant: 'AI insights and advice are turned off for this workspace (Settings > AI & Test Generation).',
  };
  /**
   * The AI as this workspace has set it up: its chosen model (only from the models the server allows),
   * its standing instructions, feature switches, and an activity log line for every call.
   */
  const engineFor = async (res: Response, feature: 'generation' | 'failureAnalysis' | 'assistant' | 'writing' | 'mapping', req?: Request): Promise<Engine> => {
    const base = needEngine();
    const u = me(res);
    const ai = await getSection(db, u.tenantId, 'ai');
    if ((feature === 'generation' || feature === 'failureAnalysis' || feature === 'assistant') && !ai[feature]) throw new ConflictError(AI_OFF[feature]!);
    const allowed = base.allowedModels?.length ? base.allowedModels : [base.model];
    const model = ai.model && allowed.includes(ai.model) ? ai.model : allowed[0]!;
    const appIdV = req && typeof req.params?.id === 'string' && /^[0-9a-f-]{36}$/i.test(req.params.id) && req.path.startsWith('/api/apps/') ? req.params.id : null;
    const log = (r: { inputTokens: number; outputTokens: number } | null) => {
      if (!ai.activityLog) return;
      const p = priceFor(model);
      void db.query(`INSERT INTO ai_activity (tenant_id, actor, feature, application_id, model, input_tokens, output_tokens, cost, ok) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [u.tenantId, u.email, feature, appIdV, model, r?.inputTokens ?? 0, r?.outputTokens ?? 0, r && p ? (r.inputTokens * p.input + r.outputTokens * p.output) / 1e6 : null, Boolean(r)]).catch(() => undefined);
    };
    return {
      ...base, model,
      orgNotes: ai.useOrgPrompt && ai.orgPrompt ? ai.orgPrompt : undefined,
      makeLlm: () => {
        const llm = base.makeLlm(model);
        return { model: llm.model, complete: async (q) => { try { const r = await llm.complete(q); log(r); return r; } catch (e) { log(null); throw e; } } };
      },
    };
  };
  const queueJob = (res: Response, job: () => ReturnType<RunManager['enqueueJob']>) => {
    try {
      const j = job();
      res.status(202).json({ started: j.state === 'running', queued: j.state === 'queued' });
    } catch (e) {
      if (e instanceof QueueFullError) res.status(409).json({ error: e.message });
      else throw e;
    }
  };
  const caseParam = z.string().min(1).max(60);

  // What the Setup tab needs to know before offering the buttons.
  app.get('/api/apps/:id/engine', need(), async (req, res) => {
    const { registry } = stores(res);
    const id = appId(req);
    const a = await registry.getApplication(id);
    const e = deps.engine;
    res.json({
      mapPages: countPages(a.siteMap), logins: Object.keys(await registry.loadLoginsForRun(id)).sort(),
      aiConfigured: Boolean(e?.aiConfigured), model: e?.model ?? null, canUseBrowser: Boolean(e?.canUseBrowser),
    });
  });

  const compileBody = z.object({ ids: idList.optional(), force: z.boolean().default(false), trial: z.boolean().default(true), kind: z.enum(['browser', 'api', 'visual']).default('browser'), revisionOf: caseId.optional() });
  app.post('/api/apps/:id/compile/estimate', need(CAN_APPROVE), async (req, res) => {
    const e = await engineFor(res, 'writing', req);
    const body = compileBody.parse(req.body ?? {});
    const plan = await planCompile({ db, vault, tenantId: me(res).tenantId, applicationId: appId(req) }, e, body);
    res.json({ estimate: plan.estimate, logins: plan.logins, aiConfigured: e.aiConfigured, canUseBrowser: e.canUseBrowser });
  });
  app.post('/api/apps/:id/compile', need(CAN_APPROVE), async (req, res) => {
    const e = await engineFor(res, 'writing', req);
    const { tenantId, registry } = stores(res);
    const id = appId(req);
    const a = await registry.getApplication(id);
    const body = compileBody.extend({ confirm: z.literal(true) }).parse(req.body ?? {});
    if (!e.aiConfigured) throw new ConflictError('The AI key is not set. Put ANTHROPIC_API_KEY in the .env file and restart the dashboard.');
    if (body.trial && !e.canUseBrowser) throw new ConflictError('This copy has no screen to open a browser on, so it cannot try tests against the app. Compile without the trial.');
    if (manager.hasRunFor(tenantId, id)) throw new ConflictError(`${a.name} already has a run or job going or waiting.`);
    const plan = await planCompile({ db, vault, tenantId, applicationId: id }, e, body);
    if (!plan.logins.length) throw new ConflictError('Save a test login first (Setup tab). Tests sign in with it.');
    if (!plan.estimate.toCompile) throw new ConflictError('Every selected case already has a test. Tick "Also rewrite cases that already have a test" to redo them.');
    queueJob(res, () => manager.enqueueJob({
      tenantId, applicationId: id, applicationName: a.name, kind: 'compile', total: plan.estimate.toCompile,
      work: (ctx) => runCompileJob({ db, vault, tenantId, applicationId: id }, e, ctx, body),
    }));
  });

  app.post('/api/apps/:id/explore', need(CAN_APPROVE), async (req, res) => {
    const e = await engineFor(res, 'writing', req);
    const { tenantId, registry } = stores(res);
    const id = appId(req);
    const a = await registry.getApplication(id);
    const body = z.object({ loginLabel: z.string().min(1).max(40), maxPages: z.number().int().min(1).max(60).default(30) }).parse(req.body ?? {});
    if (!e.canUseBrowser) throw new ConflictError('This copy has no screen to open a browser on.');
    if (manager.hasRunFor(tenantId, id)) throw new ConflictError(`${a.name} already has a run or job going or waiting.`);
    queueJob(res, () => manager.enqueueJob({
      tenantId, applicationId: id, applicationName: a.name, kind: 'explore', total: body.maxPages,
      work: (ctx) => runExploreJob({ db, vault, tenantId, applicationId: id }, e, ctx, body),
    }));
  });

  app.post('/api/apps/:id/cases/:cid/record', need(CAN_APPROVE), async (req, res) => {
    const e = await engineFor(res, 'writing', req);
    const { tenantId, registry, scenarioStore } = stores(res);
    const id = appId(req);
    const a = await registry.getApplication(id);
    const sc = (await scenarioStore.list(id)).find((s) => s.id.toLowerCase() === caseParam.parse(req.params.cid).toLowerCase());
    if (!sc) throw new NotFoundError('Case not found.');
    const body = z.object({ loginLabel: z.string().min(1).max(40) }).parse(req.body ?? {});
    if (!e.canUseBrowser) throw new ConflictError('This copy has no screen to open a browser on.');
    if (manager.hasRunFor(tenantId, id)) throw new ConflictError(`${a.name} already has a run or job going or waiting.`);
    pending.drop(tenantId, id, sc.id);
    queueJob(res, () => manager.enqueueJob({
      tenantId, applicationId: id, applicationName: a.name, kind: 'record', total: 1, caseId: sc.id,
      work: (ctx) => runRecordJob({ db, vault, tenantId, applicationId: id }, e, ctx, pending, { caseId: sc.id, loginLabel: body.loginLabel }),
    }));
  });

  app.get('/api/apps/:id/cases/:cid/recording/pending', need(CAN_APPROVE), async (req, res) => {
    const { tenantId, registry } = stores(res);
    const id = appId(req);
    await registry.getApplication(id);
    const p = pending.get(tenantId, id, caseParam.parse(req.params.cid));
    res.json({ pending: p ? { caseId: p.caseId, steps: p.steps, loginLabel: p.loginLabel } : null });
  });
  app.delete('/api/apps/:id/cases/:cid/recording/pending', need(CAN_APPROVE), async (req, res) => {
    const { tenantId, registry } = stores(res);
    const id = appId(req);
    await registry.getApplication(id);
    pending.drop(tenantId, id, caseParam.parse(req.params.cid));
    res.json({ ok: true });
  });
  app.post('/api/apps/:id/cases/:cid/recording', need(CAN_APPROVE), async (req, res) => {
    const { tenantId, registry, recordingStore } = stores(res);
    const id = appId(req);
    await registry.getApplication(id);
    const cid = caseParam.parse(req.params.cid);
    const body = z.object({ mustProve: z.string().trim().min(5).max(600) }).parse(req.body ?? {});
    const p = pending.get(tenantId, id, cid);
    if (!p) throw new ConflictError('There is no new recording waiting for this case. Record it again.');
    await recordingStore.save(id, { scenarioId: p.caseId, steps: p.steps, mustProve: body.mustProve, loginLabel: p.loginLabel });
    pending.drop(tenantId, id, cid);
    res.json({ saved: true });
  });


  // ---- Test Recorder: a browser on this server, shown and driven from the page ----
  const live = deps.liveRecorder;
  const needLive = () => {
    if (!live) throw new ConflictError('The Test Recorder is not available on this copy.');
    return live;
  };
  const recWrap = async (fn: () => Promise<unknown>) => {
    try { return await fn(); } catch (e) { if (e instanceof RecorderError) throw new ConflictError(e.message); throw e; }
  };
  const recView = (s: LiveSession | null) => s && {
    id: s.id, state: s.state, error: s.error, appId: s.input.appId, appName: s.input.appName, startUrl: s.input.url,
    browser: s.input.browser, mode: s.input.mode, options: s.input.options, loginLabel: s.input.login?.label ?? null,
    viewport: s.viewport, url: s.url, title: s.title, elapsedMs: s.elapsedMs, frameSeq: s.frameSeq,
    steps: s.steps.map(({ target, ...x }) => x), shots: s.shots.map((x) => ({ n: x.n, at: x.at, url: x.url })),
    insights: s.insights, code: codeFor(s.steps),
  };
  const mySession = (res: Response) => {
    const s = needLive().get(me(res).tenantId, me(res).userId);
    if (!s) throw new NotFoundError('There is no recording. Start one.');
    return s;
  };
  app.get('/api/recorder', need(CAN_AUTHOR), async (_req, res) => {
    const e = deps.engine;
    res.json({
      available: Boolean(live), browsers: live ? availableBrowsers() : [], aiConfigured: Boolean(e?.aiConfigured), model: e?.model ?? null,
      session: live ? recView(live.get(me(res).tenantId, me(res).userId)) : null,
    });
  });
  app.post('/api/recorder/start', need(CAN_AUTHOR), async (req, res) => {
    const l = needLive();
    const { tenantId, registry } = stores(res);
    const b = z.object({
      appId: uuid, url: z.string().trim().min(1).max(2000), browser: z.enum(['chrome', 'firefox', 'webkit']).default('chrome'),
      mode: z.enum(['web', 'mobile']).default('web'), loginLabel: z.string().min(1).max(40).optional(),
      options: z.object({ captureData: z.boolean().default(true), screenshots: z.boolean().default(true), waitForLoad: z.boolean().default(true) }).default({ captureData: true, screenshots: true, waitForLoad: true }),
    }).parse(req.body ?? {});
    const a = await registry.getApplication(b.appId);
    if (a.status === 'inactive' || a.status === 'archived') throw new ConflictError(`${a.name} is ${a.status}. Make it active to record.`);
    if (!availableBrowsers().includes(b.browser)) throw new ConflictError('That browser is not installed on this server.');
    let login: { label: string; logins: Awaited<ReturnType<TenantRegistry['loadLoginsForRun']>>; recipe: typeof a.loginRecipe } | undefined;
    if (b.loginLabel) {
      const logins = await registry.loadLoginsForRun(a.id);
      if (!logins[b.loginLabel]) throw new ConflictError('That test login is not saved for this application.');
      login = { label: b.loginLabel, logins, recipe: a.loginRecipe };
    }
    let url: string;
    try { url = new URL(b.url, a.baseUrl).href; } catch { throw new ConflictError('That address is not valid.'); }
    const s = await recWrap(() => l.start({ tenantId, userId: me(res).userId, appId: a.id, appName: a.name, baseUrl: a.baseUrl, url, browser: b.browser, mode: b.mode, options: b.options, login })) as LiveSession;
    res.status(201).json({ session: recView(s) });
  });
  app.get('/api/recorder/state', need(CAN_AUTHOR), async (_req, res) => {
    res.json({ session: recView(mySession(res)) });
  });
  app.get('/api/recorder/frame', need(CAN_AUTHOR), async (req, res) => {
    const s = mySession(res);
    const after = Number(req.query.after ?? -1);
    if (!s.frame || s.frameSeq === after) { res.status(204).end(); return; }
    res.setHeader('X-Frame-Seq', String(s.frameSeq));
    res.type('jpeg').send(s.frame);
  });
  const action = z.discriminatedUnion('t', [
    z.object({ t: z.enum(['click', 'dbl']), x: z.number(), y: z.number() }),
    z.object({ t: z.literal('wheel'), dy: z.number() }),
    z.object({ t: z.literal('type'), text: z.string().min(1).max(500) }),
    z.object({ t: z.literal('key'), key: z.string().min(1).max(20), mods: z.array(z.string().max(10)).max(3).optional() }),
    z.object({ t: z.literal('goto'), url: z.string().min(1).max(2000) }),
    z.object({ t: z.literal('back') }), z.object({ t: z.literal('reload') }),
  ]);
  app.post('/api/recorder/input', need(CAN_AUTHOR), async (req, res) => {
    const s = mySession(res);
    const a = action.parse(req.body ?? {});
    await recWrap(() => s.act(a as never));
    res.json({ ok: true, steps: s.steps.length });
  });
  app.post('/api/recorder/:verb', need(CAN_AUTHOR), async (req, res, next) => {
    const verb = String(req.params.verb);
    if (!['pause', 'resume', 'restart', 'stop', 'discard', 'screenshot', 'steps', 'insights', 'save'].includes(verb)) { next(); return; }
    const { tenantId } = stores(res);
    if (verb === 'discard') { await needLive().discard(tenantId, me(res).userId); res.json({ ok: true }); return; }
    const s = mySession(res);
    if (verb === 'pause') s.pause();
    else if (verb === 'resume') s.resume();
    else if (verb === 'restart') await recWrap(() => s.restart());
    else if (verb === 'stop') { await s.ready; await s.stop(); }
    else if (verb === 'screenshot') await recWrap(() => s.capture());
    else if (verb === 'steps') {
      const op = z.discriminatedUnion('op', [
        z.object({ op: z.literal('delete'), id: z.number().int() }),
        z.object({ op: z.literal('move'), id: z.number().int(), dir: z.union([z.literal(-1), z.literal(1)]) }),
        z.object({ op: z.literal('label'), id: z.number().int(), label: z.string().trim().min(1).max(160) }),
        z.object({ op: z.literal('value'), id: z.number().int(), value: z.string().max(500) }),
        z.object({ op: z.literal('assert'), by: z.enum(['text', 'url']), value: z.string().trim().min(1).max(200), after: z.number().int().optional() }),
      ]).parse(req.body ?? {});
      if (s.state === 'starting') throw new ConflictError('The recording is still starting.');
      await recWrap(async () => s.edit(op as never));
    } else if (verb === 'insights') {
      if (!s.steps.length) throw new ConflictError('Nothing is recorded yet.');
      const ai = await getSection(db, me(res).tenantId, 'ai');
      const e = deps.engine && ai.assistant ? await engineFor(res, 'assistant', req) : null;
      if (e?.aiConfigured) {
        try { s.insights = await aiInsights(e.makeLlm(), s.steps, s.input.appName, s.title); }
        catch (err) { s.insights = { ...basicInsights(s.steps, s.input.appName), model: null }; res.json({ session: recView(s), warning: `The AI could not be reached (${err instanceof Error ? err.message.split('\n')[0] : err}). A basic summary is shown instead.` }); return; }
      } else s.insights = basicInsights(s.steps, s.input.appName);
    } else if (verb === 'save') {
      const { registry, scenarioStore, recordingStore } = stores(res);
      if (s.state === 'starting') throw new ConflictError('The recording is still starting.');
      if (!s.steps.some((x) => x.kind !== 'goto' && x.kind !== 'wait')) throw new ConflictError('Record at least one action before saving.');
      const b = z.object({
        id: z.string().trim().toUpperCase().max(30).optional(), title: z.string().trim().min(3).max(120), module: z.string().trim().max(80).default('General'),
        testType: z.enum(TEST_TYPES).default('functional'), priority: z.enum(PRIORITIES).default('medium'),
        description: z.string().trim().max(600).default(''), expected: z.string().trim().min(3).max(3000),
      }).parse(req.body ?? {});
      const a = await registry.getApplication(s.input.appId);
      const taken = new Set((await scenarioStore.list(a.id)).map((x) => x.id.toUpperCase()));
      let cid = b.id;
      if (cid) {
        if (!CASE_ID.test(cid)) throw new ConflictError('The ID must look like FIN-AUTH-001: capital letters, a dash, then 1 to 3 digits.');
        if (taken.has(cid)) throw new ConflictError(`${cid} already exists. Choose another ID.`);
      } else {
        const prefix = `${idCode(a.name, 3)}-${idCode(b.module || 'General', 4)}`;
        let n = 1;
        do { cid = `${prefix}-${String(n).padStart(3, '0')}`; n++; } while (taken.has(cid) && n < 1000);
      }
      const rows = stepRowsFor(s.steps, s.input.options.captureData);
      await scenarioStore.create(a.id, cid!, {
        title: b.title, section: b.module || 'General', steps: '', stepRows: b.description ? [{ action: `Preconditions: ${b.description}`, data: '', expected: '' }, ...rows] : rows,
        expected: b.expected, priority: b.priority, testType: b.testType, tags: ['recorded'],
      }, me(res).email, `recorded in ${s.input.browser === 'chrome' ? 'Chrome' : s.input.browser} (${s.input.mode})`, 'recorder');
      // The recorded code goes with the case: the AI uses it when it writes the test.
      await recordingStore.save(a.id, { scenarioId: cid!, steps: codeFor(s.steps), mustProve: b.expected, loginLabel: s.input.login?.label ?? '' });
      for (const shot of s.shots.slice(0, 20)) {
        await db.query(`INSERT INTO case_attachments (tenant_id, application_id, external_id, name, mime, size, data, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [tenantId, a.id, cid, `recording-screenshot-${shot.n}.jpg`, 'image/jpeg', shot.jpeg.length, shot.jpeg, me(res).email]);
      }
      res.json({ saved: true, caseId: cid, appId: a.id, session: recView(s) });
      return;
    }
    res.json({ session: recView(s) });
  });
  app.get('/api/recorder/shots/:n', need(CAN_AUTHOR), async (req, res) => {
    const s = mySession(res);
    const shot = s.shots.find((x) => x.n === Number(req.params.n));
    if (!shot) throw new NotFoundError('No such screenshot.');
    res.type('jpeg').send(shot.jpeg);
  });

  // ---- visual checks: reference screenshots ----
  const visualStore = (res: Response, applicationId: string) => new DbVisualStore(db, me(res).tenantId, applicationId);
  const visualName = z.string().regex(VISUAL_NAME);
  app.get('/api/apps/:id/cases/:cid/visuals/:name/:which', need(), async (req, res) => {
    const id = appId(req);
    await stores(res).registry.getApplication(id);
    const which = z.enum(['baseline.png', 'candidate.png', 'diff.png']).parse(req.params.which).replace('.png', '') as 'baseline' | 'candidate' | 'diff';
    const img = await visualStore(res, id).image(caseParam.parse(req.params.cid), visualName.parse(req.params.name), which);
    if (!img) throw new NotFoundError('No such picture.');
    res.setHeader('Cache-Control', 'no-store');
    res.type('png').send(img);
  });
  app.post('/api/apps/:id/cases/:cid/visuals/:name/approve', need(CAN_APPROVE), async (req, res) => {
    const id = appId(req);
    await stores(res).registry.getApplication(id);
    if (!(await visualStore(res, id).approve(caseParam.parse(req.params.cid), visualName.parse(req.params.name)))) throw new ConflictError('There is no new capture waiting for this check.');
    res.json({ approved: true });
  });
  app.delete('/api/apps/:id/cases/:cid/visuals/:name/candidate', need(CAN_APPROVE), async (req, res) => {
    const id = appId(req);
    await stores(res).registry.getApplication(id);
    if (!(await visualStore(res, id).dismiss(caseParam.parse(req.params.cid), visualName.parse(req.params.name)))) throw new ConflictError('There is no new capture waiting for this check.');
    res.json({ dismissed: true });
  });

  // ---- repair suggestions ----
  app.post('/api/apps/:id/cases/:cid/repair', need(CAN_APPROVE), async (req, res) => {
    const e = await engineFor(res, 'writing', req);
    const { tenantId, registry, compiledStore } = stores(res);
    const id = appId(req);
    const a = await registry.getApplication(id);
    const cid = caseParam.parse(req.params.cid);
    const t = (await compiledStore.currentFor(id)).get(cid);
    if (!t) throw new NotFoundError('This case has no test to repair.');
    if (t.kind !== 'browser') throw new ConflictError('Repair suggestions work on browser tests only.');
    if (!e.aiConfigured) throw new ConflictError('The AI key is not set. Put ANTHROPIC_API_KEY in the .env file and restart the dashboard.');
    if (!e.canUseBrowser) throw new ConflictError('This copy has no screen to open a browser on, and a fix is tried in a browser before it is offered.');
    if (manager.hasRunFor(tenantId, id)) throw new ConflictError(`${a.name} already has a run or job going or waiting.`);
    queueJob(res, () => manager.enqueueJob({
      tenantId, applicationId: id, applicationName: a.name, kind: 'repair', total: 1, caseId: cid,
      work: (ctx) => runRepairJob({ db, vault, tenantId, applicationId: id }, e, ctx, { caseId: cid }),
    }));
  });
  app.post('/api/apps/:id/repairs/:rid/apply', need(CAN_APPROVE), async (req, res) => {
    const { registry, compiledStore, repairStore } = stores(res);
    const id = appId(req);
    await registry.getApplication(id);
    const p = await repairStore.get(id, z.string().uuid().parse(req.params.rid));
    if (!p) throw new NotFoundError('Suggestion not found.');
    if (p.status !== 'pending') throw new ConflictError('This suggestion was already decided.');
    const cur = (await compiledStore.currentFor(id)).get(p.scenarioId);
    if (!cur || cur.sourceHash !== p.sourceHash || cur.code !== p.oldCode) throw new ConflictError('The test changed after this suggestion was made. Ask for a new suggestion.');
    // Same safety check that every stored test passes before it runs.
    const check = validateTestCode(p.newCode, { allowNeedsReview: true });
    if (!check.ok) throw new ConflictError(`The suggested code failed its safety check: ${check.errors.join(' ')}`);
    if (!(await repairStore.decide(p.id, 'applied', me(res).email))) throw new ConflictError('This suggestion was already decided.');
    await compiledStore.save(id, { scenarioId: p.scenarioId, sourceHash: p.sourceHash, code: p.newCode, model: p.model, attempts: p.attempts, kind: cur.kind, note: `Repaired after a page change and approved by ${me(res).email}.` });
    await compiledStore.setStatus(id, [p.scenarioId], 'approved', me(res).email);
    res.json({ applied: true });
  });
  app.delete('/api/apps/:id/repairs/:rid', need(CAN_APPROVE), async (req, res) => {
    const { registry, repairStore } = stores(res);
    const id = appId(req);
    await registry.getApplication(id);
    const p = await repairStore.get(id, z.string().uuid().parse(req.params.rid));
    if (!p) throw new NotFoundError('Suggestion not found.');
    await repairStore.decide(p.id, 'dismissed', me(res).email);
    res.json({ ok: true });
  });

  // ---- schedules and alerts ----
  const publicSchedule = (s: ScheduleRow) => ({
    id: s.id, name: s.name, when: describeSchedule(s), kind: s.kind, timeOfDay: s.timeOfDay, weekdays: s.weekdays, everyHours: s.everyHours,
    timezone: s.timezone, parallel: s.parallel, enabled: s.enabled, nextRunAt: s.nextRunAt?.toISOString() ?? null,
    lastRunAt: s.lastRunAt?.toISOString() ?? null, lastStatus: s.lastStatus, lastNote: s.lastNote, createdBy: s.createdBy,
  });

  app.get('/api/apps/:id/schedules', need(), async (req, res) => {
    const { tenantId, registry } = stores(res);
    const id = appId(req);
    await registry.getApplication(id);
    res.json({ schedules: (await new ScheduleStore(db, tenantId).list(id)).map(publicSchedule) });
  });

  app.post('/api/apps/:id/schedules', need(CAN_APPROVE), async (req, res) => {
    const { tenantId, registry } = stores(res);
    const id = appId(req);
    await registry.getApplication(id);
    const body = scheduleInput.parse(req.body ?? {});
    const store = new ScheduleStore(db, tenantId);
    if ((await store.list(id)).length >= MAX_SCHEDULES_PER_APP) {
      res.status(409).json({ error: `An application can have at most ${MAX_SCHEDULES_PER_APP} schedules.` });
      return;
    }
    const s = await store.create(
      id,
      { name: body.name, parallel: Math.min(body.parallel, maxParallel), spec: { kind: body.kind, timeOfDay: body.timeOfDay, weekdays: body.weekdays, everyHours: body.everyHours, timezone: body.timezone } },
      me(res).email,
    );
    res.status(201).json({ schedule: publicSchedule(s) });
  });

  app.patch('/api/schedules/:id', need(CAN_APPROVE), async (req, res) => {
    const { tenantId } = stores(res);
    const body = z.object({ enabled: z.boolean() }).parse(req.body ?? {});
    const store = new ScheduleStore(db, tenantId);
    await store.setEnabled(uuid.parse(req.params.id), body.enabled);
    res.json({ schedule: publicSchedule(await store.get(uuid.parse(req.params.id))) });
  });

  app.delete('/api/schedules/:id', need(CAN_APPROVE), async (req, res) => {
    const { tenantId } = stores(res);
    res.json({ removed: await new ScheduleStore(db, tenantId).delete(uuid.parse(req.params.id)) });
  });

  const publicAlerts = async (tenantId: string) => {
    const a = await new AlertStore(db, tenantId, vault).get();
    return {
      emails: a.emails, webhookSet: Boolean(a.webhookUrl), webhookHint: hint(a.webhookUrl), slackSet: Boolean(a.slackUrl), slackHint: hint(a.slackUrl), teamsSet: Boolean(a.teamsUrl), teamsHint: hint(a.teamsUrl),
      events: a.events, onFailure: a.onFailure, onRecovery: a.onRecovery, scheduledOnly: a.scheduledOnly,
      lastSentAt: a.lastSentAt?.toISOString() ?? null, lastError: a.lastError, emailIsReal: deps.mailKind !== 'console',
    };
  };
  if (deps.integrations) registerIntegrationRoutes(app, { db, need, me, svc: deps.integrations, publicAlerts, emailIsReal: deps.mailKind !== 'console', publicUrl: deps.publicUrl ?? '' });

  // ---- CI: start a run and read its result with an access token (REST API) ----
  const ciLimiter = new RateLimiter(120 * k, 3600_000);
  const ciAuth = async (req: Request, res: Response): Promise<any | null> => {
    const m = /^Bearer\s+(dqa_[A-Za-z0-9_-]{20,})$/.exec(req.header('authorization') ?? '');
    if (!m) { res.status(401).json({ error: 'Send an access token: Authorization: Bearer dqa_…' }); return null; }
    if (!ciLimiter.take(hashToken(m[1]!).slice(0, 16))) { res.status(429).json({ error: 'Too many requests for this token. Try again later.' }); return null; }
    const t = (await db.query(`UPDATE ci_tokens SET last_used_at = now() WHERE token_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()) RETURNING *`, [hashToken(m[1]!)])).rows[0] as any;
    if (!t) { res.status(401).json({ error: 'This access token is not valid, has expired or was revoked.' }); return null; }
    // The token acts as a tester limited to its applications; it can start runs and read results, nothing else.
    const policy = await loadPolicy(db, t.tenant_id);
    const p2 = JSON.parse(JSON.stringify(policy)) as Policy;
    if (t.allow_production && !p2.envRun.production.includes('tester')) p2.envRun.production.push('tester');
    if (!t.allow_production) p2.envRun.production = p2.envRun.production.filter((r) => r === 'owner');
    res.locals.user = { userId: '00000000-0000-0000-0000-000000000000', tenantId: t.tenant_id, role: 'tester', email: `api-token:${t.name}`, workspace: '', fullName: t.name } as SessionUser;
    res.locals.policy = p2;
    res.locals.allowed = t.app_ids ?? null;
    return t;
  };
  app.post('/api/ci/runs', async (req, res) => {
    const tok = await ciAuth(req, res);
    if (!tok) return;
    const b = z.object({ application: z.string().trim().min(2).max(80), suite: z.string().max(80).default('all'), environment: z.string().trim().max(40).optional(), name: z.string().trim().max(120).optional() }).strict().parse(req.body ?? {});
    const { registry } = stores(res);
    const apps = await registry.listApplications();
    const a = apps.find((x) => x.id === b.application || x.code.toUpperCase() === b.application.toUpperCase());
    if (!a) { res.status(404).json({ error: 'No application with that code or ID for this token.' }); return; }
    let environmentId: string | undefined;
    if (b.environment) {
      const e = (await new EnvironmentStore(db, tok.tenant_id).forApp(a.id)).find((x) => x.name.toLowerCase() === b.environment!.toLowerCase() || x.kind === b.environment!.toLowerCase());
      if (!e) { res.status(404).json({ error: `${a.name} has no environment called ${b.environment}.` }); return; }
      if (e.kind === 'production' && !tok.allow_production) { res.status(403).json({ error: 'This token may not run tests in production.' }); return; }
      environmentId = e.id;
    } else if (a.environment === 'production' && !tok.allow_production) { res.status(403).json({ error: `${a.name} is a production application and this token may not run tests in production. Name a non-production environment.` }); return; }
    const ciRef = 'ci_' + randomBytes(12).toString('base64url');
    const r = await launch(res, a, { suite: b.suite, name: b.name || `${a.name} – CI (${tok.name})`, environmentId, confirmProduction: a.name, parallel: 1, ciRef });
    await audit(db, tok.tenant_id, `api-token:${tok.name}`, 'api_token.run_started', a.name, { suite: b.suite, environment: b.environment ?? 'primary' }, req.ip ?? '');
    res.status(202).json({ ...r, ref: ciRef, statusUrl: `/api/ci/runs/${ciRef}` });
  });
  // The run started from CI: queued, running or finished, with counts and a report link.
  app.get('/api/ci/runs/:qid', async (req, res) => {
    const tok = await ciAuth(req, res);
    if (!tok) return;
    const qid = z.string().max(80).parse(req.params.qid);
    const run = (await db.query(`SELECT r.id, r.application_id, r.status, r.name FROM runs r WHERE r.tenant_id = $1 AND r.plan->>'ciRef' = $2 LIMIT 1`, [tok.tenant_id, qid])).rows[0] as any;
    if (!run || run.status === 'running') {
      const live = [...manager.queuedFor(tok.tenant_id), ...(manager.current && manager.current.tenantId === tok.tenant_id ? [manager.current] : [])].find((x) => (x.meta as any)?.plan?.ciRef === qid);
      if (live && (!tok.app_ids || tok.app_ids.includes(live.applicationId))) { res.json({ state: live.state, application: live.applicationName, done: live.done.length, total: live.total }); return; }
    }
    if (!run || (tok.app_ids && !tok.app_ids.includes(run.application_id))) { res.status(404).json({ error: 'Run not found.' }); return; }
    const c = (await db.query(`SELECT status, count(*)::int AS n FROM run_results WHERE run_id = $1 GROUP BY status`, [run.id])).rows as any[];
    const counts = Object.fromEntries(c.map((x) => [x.status, x.n]));
    res.json({ state: run.status, runId: run.id, name: run.name, counts, passed: (counts.fail ?? 0) === 0 && (counts.blocked ?? 0) === 0, report: deps.publicUrl ? `${deps.publicUrl.replace(/\/$/, '')}/report/${run.id}` : null });
  });

  if (deps.billing) registerBillingRoutes(app, { db, need, me, svc: deps.billing });
  if (deps.notifier) registerNotificationRoutes(app, { db, need, me, scope, svc: deps.notifier });
  registerScheduleRoutes(app, { db, need, me, scope, policyOf, registry: (res) => stores(res).registry, scheduler: deps.scheduler, ciAuth, publicUrl: deps.publicUrl ?? '', maxParallel });
  registerSetupRoutes(app, { db, need, me, scope, registry: (res) => stores(res).registry, blockPrivateTargets: deps.blockPrivateTargets, fetchImpl: deps.fetchImpl });
  registerSettingsRoutes(app, { db, need, me, scope, engine: deps.engine, blockPrivateTargets: deps.blockPrivateTargets, publicAlerts, emailIsReal: deps.mailKind !== 'console' });
  app.get('/api/alerts', need(), async (_req, res) => {
    res.json({ alerts: await publicAlerts(me(res).tenantId) });
  });
  // Addresses: leave one out to keep what is saved, send "" or null to remove it. They are never sent back.
  app.put('/api/alerts', need(EDITORS.notifications), async (req, res) => {
    const { tenantId } = stores(res);
    const url = z.string().trim().max(500).nullable().optional();
    const body = z
      .object({
        emails: z.array(z.string().trim().toLowerCase().email().max(200)).max(20),
        webhookUrl: url, slackUrl: url, teamsUrl: url,
        events: z.record(z.string(), z.record(z.string(), z.boolean())).optional(),
        onFailure: z.boolean(),
        onRecovery: z.boolean(),
        scheduledOnly: z.boolean(),
      })
      .parse(req.body ?? {});
    const checker = deps.alerter ?? new Alerter({ db, mailer: { kind: 'memory', send: async () => undefined }, publicUrl: '', blockPrivateTargets: deps.blockPrivateTargets });
    const problem = (body.webhookUrl && checker.checkWebhook(body.webhookUrl)) || (body.slackUrl && checker.checkChannel('slack', body.slackUrl)) || (body.teamsUrl && checker.checkChannel('teams', body.teamsUrl));
    if (problem) {
      res.status(400).json({ error: problem });
      return;
    }
    const store = new AlertStore(db, tenantId, vault);
    const before = await store.get();
    const events = body.events ? normaliseEvents(body.events) : undefined;
    await store.put({ ...body, emails: [...new Set(body.emails)], events });
    const changed = [
      ...(JSON.stringify(before.emails) !== JSON.stringify([...new Set(body.emails)]) ? ['emails'] : []),
      ...(['webhookUrl', 'slackUrl', 'teamsUrl'] as const).filter((k) => body[k] !== undefined && (body[k] || null) !== before[k]),
      ...(events && JSON.stringify(events) !== JSON.stringify(before.events) ? ['events'] : []),
      ...(['onFailure', 'onRecovery', 'scheduledOnly'] as const).filter((k) => body[k] !== before[k]),
    ];
    // Addresses are secrets: the audit log says they changed, never what they are.
    if (changed.length) await audit(db, tenantId, me(res).email, 'setting.changed', 'Notifications & Alerts', { changed }, req.ip ?? '');
    res.json({ alerts: await publicAlerts(tenantId) });
  });
  app.post('/api/alerts/test', need(EDITORS.notifications), async (_req, res) => {
    if (!deps.alerter) {
      res.status(501).json({ error: 'Alerts are not set up on this copy.' });
      return;
    }
    const r = await deps.alerter.sendTest(me(res).tenantId, me(res).email);
    res.json(r);
  });

  app.get('/api/apps/:id/runs', need(), async (req, res) => {
    const { tenantId, registry } = stores(res);
    const id = appId(req);
    await registry.getApplication(id);
    const runs = (
      await db.query(
        `SELECT r.id, r.status, r.trigger, r.started_at, r.finished_at, r.created_at,
                COALESCE(json_object_agg(c.status, c.n) FILTER (WHERE c.status IS NOT NULL), '{}'::json) AS counts
           FROM runs r
           LEFT JOIN (SELECT run_id, status, count(*)::int AS n FROM run_results GROUP BY run_id, status) c ON c.run_id = r.id
          WHERE r.tenant_id = $1 AND r.application_id = $2
          GROUP BY r.id ORDER BY r.created_at DESC LIMIT 30`,
        [tenantId, id],
      )
    ).rows as any[];
    res.json({
      runs: runs.map((r) => ({
        id: r.id, status: r.status, trigger: r.trigger, counts: r.counts,
        at: new Date(r.finished_at ?? r.created_at).toISOString(),
        seconds: r.started_at && r.finished_at ? Math.round((new Date(r.finished_at).getTime() - new Date(r.started_at).getTime()) / 1000) : null,
      })),
    });
  });

  // ---- overview: results over time, and the latest runs across every application ----
  const recentRuns = async (tenantId: string, limit: number, allowed: string[] | null = null) => {
    const rows = (
      await db.query(
        `SELECT * FROM (
           SELECT r.id, r.application_id, a.name AS app_name, r.status, r.trigger, r.started_at, r.finished_at, r.created_at,
                  ROW_NUMBER() OVER (ORDER BY r.created_at ASC, r.id) AS seq,
                  COALESCE(json_object_agg(c.status, c.n) FILTER (WHERE c.status IS NOT NULL), '{}'::json) AS counts
             FROM runs r
             JOIN applications a ON a.id = r.application_id
             LEFT JOIN (SELECT run_id, status, count(*)::int AS n FROM run_results GROUP BY run_id, status) c ON c.run_id = r.id
            WHERE r.tenant_id = $1 AND ($3::uuid[] IS NULL OR r.application_id = ANY($3::uuid[]))
            GROUP BY r.id, a.name
         ) x ORDER BY created_at DESC LIMIT $2`,
        [tenantId, limit, allowed],
      )
    ).rows as any[];
    return rows.map((r) => ({
      id: r.id, number: Number(r.seq), applicationId: r.application_id, applicationName: r.app_name,
      status: r.status, trigger: r.trigger, counts: r.counts,
      at: new Date(r.started_at ?? r.created_at).toISOString(),
      seconds: r.started_at && r.finished_at ? Math.round((new Date(r.finished_at).getTime() - new Date(r.started_at).getTime()) / 1000) : null,
    }));
  };

  app.get('/api/runs', need(), async (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    res.json({ runs: await recentRuns(me(res).tenantId, limit, scope(res)) });
  });

  app.get('/api/overview', need(), async (req, res) => {
    const { tenantId } = stores(res);
    const days = Math.min(365, Math.max(1, Math.floor(Number(req.query.days) || 7)));
    // Days are cut at the viewer's midnight, not the server's.
    const offset = Math.min(840, Math.max(-840, Math.round(Number(req.query.offset) || 0)));
    const rows = (
      await db.query(
        `SELECT to_char(date_trunc('day', (rr.created_at AT TIME ZONE 'UTC') + make_interval(mins => $3)), 'YYYY-MM-DD') AS day,
                rr.status, count(*)::int AS n
           FROM run_results rr JOIN runs ru ON ru.id = rr.run_id
          WHERE rr.tenant_id = $1 AND rr.status IN ('pass','fail','blocked') AND ($4::uuid[] IS NULL OR ru.application_id = ANY($4::uuid[]))
            AND (rr.created_at AT TIME ZONE 'UTC') + make_interval(mins => $3)
                >= date_trunc('day', (now() AT TIME ZONE 'UTC') + make_interval(mins => $3)) - make_interval(days => $2 - 1)
          GROUP BY 1, 2`,
        [tenantId, days, offset, scope(res)],
      )
    ).rows as { day: string; status: string; n: number }[];
    const byDay = new Map<string, { pass: number; fail: number }>();
    for (const r of rows) {
      const d = byDay.get(r.day) ?? { pass: 0, fail: 0 };
      if (r.status === 'pass') d.pass += r.n; else d.fail += r.n;
      byDay.set(r.day, d);
    }
    // One entry for every day in the range, including quiet ones.
    const today = new Date(Date.now() + offset * 60_000);
    const trend = [];
    for (let i = days - 1; i >= 0; i--) {
      const day = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - i)).toISOString().slice(0, 10);
      trend.push({ day, ...(byDay.get(day) ?? { pass: 0, fail: 0 }) });
    }
    // What happened in the range: runs and every kind of result, and what was added.
    const since = `(now() - make_interval(days => $2))`;
    const sum = (
      await db.query(
        `SELECT
           (SELECT count(*)::int FROM runs WHERE tenant_id = $1 AND created_at >= ${since} AND ($3::uuid[] IS NULL OR application_id = ANY($3::uuid[]))) AS runs,
           (SELECT count(*)::int FROM applications WHERE tenant_id = $1 AND created_at >= ${since} AND ($3::uuid[] IS NULL OR id = ANY($3::uuid[]))) AS new_apps,
           (SELECT count(*)::int FROM scenarios WHERE tenant_id = $1 AND created_at >= ${since} AND ($3::uuid[] IS NULL OR application_id = ANY($3::uuid[]))) AS new_cases`,
        [tenantId, days, scope(res)],
      )
    ).rows[0] as any;
    const res2 = (
      await db.query(
        `SELECT rr.status, count(*)::int AS n FROM run_results rr JOIN runs ru ON ru.id = rr.run_id WHERE rr.tenant_id = $1 AND rr.created_at >= (now() - make_interval(days => $2)) AND ($3::uuid[] IS NULL OR ru.application_id = ANY($3::uuid[])) GROUP BY rr.status`,
        [tenantId, days, scope(res)],
      )
    ).rows as { status: string; n: number }[];
    const results: Record<string, number> = { pass: 0, fail: 0, blocked: 0, needs_review: 0, not_run: 0 };
    for (const r of res2) results[r.status] = r.n;
    res.json({
      days, trend, recent: await recentRuns(tenantId, 6, scope(res)),
      summary: { runs: sum.runs, newApps: sum.new_apps, newCases: sum.new_cases, results },
    });
  });


  // ---- Run Results & Execution Details ----
  const runHead = async (tenantId: string, runId: string) => {
    const r = (await db.query(
      `SELECT r.*, a.name AS app_name, a.base_url, COALESCE(NULLIF(r.environment, ''), a.environment) AS env,
              (SELECT count(*) FROM runs r2 WHERE r2.tenant_id = r.tenant_id AND (r2.created_at, r2.id) <= (r.created_at, r.id))::int AS seq,
              (SELECT count(*) FROM runs r3 WHERE r3.tenant_id = r.tenant_id AND r3.rerun_of = r.id)::int AS reruns,
              src.seq AS rerun_seq
         FROM runs r JOIN applications a ON a.id = r.application_id
         LEFT JOIN LATERAL (SELECT count(*)::int AS seq FROM runs r4, runs o WHERE o.id = r.rerun_of AND r4.tenant_id = r.tenant_id AND (r4.created_at, r4.id) <= (o.created_at, o.id)) src ON r.rerun_of IS NOT NULL
        WHERE r.tenant_id = $1 AND r.id = $2`, [tenantId, runId])).rows[0] as any;
    if (!r) throw new NotFoundError('Run not found.');
    return r;
  };
  const code4 = (n: number) => 'RUN-' + String(n).padStart(4, '0');

  app.get('/api/test-runs/:id/detail', need(), async (req, res) => {
    const { tenantId, scenarioStore } = stores(res);
    const runId = uuid.parse(req.params.id);
    const r = await runHead(tenantId, runId);
    const results = (await db.query(
      `SELECT rr.id, rr.scenario_external_id AS case_id, rr.status, rr.severity, rr.message, rr.duration_ms, rr.steps, rr.created_at,
              (SELECT count(*) FROM evidence e WHERE e.result_id = rr.id AND e.kind = 'screenshot' AND e.data IS NOT NULL)::int AS shots,
              (SELECT count(*) FROM evidence e WHERE e.result_id = rr.id AND e.kind = 'video' AND e.data IS NOT NULL)::int AS videos,
              (SELECT count(*) FROM defects d WHERE d.result_id = rr.id)::int AS defects,
              EXISTS (SELECT 1 FROM result_analyses x WHERE x.result_id = rr.id) AS analysed
         FROM run_results rr WHERE rr.tenant_id = $1 AND rr.run_id = $2 ORDER BY rr.created_at, rr.scenario_external_id`, [tenantId, runId])).rows as any[];
    const cases = new Map((await scenarioStore.list(r.application_id)).map((c) => [c.id, c]));
    const counts = { pass: 0, fail: 0, blocked: 0, needs_review: 0, not_run: 0 } as Record<string, number>;
    for (const x of results) counts[x.status] = (counts[x.status] ?? 0) + 1;
    res.json({
      run: {
        id: r.id, code: code4(r.seq), name: r.name || `${r.app_name} – ${suiteLabel(r.suite || 'all')}`, appId: r.application_id, appName: r.app_name, baseUrl: r.base_url,
        status: r.status, suite: r.suite || 'all', suiteLabel: suiteLabel(r.rerun_of ? 'rerun' : r.suite || 'all'), environment: r.env, trigger: r.trigger, triggeredBy: r.triggered_by,
        startedAt: r.started_at, finishedAt: r.finished_at, createdAt: r.created_at,
        seconds: r.started_at ? Math.round(((r.finished_at ? new Date(r.finished_at).getTime() : Date.now()) - new Date(r.started_at).getTime()) / 1000) : null,
        rerunOf: r.rerun_of ? { id: r.rerun_of, code: code4(r.rerun_seq) } : null, reruns: r.reruns, plan: r.plan ?? {},
      },
      counts, total: results.length,
      evidence: {
        screenshots: results.reduce((n, x) => n + x.shots, 0), videos: results.reduce((n, x) => n + x.videos, 0),
        defects: Number((await db.query(`SELECT count(*)::int AS n FROM defects WHERE tenant_id = $1 AND run_id = $2`, [tenantId, runId])).rows[0]?.n ?? 0),
      },
      results: results.map((x) => {
        const steps = (x.steps ?? []) as { status: string }[];
        const c = cases.get(x.case_id);
        return {
          id: x.id, caseId: x.case_id, title: c?.title ?? x.case_id, module: c?.section ?? '', status: x.status, severity: x.severity, ms: x.duration_ms,
          message: String(x.message ?? '').slice(0, 300), failedStep: steps.findIndex((s) => s.status === 'fail') + 1 || null,
          shots: x.shots, videos: x.videos, defects: x.defects, analysed: x.analysed, deleted: !c,
        };
      }),
      ai: Boolean(deps.engine?.aiConfigured), model: deps.engine?.model ?? null,
    });
  });

  const resultRow = async (res: Response, rid: string) => {
    const { tenantId } = stores(res);
    const x = (await db.query(
      `SELECT rr.*, r.application_id, r.id AS run_id FROM run_results rr JOIN runs r ON r.id = rr.run_id WHERE rr.tenant_id = $1 AND rr.id = $2`, [tenantId, rid])).rows[0] as any;
    if (!x) throw new NotFoundError('Result not found.');
    return x;
  };
  const evidenceText = (ev: any[], kind: string) => ev.filter((e) => e.kind === kind).map((e) => e.detail).join('\n');
  const analysisInput = async (res: Response, x: any, ev: any[]) => {
    const { scenarioStore, compiledStore } = stores(res);
    const c = await scenarioStore.get(x.application_id, x.scenario_external_id).catch(() => null);
    const t = (await compiledStore.currentFor(x.application_id)).get(x.scenario_external_id);
    return {
      caseId: x.scenario_external_id, title: c?.title ?? x.scenario_external_id, status: x.status, message: x.message ?? '',
      steps: (x.steps ?? []) as StepRow[], expected: (c?.stepRows ?? []).map((s: any) => ({ action: s.action, expected: s.expected })),
      expectedResult: c?.expected ?? '', console: evidenceText(ev, 'console'), network: evidenceText(ev, 'network'),
      notes: ev.filter((e) => e.kind === 'note').map((e) => e.detail), code: t?.code ?? '',
    } satisfies AnalysisInput;
  };

  app.get('/api/run-results/:rid', need(), async (req, res) => {
    const { tenantId, scenarioStore } = stores(res);
    const x = await resultRow(res, uuid.parse(req.params.rid));
    const ev = (await db.query(`SELECT id, kind, detail, mime, size, step, (data IS NOT NULL) AS stored, path, created_at FROM evidence WHERE tenant_id = $1 AND result_id = $2 ORDER BY created_at`, [tenantId, x.id])).rows as any[];
    const c = await scenarioStore.get(x.application_id, x.scenario_external_id).catch(() => null);
    const input = await analysisInput(res, x, ev);
    const an = (await db.query(`SELECT id, model, body, input_tokens, output_tokens, created_by, created_at FROM result_analyses WHERE tenant_id = $1 AND result_id = $2 ORDER BY created_at DESC LIMIT 1`, [tenantId, x.id])).rows[0] as any;
    const defects = (await db.query(`SELECT id, number, title, severity, status, source, created_by, created_at FROM defects WHERE tenant_id = $1 AND result_id = $2 ORDER BY number`, [tenantId, x.id])).rows;
    const attachments = (await db.query(`SELECT id, name, mime, size, created_at FROM case_attachments WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3 ORDER BY created_at`, [tenantId, x.application_id, x.scenario_external_id])).rows;
    // Written steps, matched with what the test reported for each.
    const rows = c?.stepRows?.length ? c.stepRows : [];
    const ran = (x.steps ?? []) as StepRow[];
    const n = Math.max(rows.length, ran.length);
    const failedAt = ran.findIndex((s) => s.status === 'fail');
    const steps = Array.from({ length: n }, (_, i) => {
      const w = rows[i]; const s = ran[i];
      const status = s ? s.status : failedAt >= 0 || x.status !== 'pass' ? 'not_run' : 'pass';
      return {
        n: i + 1, description: w?.action || (s ? s.title.replace(/^\d+\.\s*/, '') : ''), data: w?.data ?? '', expected: w?.expected ?? '',
        actual: status === 'pass' ? (w?.expected ? 'As expected' : 'Done') : status === 'fail' ? (s?.error ?? x.message ?? 'Failed').split('\n')[0]!.slice(0, 300) : '(not executed)',
        status, ms: s?.ms ?? null, error: s?.error ?? null, reported: s?.title ?? null,
      };
    });
    const facts = confirmedFacts(input);
    res.json({
      id: x.id, runId: x.run_id, appId: x.application_id, caseId: x.scenario_external_id, title: c?.title ?? x.scenario_external_id, module: c?.section ?? '',
      priority: c?.priority ?? null, testType: c?.testType ?? null, tags: c?.tags ?? [], expectedResult: c?.expected ?? '',
      status: x.status, severity: x.severity, message: x.message, ms: x.duration_ms, at: x.created_at, steps, stepsReported: ran.length > 0,
      errorType: x.status === 'pass' ? null : errorType(x.message ?? ''), facts,
      evidence: ev.map((e) => ({ id: e.id, kind: e.kind, step: e.step, mime: e.mime, size: e.size, stored: e.stored, detail: e.kind === 'note' && String(e.detail).startsWith('aria:') ? '' : e.detail, aria: e.kind === 'note' && String(e.detail).startsWith('aria:'), onDisk: !e.stored && Boolean(e.path) })),
      attachments, defects,
      analysis: an ? { ...an.body, model: an.model, tokens: { input: an.input_tokens, output: an.output_tokens }, by: an.created_by, at: an.created_at } : null,
    });
  });

  // A screenshot, video or trace. Pictures and videos show in the page; a trace downloads.
  app.get('/api/run-results/:rid/evidence/:eid', need(), async (req, res) => {
    const { tenantId } = stores(res);
    const x = await resultRow(res, uuid.parse(req.params.rid));
    const e = (await db.query(`SELECT kind, data, mime FROM evidence WHERE tenant_id = $1 AND result_id = $2 AND id = $3`, [tenantId, x.id, uuid.parse(req.params.eid)])).rows[0] as any;
    if (!e || !e.data) throw new NotFoundError('This file is not stored.');
    const mime = e.kind === 'screenshot' ? 'image/png' : e.kind === 'video' ? 'video/webm' : 'application/zip';
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    if (e.kind === 'trace') res.setHeader('Content-Disposition', `attachment; filename="trace-${x.scenario_external_id}.zip"`);
    res.type(mime).send(Buffer.from(e.data));
  });

  app.post('/api/run-results/:rid/analysis', need(CAN_RUN), async (req, res) => {
    const e = await engineFor(res, 'failureAnalysis', req);
    if (!e.aiConfigured) throw new ConflictError('The AI key is not set. Put ANTHROPIC_API_KEY in the .env file and restart.');
    const { tenantId } = stores(res);
    const x = await resultRow(res, uuid.parse(req.params.rid));
    if (x.status === 'pass') throw new ConflictError('This case passed; there is nothing to analyse.');
    const ev = (await db.query(`SELECT kind, detail FROM evidence WHERE tenant_id = $1 AND result_id = $2`, [tenantId, x.id])).rows as any[];
    const input = await analysisInput(res, x, ev);
    let out;
    try { out = await analyseFailure(e.makeLlm(), input, confirmedFacts(input)); }
    catch (err) { throw new ConflictError(err instanceof Error ? err.message.split('\n')[0]! : String(err)); }
    await db.query(`INSERT INTO result_analyses (tenant_id, result_id, model, body, input_tokens, output_tokens, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [tenantId, x.id, e.model, JSON.stringify(out.analysis), out.inputTokens, out.outputTokens, me(res).email]);
    res.json({ ...out.analysis, model: e.model, tokens: { input: out.inputTokens, output: out.outputTokens }, by: me(res).email, at: new Date().toISOString(), cost: (() => { const p = priceFor(e.model); return p ? (out.inputTokens * p.input + out.outputTokens * p.output) / 1e6 : null; })() });
  });


  // ---- AI Failure Analysis: groups, similar failures, trends and controlled actions ----
  const runCodes = async (tenantId: string) => new Map(((await db.query(`SELECT id, ROW_NUMBER() OVER (ORDER BY created_at, id)::int AS seq FROM runs WHERE tenant_id = $1`, [tenantId])).rows as any[]).map((r) => [r.id as string, code4(r.seq)]));
  /** Failed and blocked results with their network and console text and latest AI answer. */
  const failedResults = async (tenantId: string, where: string, args: unknown[]) => (await db.query(
    `SELECT rr.id, rr.run_id, rr.scenario_external_id AS case_id, rr.status, rr.message, rr.duration_ms, rr.created_at, r.application_id,
            COALESCE((SELECT string_agg(e.detail, E'\n') FROM evidence e WHERE e.result_id = rr.id AND e.kind = 'network'), '') AS network,
            COALESCE((SELECT string_agg(e.detail, E'\n') FROM evidence e WHERE e.result_id = rr.id AND e.kind = 'console'), '') AS console,
            (SELECT x.body FROM result_analyses x WHERE x.result_id = rr.id ORDER BY x.created_at DESC LIMIT 1) AS ai
       FROM run_results rr JOIN runs r ON r.id = rr.run_id
      WHERE rr.tenant_id = $1 AND rr.status IN ('fail','blocked','needs_review') AND ${where}
      ORDER BY rr.created_at DESC LIMIT 3000`, [tenantId, ...args])).rows as any[];
  const PRIO_RISK: Record<string, number> = { critical: 3, high: 2, medium: 1, low: 0 };
  const RISKS = ['low', 'medium', 'high', 'critical'] as const;

  app.get('/api/failure-analysis', need(), async (req, res) => {
    const { tenantId, registry, scenarioStore, compiledStore } = stores(res);
    const q = z.object({ app: uuid.optional().or(z.literal('')), run: uuid.optional().or(z.literal('')) }).parse(req.query);
    const appF = q.app || null;
    if (appF) await registry.getApplication(appF);
    const runs = (await db.query(
      `SELECT * FROM (SELECT r.id, r.application_id, a.name AS app_name, a.environment AS app_env, r.environment, r.name, r.suite, r.status, r.created_at, r.started_at, r.finished_at,
              ROW_NUMBER() OVER (ORDER BY r.created_at, r.id)::int AS seq,
              (SELECT count(*) FROM run_results rr WHERE rr.run_id = r.id AND rr.status IN ('fail','blocked','needs_review'))::int AS fails,
              (SELECT count(*) FROM run_results rr WHERE rr.run_id = r.id)::int AS total
         FROM runs r JOIN applications a ON a.id = r.application_id WHERE r.tenant_id = $1) x
        WHERE ($2::uuid IS NULL OR application_id = $2::uuid) AND ($3::uuid[] IS NULL OR application_id = ANY($3::uuid[])) AND status IN ('completed','cancelled','failed') ORDER BY created_at DESC LIMIT 40`, [tenantId, appF, scope(res)])).rows as any[];
    const pick = (q.run && runs.find((r) => r.id === q.run)) || runs.find((r) => r.fails > 0) || runs[0];
    const runOpts = runs.map((r) => ({ id: r.id, code: code4(r.seq), name: r.name || r.app_name, appName: r.app_name, at: r.started_at ?? r.created_at, fails: r.fails, total: r.total }));
    if (!pick) { res.json({ runs: runOpts, run: null }); return; }
    if (q.run && pick.id !== q.run) throw new NotFoundError('Run not found.');
    const counts = Object.fromEntries(((await db.query(`SELECT status, count(*)::int AS n FROM run_results WHERE run_id = $1 GROUP BY status`, [pick.id])).rows as any[]).map((r) => [r.status, r.n]));
    const failed = await failedResults(tenantId, 'rr.run_id = $2', [pick.id]);
    const cases = new Map((await scenarioStore.list(pick.application_id)).map((c) => [c.id, c]));
    const history = await failedResults(tenantId, `r.application_id = $2 AND rr.run_id <> $3 AND rr.created_at >= now() - interval '90 days'`, [pick.application_id, pick.id]);
    const codes = await runCodes(tenantId);
    const hist = new Map<string, { n: number; runs: Set<string>; first: Date; last: Date; cases: Set<string> }>();
    for (const x of history) {
      const k = signature({ message: x.message ?? '', network: x.network }).key;
      const h0 = hist.get(k) ?? { n: 0, runs: new Set(), first: new Date(x.created_at), last: new Date(x.created_at), cases: new Set() };
      h0.n++; h0.runs.add(x.run_id); h0.cases.add(x.case_id);
      if (new Date(x.created_at) < h0.first) h0.first = new Date(x.created_at);
      if (new Date(x.created_at) > h0.last) h0.last = new Date(x.created_at);
      hist.set(k, h0);
    }
    const rows = failed.map((x) => {
      const f = { message: x.message ?? '', network: x.network, console: x.console };
      const sig = signature(f);
      const c = cases.get(x.case_id);
      const ai = x.ai as AiAnalysis | null;
      return {
        id: x.id, caseId: x.case_id, title: c?.title ?? x.case_id, module: c?.section ?? '', priority: c?.priority ?? 'medium', testType: c?.testType ?? 'functional', status: x.status,
        message: String(x.message ?? '').split('\n')[0]!.slice(0, 200), errorType: sig.errorType, area: areaOf(f, ai), group: sig.key,
        analysed: Boolean(ai), confidence: confidencePct(ai), probable: ai?.probableCause?.summary ?? null, risk: ai?.risk ?? null,
        recommendations: ai?.recommendations ?? [], recommendedFix: ai?.recommendedFix ?? [], regressionSuggestions: ai?.regressionSuggestions ?? [],
      };
    });
    const groupsM = new Map<string, typeof rows>();
    for (const r of rows) groupsM.set(r.group, [...(groupsM.get(r.group) ?? []), r]);
    const groups = [...groupsM].map(([key, list]) => {
      const sig = signature({ message: failed.find((x) => x.id === list[0]!.id)!.message ?? '', network: failed.find((x) => x.id === list[0]!.id)!.network });
      const h0 = hist.get(key);
      const analysed = list.filter((x) => x.analysed);
      return {
        id: key, label: sig.label, errorType: sig.errorType, endpoint: sig.endpoint, area: list[0]!.area, results: list.map((x) => x.id), cases: list.map((x) => x.caseId),
        modules: [...new Set(list.map((x) => x.module).filter(Boolean))], probable: analysed[0]?.probable ?? null,
        confidence: analysed.length ? Math.round(analysed.reduce((n, x) => n + (x.confidence ?? 0), 0) / analysed.length) : null,
        recurring: h0 ? { occurrences: h0.n, runs: h0.runs.size, cases: h0.cases.size, firstSeen: h0.first.toISOString(), lastSeen: h0.last.toISOString() } : null,
        risk: RISKS[Math.max(...list.map((x) => Math.max(PRIO_RISK[x.priority] ?? 1, x.risk ? RISKS.indexOf(x.risk as never) : 0)))] ?? 'medium',
      };
    }).sort((a, b) => b.results.length - a.results.length);
    const insights: Record<string, number> = {};
    for (const r of rows) insights[r.area] = (insights[r.area] ?? 0) + 1;
    // Modules that failed, with how much else in them could be affected.
    const compiled = await compiledStore.currentFor(pick.application_id);
    const approvedIn = (m: string) => [...cases.values()].filter((c) => c.section === m && compiled.get(c.id)?.status === 'approved').length;
    const modules = [...new Set(rows.map((r) => r.module).filter(Boolean))].map((m) => {
      const n = approvedIn(m);
      return { module: m, failed: rows.filter((r) => r.module === m).length, approvedTests: n, level: n >= 10 ? 'high' : n >= 3 ? 'medium' : 'low', groups: [...new Set(rows.filter((r) => r.module === m).map((r) => r.group))].length };
    });
    const analysed = rows.filter((r) => r.confidence != null);
    res.json({
      runs: runOpts,
      run: { id: pick.id, code: code4(pick.seq), name: pick.name || pick.app_name, appId: pick.application_id, appName: pick.app_name, environment: pick.environment || pick.app_env, at: pick.started_at ?? pick.created_at, status: pick.status },
      kpi: {
        total: Object.values(counts).reduce((a: number, b) => a + Number(b), 0), passed: counts.pass ?? 0, failed: counts.fail ?? 0, blocked: (counts.blocked ?? 0) + (counts.needs_review ?? 0), skipped: counts.not_run ?? 0,
        groups: groups.length, rootCauses: groups.filter((g) => g.probable).length, confidence: analysed.length ? Math.round(analysed.reduce((n, r) => n + r.confidence!, 0) / analysed.length) : null, analysed: rows.filter((r) => r.analysed).length,
      },
      failed: rows, groups, insights, modules, areaLabels: AREA_LABEL, ai: Boolean(deps.engine?.aiConfigured), model: deps.engine?.model ?? null,
    });
  });

  app.get('/api/run-results/:rid/insight', need(), async (req, res) => {
    const { tenantId, scenarioStore, compiledStore } = stores(res);
    const x = await resultRow(res, uuid.parse(req.params.rid));
    const [me0] = await failedResults(tenantId, 'rr.id = $2', [x.id]);
    const f = { message: x.message ?? '', network: me0?.network ?? '' };
    const sig = signature(f);
    const cases = new Map((await scenarioStore.list(x.application_id)).map((c) => [c.id, c]));
    const sameRun = (await failedResults(tenantId, 'rr.run_id = $2', [x.run_id])).filter((y) => signature({ message: y.message ?? '', network: y.network }).key === sig.key);
    const modules = [...new Set(sameRun.map((y) => cases.get(y.case_id)?.section).filter(Boolean) as string[])];
    const compiled = await compiledStore.currentFor(x.application_id);
    const approvedInModules = [...cases.values()].filter((c) => modules.includes(c.section) && compiled.get(c.id)?.status === 'approved').length;
    const ai = (me0?.ai ?? null) as AiAnalysis | null;
    const prio = Math.max(...sameRun.map((y) => PRIO_RISK[cases.get(y.case_id)?.priority ?? 'medium'] ?? 1));
    const risk = RISKS[Math.max(prio, ai?.risk ? RISKS.indexOf(ai.risk) : 0, sig.endpoint ? 2 : 0)]!;
    // Earlier failures of this application that look like this one.
    const codes = await runCodes(tenantId);
    // Other runs only: failures in this run are the impact, not history.
    const past = await failedResults(tenantId, `r.application_id = $2 AND rr.run_id <> $3 AND rr.created_at >= now() - interval '90 days'`, [x.application_id, x.run_id]);
    const later = (await db.query(
      `SELECT rr.scenario_external_id AS case_id, rr.status, rr.run_id, rr.created_at FROM run_results rr JOIN runs r ON r.id = rr.run_id WHERE rr.tenant_id = $1 AND r.application_id = $2 ORDER BY rr.created_at`, [tenantId, x.application_id])).rows as any[];
    const nextResult = (caseIdV: string, after: Date) => later.find((l) => l.case_id === caseIdV && new Date(l.created_at) > after) ?? null;
    const similar = past.map((y) => ({ y, match: similarity(f, { message: y.message ?? '', network: y.network }), same: signature({ message: y.message ?? '', network: y.network }).key === sig.key }))
      .filter((s0) => s0.match >= 50 || s0.same).sort((a, b) => b.match - a.match || +new Date(b.y.created_at) - +new Date(a.y.created_at)).slice(0, 8)
      .map(({ y, match, same }) => {
        const n = nextResult(y.case_id, new Date(y.created_at));
        return { resultId: y.id, runId: y.run_id, runCode: codes.get(y.run_id) ?? '', caseId: y.case_id, title: cases.get(y.case_id)?.title ?? y.case_id, at: y.created_at, match, sameGroup: same,
          message: String(y.message ?? '').split('\n')[0]!.slice(0, 160), next: n ? { status: n.status, runCode: codes.get(n.run_id) ?? '' } : null };
      });
    const sameSig = past.filter((y) => signature({ message: y.message ?? '', network: y.network }).key === sig.key);
    const after = nextResult(x.scenario_external_id, new Date(x.created_at));
    const notified = (await db.query(`SELECT detail, created_by, created_at FROM failure_actions WHERE tenant_id = $1 AND result_id = $2 AND action = 'notify' ORDER BY created_at DESC LIMIT 1`, [tenantId, x.id])).rows[0] as any;
    const defects = Number((await db.query(`SELECT count(*)::int AS n FROM defects WHERE tenant_id = $1 AND result_id = $2`, [tenantId, x.id])).rows[0]?.n ?? 0);
    const team = (await db.query(`SELECT role, count(*)::int AS n FROM users WHERE tenant_id = $1 GROUP BY role`, [tenantId])).rows as any[];
    const alerts = await new AlertStore(db, tenantId, vault).get();
    const c = cases.get(x.scenario_external_id);
    res.json({
      group: { id: sig.key, label: sig.label, errorType: sig.errorType, endpoint: sig.endpoint, area: areaOf(f, ai) },
      impact: { affectedTests: sameRun.map((y) => y.case_id), modules, risk, approvedInModules, regressionImpact: approvedInModules >= 10 ? 'high' : approvedInModules >= 3 ? 'medium' : 'low' },
      history: { occurrences: sameSig.length, runs: new Set(sameSig.map((y) => y.run_id)).size, cases: new Set(sameSig.map((y) => y.case_id)).size,
        firstSeen: sameSig.length ? sameSig[sameSig.length - 1]!.created_at : null, lastSeen: sameSig.length ? sameSig[0]!.created_at : null },
      similar,
      actions: {
        defects, regression: (c?.tags ?? []).includes('regression'),
        rerun: after ? { status: after.status, runId: after.run_id, runCode: codes.get(after.run_id) ?? '' } : null,
        notified: notified ? { to: notified.detail?.audiences ?? [], by: notified.created_by, at: notified.created_at } : null,
      },
      team: { qa: team.filter((t) => ['qa_manager', 'qa_lead', 'qa_engineer', 'tester'].includes(t.role)).reduce((n, t) => n + t.n, 0), admins: team.filter((t) => ['owner', 'admin'].includes(t.role)).reduce((n, t) => n + t.n, 0),
        alerts: alerts.emails.length, webhook: Boolean(alerts.webhookUrl), mail: Boolean(deps.alerter) },
    });
  });

  // Tell people about one failure. Nothing else happens: no test changes, no run starts.
  app.post('/api/run-results/:rid/notify', need(CAN_RUN), async (req, res) => {
    const { tenantId, scenarioStore } = stores(res);
    if (!deps.alerter) throw new ConflictError('Sending messages is not set up on this copy.');
    const b = z.object({ audiences: z.array(z.enum(['qa', 'admins', 'alerts'])).min(1).max(3), note: z.string().trim().max(1000).default('') }).parse(req.body ?? {});
    const x = await resultRow(res, uuid.parse(req.params.rid));
    const [me0] = await failedResults(tenantId, 'rr.id = $2', [x.id]);
    const roles = [...(b.audiences.includes('qa') ? ['qa_manager', 'qa_lead', 'qa_engineer', 'tester'] : []), ...(b.audiences.includes('admins') ? ['owner', 'admin'] : [])];
    const emails = roles.length ? ((await db.query(`SELECT email FROM users WHERE tenant_id = $1 AND role = ANY($2::text[])`, [tenantId, roles])).rows as any[]).map((r) => r.email as string) : [];
    const alerts = await new AlertStore(db, tenantId, vault).get();
    if (b.audiences.includes('alerts')) emails.push(...alerts.emails);
    const webhook = b.audiences.includes('alerts') && Boolean(alerts.webhookUrl);
    if (!emails.length && !webhook) throw new ConflictError('Nobody to send to: those groups have no one in them. Add people under Team & Access or alert addresses on the application.');
    const c = await scenarioStore.get(x.application_id, x.scenario_external_id);
    const r = await runHead(tenantId, x.run_id);
    const ai = (me0?.ai ?? null) as AiAnalysis | null;
    const input = await analysisInput(res, x, [{ kind: 'network', detail: me0?.network ?? '' }, { kind: 'console', detail: me0?.console ?? '' }]);
    const link = `${deps.alerter.publicUrl.replace(/\/$/, '')}/#/run/${x.run_id}`;
    const lines = [
      `${me(res).email} wants you to look at a failed test in ${r.app_name} (${r.env}).`,
      `${x.scenario_external_id}: ${c?.title ?? ''} — ${x.status === 'fail' ? 'failed' : 'blocked'} in ${code4(r.seq)}.`,
      ...(b.note ? [`Note: ${b.note}`] : []),
      'Confirmed from the evidence:', ...confirmedFacts(input).slice(0, 6).map((f0) => `- ${f0.text}`),
      ...(ai ? [`Probable root cause (AI, not confirmed): ${ai.probableCause.summary}`] : []),
      ...(deps.alerter.publicUrl ? [`Open the run (sign in first): ${link}`] : []),
    ];
    const out = await deps.alerter.notify(tenantId, { emails, webhook }, `Deemona QA: ${x.scenario_external_id} ${x.status === 'fail' ? 'failed' : 'is blocked'} in ${r.app_name}`, lines);
    await db.query(`INSERT INTO failure_actions (tenant_id, result_id, action, detail, created_by) VALUES ($1,$2,'notify',$3,$4)`, [tenantId, x.id, JSON.stringify({ audiences: b.audiences, sent: out.sent.length, problems: out.problems }), me(res).email]);
    res.json(out);
  });

  app.get('/api/failure-trends', need(), async (req, res) => {
    const { tenantId, registry } = stores(res);
    const q = z.object({ app: uuid.optional().or(z.literal('')), days: z.coerce.number().int().min(7).max(90).default(30), offset: z.coerce.number().int().min(-840).max(840).default(0) }).parse(req.query);
    if (q.app) await registry.getApplication(q.app);
    const rows = await failedResults(tenantId, `($2::uuid IS NULL OR r.application_id = $2::uuid) AND rr.created_at >= now() - make_interval(days => $3) AND ($4::uuid[] IS NULL OR r.application_id = ANY($4::uuid[]))`, [q.app || null, q.days, scope(res)]);
    const codes = await runCodes(tenantId);
    const dayOf = (d: Date) => new Date(d.getTime() + q.offset * 60_000).toISOString().slice(0, 10);
    const today = new Date(Date.now() + q.offset * 60_000);
    const days: string[] = [];
    for (let i = q.days - 1; i >= 0; i--) days.push(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - i)).toISOString().slice(0, 10));
    const byDay = new Map(days.map((d) => [d, {} as Record<string, number>]));
    const groups = new Map<string, { label: string; area: string; n: number; runs: Set<string>; cases: Set<string>; last: Date; lastRun: string }>();
    for (const x of rows) {
      const f = { message: x.message ?? '', network: x.network };
      const area = areaOf(f, x.ai);
      const d = byDay.get(dayOf(new Date(x.created_at)));
      if (d) d[area] = (d[area] ?? 0) + 1;
      const sig = signature(f);
      const g = groups.get(sig.key) ?? { label: sig.label, area, n: 0, runs: new Set(), cases: new Set(), last: new Date(0), lastRun: '' };
      g.n++; g.runs.add(x.run_id); g.cases.add(x.case_id);
      if (new Date(x.created_at) > g.last) { g.last = new Date(x.created_at); g.lastRun = codes.get(x.run_id) ?? ''; }
      groups.set(sig.key, g);
    }
    res.json({
      days: [...byDay].map(([day, v]) => ({ day, ...v })), areas: AREAS, areaLabels: AREA_LABEL, total: rows.length,
      recurring: [...groups].map(([id, g]) => ({ id, label: g.label, area: g.area, occurrences: g.n, runs: g.runs.size, cases: g.cases.size, lastSeen: g.last.toISOString(), lastRun: g.lastRun }))
        .sort((a, b) => b.runs - a.runs || b.occurrences - a.occurrences).slice(0, 15),
    });
  });


  // ---- Reports & Analytics ----
  const reportQuery = z.object({
    app: uuid.optional().or(z.literal('')), suite: z.string().max(80).optional().default(''), env: z.string().max(20).optional().default(''),
    person: z.string().max(200).optional().default(''), release: z.string().max(80).optional().default(''),
    days: z.coerce.number().int().min(1).max(365).optional(), from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    offset: z.coerce.number().int().min(-840).max(840).default(0),
  });
  const reportFilters = async (res: Response, raw: unknown): Promise<ReportFilters & { days: number }> => {
    const q = reportQuery.parse(raw);
    if (q.app) await stores(res).registry.getApplication(q.app);
    let from: Date, to: Date;
    if (q.from && q.to) {
      // Whole days in the person's time zone.
      from = new Date(Date.parse(q.from + 'T00:00:00Z') - q.offset * 60_000);
      to = new Date(Date.parse(q.to + 'T00:00:00Z') + 86_400_000 - q.offset * 60_000);
      if (!(to > from) || to.getTime() - from.getTime() > 366 * 86_400_000) throw new ConflictError('Choose a period of at most one year, ending after it starts.');
    } else { to = new Date(); from = new Date(to.getTime() - (q.days ?? 30) * 86_400_000); }
    return { app: q.app || null, apps: scope(res), suite: q.suite || null, environment: q.env || null, person: q.person || null, release: q.release || null, from, to, offset: q.offset, days: Math.round((to.getTime() - from.getTime()) / 86_400_000) };
  };
  const scopeLabel = async (res: Response, f: ReportFilters) => {
    const parts = [f.app ? (await stores(res).registry.getApplication(f.app)).name : 'All applications'];
    if (f.environment) parts.push(f.environment);
    if (f.suite) parts.push(suiteLabel(f.suite));
    if (f.person) parts.push(`started by ${f.person}`);
    if (f.release) parts.push(`runs named "${f.release}"`);
    return parts.join(' · ');
  };

  app.get('/api/reports', need(), async (req, res) => {
    const { tenantId } = stores(res);
    const f = await reportFilters(res, req.query);
    const report = await buildReport(db, tenantId, f);
    const people = ((await db.query(`SELECT DISTINCT triggered_by AS p FROM runs WHERE tenant_id = $1 AND triggered_by LIKE '%@%' ORDER BY 1 LIMIT 100`, [tenantId])).rows as any[]).map((r) => r.p as string);
    const suites = ((await db.query(`SELECT DISTINCT suite FROM runs WHERE tenant_id = $1 AND suite <> '' ORDER BY 1 LIMIT 100`, [tenantId])).rows as any[]).map((r) => ({ value: r.suite as string, label: suiteLabel(r.suite) }));
    res.json({ report, observations: observations(report), people, suites, scope: await scopeLabel(res, f), ai: Boolean(deps.engine?.aiConfigured), model: deps.engine?.model ?? null });
  });

  app.post('/api/reports/ai', need(), async (req, res) => {
    const e = await engineFor(res, 'assistant', req);
    if (!e.aiConfigured) throw new ConflictError('The AI key is not set. Put ANTHROPIC_API_KEY in the .env file and restart.');
    const f = await reportFilters(res, req.body ?? {});
    const report = await buildReport(db, me(res).tenantId, f);
    if (!report.kpi.runs && !report.coverage.total) throw new ConflictError('There is nothing in this period to analyse.');
    try {
      const out = await reportAdvice(e.makeLlm(), report);
      const p = priceFor(e.model);
      res.json({ ...out.advice, model: e.model, tokens: { input: out.inputTokens, output: out.outputTokens }, cost: p ? (out.inputTokens * p.input + out.outputTokens * p.output) / 1e6 : null });
    } catch (err) { throw new ConflictError(err instanceof Error ? err.message.split('\n')[0]! : String(err)); }
  });

  app.get('/api/reports/export.xlsx', need(), async (req, res) => {
    const type = z.enum(REPORT_TYPES).parse(req.query.type ?? 'full');
    const f = await reportFilters(res, req.query);
    const custom = type === 'custom' ? customDef.parse(JSON.parse(String(req.query.def ?? '{}'))) : undefined;
    const report = await buildReport(db, me(res).tenantId, f);
    const file = await reportWorkbook(report, type, { scope: await scopeLabel(res, f), custom });
    res.setHeader('Content-Disposition', `attachment; filename="${(custom?.name || REPORT_TITLE[type]).replace(/[^\w -]+/g, '').trim().replace(/\s+/g, '-')}-${new Date().toISOString().slice(0, 10)}.xlsx"`);
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(file);
  });

  app.post('/api/reports/custom', need(), async (req, res) => {
    const b = z.object({ def: customDef, filters: z.record(z.string(), z.unknown()).default({}) }).parse(req.body ?? {});
    const f = await reportFilters(res, b.filters);
    res.json(customRows(await buildReport(db, me(res).tenantId, f), b.def));
  });

  // Saved and scheduled reports. Anyone can read them; QA leads and above create and schedule them.
  const publicSaved = (r: any) => ({ id: r.id, name: r.name, reportType: r.report_type, filters: r.def?.filters ?? {}, custom: r.def?.custom ?? null,
    schedule: { enabled: r.schedule_enabled, timeOfDay: r.time_of_day, weekdays: r.weekdays ?? [], timezone: r.timezone, recipients: r.recipients ?? [] },
    nextSendAt: r.next_send_at, lastSentAt: r.last_sent_at, lastError: r.last_error, createdBy: r.created_by, createdAt: r.created_at });
  const checkSaved = async (res: Response, b: SavedReportInput) => {
    if (b.filters.app) await stores(res).registry.getApplication(b.filters.app);
    else if (scope(res)) throw new ConflictError('Choose an application: you can only see some applications, so a saved report must name one of them.');
    if (b.schedule?.recipients.length) {
      const ok = await allowedRecipients(db, me(res).tenantId);
      const bad = b.schedule.recipients.filter((x) => !ok.has(x.toLowerCase()));
      if (bad.length) throw new ConflictError(`Reports go only to people of this workspace or its alert list. Not allowed: ${bad.join(', ')}.`);
    }
  };
  app.get('/api/saved-reports', need(), async (_req, res) => {
    const rows = (await db.query(`SELECT * FROM saved_reports WHERE tenant_id = $1 ORDER BY created_at DESC`, [me(res).tenantId])).rows;
    res.json({ reports: rows.map(publicSaved), recipients: [...await allowedRecipients(db, me(res).tenantId)].sort(), mail: Boolean(deps.reportMailer) && deps.mailKind !== 'console' });
  });
  const writeSaved = async (res: Response, b: SavedReportInput, id?: string) => {
    await checkSaved(res, b);
    const sch = b.schedule;
    const next = sch?.enabled ? nextSend({ time_of_day: sch.timeOfDay, weekdays: sch.weekdays, timezone: sch.timezone }, new Date()) : null;
    const vals = [me(res).tenantId, b.name, b.reportType, JSON.stringify({ filters: b.filters, custom: b.custom }), Boolean(sch?.enabled), sch?.timeOfDay ?? null, sch?.weekdays ?? [], sch?.timezone ?? 'Asia/Kolkata', JSON.stringify(sch?.recipients ?? []), next];
    const r = id
      ? await db.query(`UPDATE saved_reports SET name=$2, report_type=$3, def=$4, schedule_enabled=$5, time_of_day=$6, weekdays=$7, timezone=$8, recipients=$9, next_send_at=$10 WHERE tenant_id=$1 AND id=$11 RETURNING *`, [...vals, id])
      : await db.query(`INSERT INTO saved_reports (tenant_id, name, report_type, def, schedule_enabled, time_of_day, weekdays, timezone, recipients, next_send_at, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`, [...vals, me(res).email]);
    if (!r.rows[0]) throw new NotFoundError('Saved report not found.');
    return publicSaved(r.rows[0]);
  };
  app.post('/api/saved-reports', need(CAN_APPROVE), async (req, res) => {
    const n = Number((await db.query(`SELECT count(*)::int AS n FROM saved_reports WHERE tenant_id = $1`, [me(res).tenantId])).rows[0]?.n ?? 0);
    if (n >= 50) throw new ConflictError('There are already 50 saved reports. Delete some first.');
    res.status(201).json({ report: await writeSaved(res, savedReportInput.parse(req.body ?? {})) });
  });
  app.put('/api/saved-reports/:id', need(CAN_APPROVE), async (req, res) => {
    res.json({ report: await writeSaved(res, savedReportInput.parse(req.body ?? {}), uuid.parse(req.params.id)) });
  });
  app.delete('/api/saved-reports/:id', need(CAN_APPROVE), async (req, res) => {
    const r = await db.query(`DELETE FROM saved_reports WHERE tenant_id = $1 AND id = $2 RETURNING id`, [me(res).tenantId, uuid.parse(req.params.id)]);
    if (!r.rows.length) throw new NotFoundError('Saved report not found.');
    res.json({ ok: true });
  });
  app.post('/api/saved-reports/:id/send', need(CAN_APPROVE), async (req, res) => {
    if (!deps.reportMailer) throw new ConflictError('Email is not set up on this copy.');
    const row = (await db.query(`SELECT * FROM saved_reports WHERE tenant_id = $1 AND id = $2`, [me(res).tenantId, uuid.parse(req.params.id)])).rows[0] as any;
    if (!row) throw new NotFoundError('Saved report not found.');
    if (!(row.recipients ?? []).length) throw new ConflictError('This report has no recipients. Add some under its schedule.');
    const out = await sendSavedReport(db, deps.reportMailer, deps.publicUrl ?? '', row);
    await db.query(`UPDATE saved_reports SET last_sent_at = now(), last_error = $2 WHERE id = $1`, [row.id, out.problems.length ? out.problems.join(' ').slice(0, 500) : null]);
    res.json(out);
  });

  // ---- defects ----
  const defectBody = z.object({ title: z.string().trim().min(3).max(140), description: z.string().max(5000).default(''), severity: z.enum(['S1', 'S2', 'S3', 'S4']).default('S3'), source: z.enum(['manual', 'ai']).default('manual') });
  app.post('/api/run-results/:rid/defects', need(CAN_RUN), async (req, res) => {
    const { tenantId } = stores(res);
    const x = await resultRow(res, uuid.parse(req.params.rid));
    const b = defectBody.parse(req.body ?? {});
    const d = await db.tx(async (t) => {
      await t.query(`SELECT pg_advisory_xact_lock(hashtext('defects:' || $1))`, [tenantId]);
      const n = Number((await t.query(`SELECT COALESCE(max(number), 0) + 1 AS n FROM defects WHERE tenant_id = $1`, [tenantId])).rows[0]?.n ?? 1);
      return (await t.query(`INSERT INTO defects (tenant_id, application_id, run_id, result_id, scenario_external_id, number, title, description, severity, source, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id, number, title, severity, status, source, created_by, created_at`,
        [tenantId, x.application_id, x.run_id, x.id, x.scenario_external_id, n, b.title, b.description, b.severity, b.source, me(res).email])).rows[0];
    });
    const appName = ((await db.query(`SELECT name FROM applications WHERE id = $1`, [x.application_id])).rows[0] as any)?.name ?? '';
    const defSev = ({ S1: 'critical', S2: 'high', S3: 'medium', S4: 'low' } as const)[b.severity as 'S1'];
    const defRef = `DEF-${String(d!.number).padStart(4, '0')}`;
    if (deps.notifier) void deps.notifier.emit(tenantId, { kind: 'defect_created', level: 'action', severity: defSev, ruleKind: 'new_defect', facts: { defectSeverity: defSev }, title: `Defect Created – ${defRef}`, body: `${me(res).email} raised ${b.severity} defect ${defRef} in ${appName}: ${b.title}`, applicationId: x.application_id, runId: x.run_id, ref: defRef, link: `/#/run/${x.run_id}` }).catch(() => undefined);
    else void deps.alerter?.event(tenantId, 'defect', `Deemona QA: defect DEF-${String(d!.number).padStart(4, '0')} raised in ${appName}`, [
      `${me(res).email} raised ${b.severity} defect DEF-${String(d!.number).padStart(4, '0')}: ${b.title}`, `Case ${x.scenario_external_id}.`,
      ...(deps.alerter?.publicUrl ? [`Open the run (sign in first): ${deps.alerter.publicUrl.replace(/\/$/, '')}/#/run/${x.run_id}`] : []),
    ]);
    if (deps.integrations) void deps.integrations.onDefect(tenantId, d!.id, me(res).email).catch(() => undefined);
    res.status(201).json({ defect: d });
  });
  app.get('/api/test-runs/:id/defects', need(), async (req, res) => {
    const { tenantId } = stores(res);
    await runHead(tenantId, uuid.parse(req.params.id));
    res.json({ defects: (await db.query(`SELECT id, number, scenario_external_id AS case_id, result_id, title, description, severity, status, source, created_by, created_at FROM defects WHERE tenant_id = $1 AND run_id = $2 ORDER BY number DESC`, [tenantId, req.params.id])).rows });
  });
  app.patch('/api/defects/:id', need(CAN_RUN), async (req, res) => {
    const { tenantId } = stores(res);
    const b = z.object({ status: z.enum(['open', 'in_progress', 'fixed', 'closed', 'wont_fix']).optional(), severity: z.enum(['S1', 'S2', 'S3', 'S4']).optional(), title: z.string().trim().min(3).max(140).optional() }).parse(req.body ?? {});
    const r = await db.query(`UPDATE defects SET status = COALESCE($3, status), severity = COALESCE($4, severity), title = COALESCE($5, title), updated_at = now() WHERE tenant_id = $1 AND id = $2 RETURNING id, number, title, status, severity`, [tenantId, uuid.parse(req.params.id), b.status ?? null, b.severity ?? null, b.title ?? null]);
    if (!r.rows.length) throw new NotFoundError('Defect not found.');
    const dd = r.rows[0] as any;
    if ((b.status || b.severity) && deps.notifier) void deps.notifier.emit(tenantId, { kind: 'defect_updated', level: 'info', title: `Defect Updated – DEF-${String(dd.number).padStart(4, '0')}`, body: `${me(res).email} changed ${dd.title}: status ${String(dd.status).replace('_', ' ')}, severity ${dd.severity}.`, ref: `DEF-${String(dd.number).padStart(4, '0')}`, link: '/#/defects' }).catch(() => undefined);
    else if (b.status || b.severity) void deps.alerter?.event(tenantId, 'defect', `Deemona QA: defect DEF-${String(dd.number).padStart(4, '0')} updated`, [`${me(res).email} changed DEF-${String(dd.number).padStart(4, '0')} (${dd.title}): status ${dd.status.replace('_', ' ')}, severity ${dd.severity}.`]);
    res.json({ ok: true });
  });

  // ---- logs, evidence lists and exports for a whole run ----
  app.get('/api/test-runs/:id/logs', need(), async (req, res) => {
    const { tenantId } = stores(res);
    const r = await runHead(tenantId, uuid.parse(req.params.id));
    const rows = (await db.query(
      `SELECT rr.id, rr.scenario_external_id AS case_id, rr.status, rr.message, rr.duration_ms, rr.steps, rr.created_at,
              COALESCE(json_agg(json_build_object('kind', e.kind, 'detail', e.detail) ORDER BY e.created_at) FILTER (WHERE e.kind IN ('console','network','note')), '[]') AS ev
         FROM run_results rr LEFT JOIN evidence e ON e.result_id = rr.id
        WHERE rr.tenant_id = $1 AND rr.run_id = $2 GROUP BY rr.id ORDER BY rr.created_at`, [tenantId, r.id])).rows as any[];
    const lines: { at: string; level: 'info' | 'warn' | 'error'; caseId: string; resultId: string; text: string }[] = [];
    if (r.started_at) lines.push({ at: new Date(r.started_at).toISOString(), level: 'info', caseId: '', resultId: '', text: `Run started (${r.trigger}${r.triggered_by ? `, by ${r.triggered_by}` : ''}).` });
    for (const x of rows) {
      const end = new Date(x.created_at).getTime();
      let t = end - (x.duration_ms ?? 0);
      for (const s of (x.steps ?? []) as StepRow[]) {
        lines.push({ at: new Date(t).toISOString(), level: s.status === 'fail' ? 'error' : 'info', caseId: x.case_id, resultId: x.id, text: `${s.status === 'pass' ? 'PASS' : s.status === 'fail' ? 'FAIL' : 'SKIP'} ${s.title} (${s.ms} ms)${s.error ? ` — ${s.error.split('\n')[0]}` : ''}` });
        t += s.ms;
      }
      lines.push({ at: new Date(end).toISOString(), level: x.status === 'pass' ? 'info' : x.status === 'fail' ? 'error' : 'warn', caseId: x.case_id, resultId: x.id, text: `${x.status.toUpperCase().replace('_', ' ')} in ${(x.duration_ms / 1000).toFixed(1)}s${x.message ? ` — ${String(x.message).split('\n')[0]!.slice(0, 300)}` : ''}` });
      for (const e of x.ev as { kind: string; detail: string }[]) {
        if (e.kind === 'note' && e.detail.startsWith('aria:')) continue;
        for (const l of e.detail.split('\n').filter(Boolean).slice(0, 30)) lines.push({ at: new Date(end).toISOString(), level: e.kind === 'note' ? 'warn' : 'error', caseId: x.case_id, resultId: x.id, text: `${e.kind === 'console' ? 'Browser console' : e.kind === 'network' ? 'Network' : 'Note'}: ${l.slice(0, 400)}` });
      }
    }
    if (r.finished_at) lines.push({ at: new Date(r.finished_at).toISOString(), level: 'info', caseId: '', resultId: '', text: `Run ${r.status}.` });
    if (req.query.format === 'text') {
      res.setHeader('Content-Disposition', `attachment; filename="${code4(r.seq)}-log.txt"`);
      res.type('text/plain').send(lines.map((l) => `${l.at} ${l.level.toUpperCase().padEnd(5)} ${l.caseId ? `[${l.caseId}] ` : ''}${l.text}`).join('\n') + '\n');
      return;
    }
    res.json({ lines: lines.slice(0, 5000) });
  });
  app.get('/api/test-runs/:id/media', need(), async (req, res) => {
    const { tenantId } = stores(res);
    const r = await runHead(tenantId, uuid.parse(req.params.id));
    const kind = z.enum(['screenshot', 'video', 'trace']).parse(req.query.kind ?? 'screenshot');
    res.json({ items: (await db.query(
      `SELECT e.id, e.result_id, e.step, e.size, e.created_at, rr.scenario_external_id AS case_id, rr.status FROM evidence e JOIN run_results rr ON rr.id = e.result_id
        WHERE e.tenant_id = $1 AND rr.run_id = $2 AND e.kind = $3 AND e.data IS NOT NULL ORDER BY e.created_at LIMIT 500`, [tenantId, r.id, kind])).rows });
  });
  app.get('/api/test-runs/:id/export.xlsx', need(), async (req, res) => {
    const { tenantId, scenarioStore } = stores(res);
    const r = await runHead(tenantId, uuid.parse(req.params.id));
    const cases = new Map((await scenarioStore.list(r.application_id)).map((c) => [c.id, c]));
    const rows = (await db.query(`SELECT scenario_external_id AS id, status, severity, message, duration_ms, steps FROM run_results WHERE tenant_id = $1 AND run_id = $2 ORDER BY created_at`, [tenantId, r.id])).rows as any[];
    const wb = new ExcelJS.Workbook();
    const sum = wb.addWorksheet('Summary');
    const n = (s: string) => rows.filter((x) => x.status === s).length;
    sum.addRows([['Run', code4(r.seq)], ['Name', r.name || r.app_name], ['Application', r.app_name], ['Environment', r.env], ['Suite', suiteLabel(r.suite || 'all')],
      ['Started', r.started_at ? new Date(r.started_at).toISOString() : ''], ['Finished', r.finished_at ? new Date(r.finished_at).toISOString() : ''], ['Triggered by', r.triggered_by || r.trigger],
      [], ['Total', rows.length], ['Passed', n('pass')], ['Failed', n('fail')], ['Blocked', n('blocked') + n('needs_review')], ['Skipped', n('not_run')],
      ['Pass rate', rows.length ? `${Math.round((n('pass') / rows.length) * 1000) / 10}%` : '—']]);
    sum.getColumn(1).font = { bold: true }; sum.getColumn(1).width = 16; sum.getColumn(2).width = 50;
    const ws = wb.addWorksheet('Results');
    ws.columns = [{ header: 'Test Case ID', key: 'id', width: 16 }, { header: 'Title', key: 'title', width: 50 }, { header: 'Module', key: 'mod', width: 18 }, { header: 'Status', key: 'status', width: 12 },
      { header: 'Severity', key: 'sev', width: 9 }, { header: 'Duration (s)', key: 'dur', width: 12 }, { header: 'Failed step', key: 'step', width: 40 }, { header: 'Message', key: 'msg', width: 80 }];
    ws.getRow(1).font = { bold: true };
    for (const x of rows) {
      const f = ((x.steps ?? []) as StepRow[]).find((s) => s.status === 'fail');
      const c = cases.get(x.id);
      ws.addRow({ id: x.id, title: c?.title ?? '', mod: c?.section ?? '', status: { pass: 'Passed', fail: 'Failed', blocked: 'Blocked', needs_review: 'Needs review', not_run: 'Skipped' }[x.status as string] ?? x.status, sev: x.severity ?? '', dur: Math.round(x.duration_ms / 100) / 10, step: f?.title ?? '', msg: String(x.message ?? '').slice(0, 3000) });
    }
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    res.setHeader('Content-Disposition', `attachment; filename="${code4(r.seq)}-results.xlsx"`);
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(Buffer.from(await wb.xlsx.writeBuffer()));
  });

  // The full report for one run, the same page "qa run" writes to disk.
  app.get('/report/:runId', need(), async (req, res) => {
    const runId = uuid.parse(req.params.runId);
    if (req.query.download) res.setHeader('Content-Disposition', `attachment; filename="run-report-${runId.slice(0, 8)}.html"`);
    res.type('html').send(await renderHtml(await loadReport(db, me(res).tenantId, runId)));
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found.' });
  });
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Invalid input.', details: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
    } else if (err instanceof ConflictError) {
      res.status(409).json({ error: err.message });
    } else if (err instanceof ProductionConfirmError) {
      res.status(428).json({ error: err.message, confirmProduction: err.apps, confirmProductionIds: err.appIds });
    } else if ((err as { type?: string })?.type === 'entity.too.large') {
      res.status(413).json({ error: 'That file is too large (the limit is 15 MB).' });
    } else if ((err as { type?: string })?.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'The request could not be read.' });
    } else if (err instanceof AuthError) {
      res.status(err.status).json({ error: err.message });
    } else if (err instanceof NotFoundError) {
      res.status(404).json({ error: err.message });
    } else {
      console.error(err);
      res.status(500).json({ error: 'Something went wrong.' });
    }
  });

  return app;
}
