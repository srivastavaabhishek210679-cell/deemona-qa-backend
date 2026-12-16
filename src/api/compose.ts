import { loadPolicy } from '../access/policy.js';
import { getSection } from '../settings/store.js';
import { RetentionScheduler } from '../settings/retention.js';
import { IntegrationService } from '../integrations/service.js';
import { LiveRecorder } from '../recorder/live.js';
import { ReportScheduler } from '../reports/scheduled.js';
import path from 'node:path';
import { ConsoleMailer, ResendMailer, type Mailer } from '../auth/mailer.js';
import { AuthService } from '../auth/service.js';
import type { Config } from '../config.js';
import type { Vault } from '../crypto/vault.js';
import type { Db } from '../db/index.js';
import type { Inbox } from '../inbox/resendInbox.js';
import { TenantRegistry } from '../registry/service.js';
import { writeReports } from '../report/files.js';
import { AnthropicLlm } from '../compiler/llm.js';
import { Alerter } from '../run/alerts.js';
import { realEngineParts, type Engine } from '../run/jobs.js';
import { RunManager, type ManagedRun, type StartRun } from '../run/manager.js';
import { runApplication } from '../run/pipeline.js';
import { BillingService } from '../billing/service.js';
import { NotificationService } from '../notify/service.js';
import { ScheduleNotifier } from '../run/scheduleNotify.js';
import { Scheduler, runSummaryLine } from '../run/scheduler.js';
import { noteSchedule } from '../run/scheduleStore.js';
import { createDashboard } from './dashboard.js';

export interface ComposeOptions {
  db: Db;
  vault: Vault;
  config: Config;
  dataDir: string;
  /** The port this process listens on. */
  port: number;
  inbox: () => Inbox;
  mailer?: Mailer;
  browserOpts: () => { chromePath?: string; noSandbox: boolean };
}

const isTrue = (v: string | undefined) => /^(1|true|yes|on)$/i.test((v ?? '').trim());

/**
 * Builds the dashboard with everything it needs from settings (.env or the host's environment).
 * The command `qa dashboard` (this computer) and `npm start` (a host such as Render) both use it,
 * so what you test here is what runs there.
 */
