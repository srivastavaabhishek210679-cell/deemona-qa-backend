import { loadPolicy } from '../access/policy.js';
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
    const outcome = await runApplication({
      db: o.db, vault: o.vault, tenantId: r.tenantId, applicationId: r.applicationId, evidenceDir,
      ids: r.ids, sections: r.sections, inbox: o.inbox(), concurrency: r.concurrency ?? 1, scenarioTimeoutMs: 120_000,
      headless: r.headless, trigger: r.trigger ?? 'dashboard', meta: r.meta, signal: r.signal, onResult: r.onResult, ...o.browserOpts(),
    });
    try {
      const appRow = (await new TenantRegistry(o.db, o.vault, r.tenantId).listApplications()).find((a) => a.id === r.applicationId);
      await writeReports(o.db, r.tenantId, outcome.runId, path.join(o.dataDir, 'reports'), appRow?.name ?? 'app');
    } catch { /* the report page in the dashboard still works */ }
    return outcome;
  };

  const engine: Engine = {
    model: config.QA_AI_MODEL,
    aiConfigured: Boolean(config.ANTHROPIC_API_KEY),
    // A hosted copy has no screen, so it cannot open the browser windows that mapping, recording and trial runs need.
    canUseBrowser: !blockPrivateTargets,
    makeLlm: () => {
      if (!config.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set in .env, so tests cannot be compiled.');
      return new AnthropicLlm(config.ANTHROPIC_API_KEY, config.QA_AI_MODEL);
    },
    makeTrial: realEngineParts.makeTrialRunner,
    explore: realEngineParts.exploreApp,
    record: realEngineParts.recordFlow,
    inbox: o.inbox,
    workDir: path.join(o.dataDir, 'recording'),
    debugDir: path.join(o.dataDir, 'debug'),
    browserOpts: o.browserOpts,
  };
  const alerter = new Alerter({ db: o.db, mailer, publicUrl, blockPrivateTargets });
  const manager = new RunManager(startRun, {
    onFinished: async (run: ManagedRun) => {
      if (run.kind !== 'run') return;
      if (run.scheduleId) {
        const line = runSummaryLine(run);
        await noteSchedule(o.db, run.scheduleId, line.status, line.note).catch(() => undefined);
      }
      await alerter.afterRun(run);
    },
  });
  const scheduler = new Scheduler(o.db, manager, { maxParallel: config.QA_MAX_PARALLEL });
  const reportScheduler = new ReportScheduler(o.db, mailer, publicUrl);

  // The Test Recorder runs an invisible browser here and shows it in the page, so it also works on a hosted copy.
  const liveRecorder = new LiveRecorder({ ...o.browserOpts(), blockPrivateTargets, maxSessions: Number(process.env.QA_RECORDER_SESSIONS ?? 2) || 2 });
  const app = createDashboard({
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
  return { app, auth, mailer, publicUrl, manager, scheduler, liveRecorder, reportScheduler };
}