export function composeDashboard(o: ComposeOptions) {
  const { config } = o;
  const publicUrl = (config.QA_PUBLIC_URL ?? `http://127.0.0.1:${o.port}`).replace(/\/+$/, '');
  const publicHost = new URL(publicUrl).host.toLowerCase();
  const hosts = new Set<string>([publicHost]);
  for (const h of (config.QA_ALLOWED_HOSTS ?? '').split(',')) if (h.trim()) hosts.add(h.trim().toLowerCase());
  // A real host name does not include the port on https (443); when the address is local, accept both spellings.
  hosts.add(`127.0.0.1:${o.port}`);
  hosts.add(`localhost:${o.port}`);
  // The backend's own address. The separate dashboard site forwards requests here under this name.
  // Render tells every service its own host name.
  const own = process.env.RENDER_EXTERNAL_HOSTNAME?.trim().toLowerCase();
  if (own) hosts.add(own);

  const mailer: Mailer =
    o.mailer ??
    (config.RESEND_API_KEY && config.QA_MAIL_FROM
      ? new ResendMailer({ apiKey: config.RESEND_API_KEY, from: config.QA_MAIL_FROM })
      : new ConsoleMailer());

  const auth = new AuthService(o.db, mailer, {
    publicUrl, allowRegistration: isTrue(config.QA_ALLOW_REGISTRATION), vault: o.vault,
    rules: async (tenantId) => { const p = await loadPolicy(o.db, tenantId); return { sessionDays: p.sessionDays, idleMinutes: p.idleMinutes }; },
  });

  const evidenceDir = path.join(o.dataDir, 'evidence');
  const blockPrivateTargets = Boolean(config.QA_PUBLIC_URL) && !/^(localhost|127\.|\[::1\])/.test(publicHost);
  const startRun: StartRun = async (r) => {
    // The workspace's execution defaults: case timeout, and the browser and device when the run did not choose.
    const ex = await getSection(o.db, r.tenantId, 'execution');
    const plan = r.meta?.plan ?? {};
    const meta = { ...(r.meta ?? {}), plan: { ...plan, browser: plan.browser ?? ex.defaultBrowser, device: plan.device ?? ex.defaultDevice } };
    const outcome = await runApplication({
      db: o.db, vault: o.vault, tenantId: r.tenantId, applicationId: r.applicationId, evidenceDir,
      ids: r.ids, sections: r.sections, inbox: o.inbox(), concurrency: r.concurrency ?? 1, scenarioTimeoutMs: ex.timeoutSeconds * 1000,
      headless: r.headless, trigger: r.trigger ?? 'dashboard', meta, signal: r.signal, onResult: r.onResult, ...o.browserOpts(),
    });
    try {
      const appRow = (await new TenantRegistry(o.db, o.vault, r.tenantId).listApplications()).find((a) => a.id === r.applicationId);
      await writeReports(o.db, r.tenantId, outcome.runId, path.join(o.dataDir, 'reports'), appRow?.name ?? 'app');
    } catch { /* the report page in the dashboard still works */ }
    return outcome;
  };

  const engine: Engine = {
    model: config.QA_AI_MODEL,
    allowedModels: [...new Set([config.QA_AI_MODEL, ...(config.QA_AI_MODELS ?? '').split(',').map((m) => m.trim()).filter((m) => /^[\w.-]{3,80}$/.test(m))])],
    aiConfigured: Boolean(config.ANTHROPIC_API_KEY),
    // A hosted copy has no screen, so it cannot open the browser windows that mapping, recording and trial runs need.
    canUseBrowser: !blockPrivateTargets,
    makeLlm: (model?: string) => {
      if (!config.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set in .env, so tests cannot be compiled.');
      return new AnthropicLlm(config.ANTHROPIC_API_KEY, model || config.QA_AI_MODEL);
    },
    makeTrial: realEngineParts.makeTrialRunner,
    explore: realEngineParts.exploreApp,
    record: realEngineParts.recordFlow,
    inbox: o.inbox,
    workDir: path.join(o.dataDir, 'recording'),
    debugDir: path.join(o.dataDir, 'debug'),
    browserOpts: o.browserOpts,
  };
  const alerter = new Alerter({ db: o.db, mailer, publicUrl, blockPrivateTargets, vault: o.vault });
  const integrations = new IntegrationService(o.db, o.vault, {
    publicUrl, blockPrivate: blockPrivateTargets,
    jiraOAuth: config.QA_JIRA_CLIENT_ID && config.QA_JIRA_CLIENT_SECRET ? { clientId: config.QA_JIRA_CLIENT_ID, clientSecret: config.QA_JIRA_CLIENT_SECRET, redirectUri: `${publicUrl.replace(/\/$/, '')}/api/integrations/oauth/jira/callback` } : null,
  });
  const notifier = new NotificationService({ db: o.db, alerter, integrations, publicUrl, emailIsReal: mailer.kind !== 'console', blockPrivateTargets });
  const manager = new RunManager(startRun, {
    onStarted: (run) => notifier.runStarted(run),
    onFinished: async (run: ManagedRun) => {
      // Tests the AI just wrote wait for review: tell the people who approve, if they want to know.
      if ((run.kind === 'compile' || run.kind === 'repair') && run.state === 'finished') {
        const n = Number(((await o.db.query(`SELECT count(*)::int AS n FROM compiled_tests c WHERE c.tenant_id = $1 AND c.application_id = $2 AND c.status = 'pending_review' AND c.created_at >= now() - interval '1 day'`, [run.tenantId, run.applicationId]).catch(() => ({ rows: [] }))).rows[0] as any)?.n ?? 0);
        if (n) {
          const to = ((await o.db.query(`SELECT email FROM users WHERE tenant_id = $1 AND role IN ('owner','admin','qa_manager','qa_lead') AND disabled_at IS NULL AND password_hash IS NOT NULL`, [run.tenantId])).rows as any[]).map((r) => r.email as string);
          await notifier.emit(run.tenantId, { kind: 'approval_needed', level: 'action', severity: 'medium', title: 'Tests Waiting for Review', body: `${n} test${n === 1 ? '' : 's'} of ${run.applicationName} wait for a person to read and approve ${n === 1 ? 'it' : 'them'} before ${n === 1 ? 'it runs' : 'they run'}.`, applicationId: run.applicationId, link: '/#/applications', dedupeKey: `approval:${run.applicationId}` }).catch(() => undefined);
          await alerter.event(run.tenantId, 'approval', `Deemona QA: ${n} test${n === 1 ? '' : 's'} of ${run.applicationName} wait for review`, [`${n} test${n === 1 ? '' : 's'} written for ${run.applicationName} wait for a person to read and approve ${n === 1 ? 'it' : 'them'} before ${n === 1 ? 'it runs' : 'they run'}.`, `Open the application in Deemona QA and review the tests marked Pending review.`], to);
        }
      }
      if (run.kind !== 'run') return;
      if (run.scheduleId) {
        const line = runSummaryLine(run);
        await noteSchedule(o.db, run.scheduleId, line.status, line.note).catch(() => undefined);
        // A scheduled run settles its slot, retries failures if asked, and tells its team. During a retry the first run's alerts wait.
        const held = await scheduler.afterRun(run).catch(() => ({ holdAlerts: false }));
        if (held.holdAlerts) return;
      }
      await notifier.runFinished(run);
      if (run.runId) await integrations.afterRun(run.tenantId, { runId: run.runId, applicationId: run.applicationId, applicationName: run.applicationName, name: run.meta?.name }).catch((e) => console.error('Integrations after run:', e instanceof Error ? e.message : e));
    },
  });
  const scheduler = new Scheduler(o.db, manager, { maxParallel: config.QA_MAX_PARALLEL, notifier: new ScheduleNotifier(o.db, alerter, notifier), publicUrl });
  notifier.attachManager(manager);
  const billing = new BillingService(o.db, { notifier });
  const reportScheduler = new ReportScheduler(o.db, mailer, publicUrl);
  const retention = new RetentionScheduler(o.db);

  // The Test Recorder runs an invisible browser here and shows it in the page, so it also works on a hosted copy.
  const liveRecorder = new LiveRecorder({ ...o.browserOpts(), blockPrivateTargets, maxSessions: Number(process.env.QA_RECORDER_SESSIONS ?? 2) || 2 });
  const app = createDashboard({
    notifier, billing,
    integrations,
    scheduler,
    db: o.db,
    vault: o.vault,
    auth,
    allowedHosts: [...hosts],
    maxParallel: config.QA_MAX_PARALLEL,
    secureCookies: publicUrl.startsWith('https://'),
    trustProxy: isTrue(config.QA_TRUST_PROXY) ? 1 : undefined,
    mailKind: mailer.kind,
    // A hosted copy must not be aimed at the host's own network; a copy on your own computer may test local apps.
    blockPrivateTargets,
    manager,
    alerter,
    engine,
    liveRecorder,
    reportMailer: mailer,
    publicUrl,
  });
  return { app, auth, mailer, publicUrl, manager, notifier, billing, scheduler, liveRecorder, reportScheduler, retention, integrations };
}
