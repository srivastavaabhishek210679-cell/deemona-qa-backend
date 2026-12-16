import type { RunMeta } from '../orchestrator/runStore.js';
import path from 'node:path';
import { CompiledTestStore } from '../compiler/store.js';
import { buildTestFunction, isPublicCase, needsSecondCompany, validateTestCode, wantsHumanJudgement } from '../compiler/validate.js';
import type { Vault } from '../crypto/vault.js';
import type { Db } from '../db/index.js';
import type { Inbox } from '../inbox/resendInbox.js';
import { Orchestrator, type RunSummary, type ScenarioResult, type ScenarioSpec, type Severity } from '../orchestrator/orchestrator.js';
import { RunStore } from '../orchestrator/runStore.js';
import { TenantRegistry } from '../registry/service.js';
import { DbVisualStore } from '../runner/visual.js';
import { PlaywrightExecutor, type CompiledTest, type CompiledTestContext } from '../runner/playwrightExecutor.js';
import { ScenarioStore, type StoredScenario } from '../scenarios/store.js';
import { runSeed, seedPlanSchema } from '../seed/seed.js';
import { isExclusiveCase } from './parallel.js';

export interface RunRequest {
  db: Db;
  vault: Vault;
  tenantId: string;
  applicationId: string;
  evidenceDir: string;
  /** Run only these scenario IDs. */
  ids?: string[];
  /** Run scenarios whose section or ID prefix contains any of these words (case-insensitive). */
  sections?: string[];
  /** Also run compiled tests nobody has approved yet. For trial runs only. */
  includePending?: boolean;
  seedPlan?: unknown;
  inbox?: Inbox;
  concurrency?: number;
  scenarioTimeoutMs?: number;
  chromePath?: string;
  noSandbox?: boolean;
  headless?: boolean;
  heal?: boolean;
  trigger?: string;
  meta?: RunMeta;
  signal?: AbortSignal;
  onResult?: (r: ScenarioResult) => void;
}

export interface RunOutcome {
  runId: string;
  summary: RunSummary;
  seedLog: string[];
  /** Selected scenarios dropped from the order because a case they depend on was not selected. */
  ignoredDependencies: string[];
  /** Browsers used at once, and the cases that changed data and so ran one at a time. */
  parallel: { workers: number; alone: string[] };
}

/** Default severity if a case fails: smoke checks are S1, security and sign-in S2, the rest S3. */
export function defaultSeverity(s: Pick<StoredScenario, 'id' | 'section'>): Severity {
  if (/^SMOKE-/.test(s.id)) return 'S1';
  if (/^(SEC|AUTH)-/.test(s.id)) return 'S2';
  return 'S3';
}

export function selectScenarios(all: StoredScenario[], ids?: string[], sections?: string[]): StoredScenario[] {
  let out = all;
  if (ids?.length) {
    const want = new Set(ids.map((i) => i.toUpperCase()));
    out = out.filter((s) => want.has(s.id.toUpperCase()));
  }
  if (sections?.length) {
    const words = sections.map((w) => w.toLowerCase());
    out = out.filter((s) => words.some((w) => s.section.toLowerCase().includes(w) || s.id.toLowerCase().startsWith(`${w}-`)));
  }
  return out;
}

export async function runApplication(req: RunRequest): Promise<RunOutcome> {
  const registry = new TenantRegistry(req.db, req.vault, req.tenantId);
  const app0 = await registry.getApplication(req.applicationId);
  // A run in another environment of the application uses that environment's address.
  const envId = req.meta?.plan?.environmentId;
  const env = envId ? (await req.db.query(`SELECT name, kind, base_url, status FROM app_environments WHERE tenant_id = $1 AND application_id = $2 AND id = $3`, [req.tenantId, app0.id, envId])).rows[0] as any : null;
  if (envId && !env) throw new Error('That environment no longer exists.');
  if (env && env.status !== 'active') throw new Error(`The ${env.name} environment is inactive.`);
  const app = env ? { ...app0, baseUrl: env.base_url as string, environment: env.kind as string } : app0;
  if (env && req.meta) req.meta = { ...req.meta, environment: env.kind };
  const scenarios = selectScenarios(await new ScenarioStore(req.db, req.tenantId).list(app.id), req.ids, req.sections);
  if (!scenarios.length) throw new Error('No scenarios match. Import a document first, or check the --ids / --section filter.');
  const compiled = await new CompiledTestStore(req.db, req.tenantId).currentFor(app.id);
  const runStore = new RunStore(req.db, req.tenantId);
  const runId = await runStore.createRun(app.id, req.trigger ?? 'manual', req.meta);
  await runStore.markStarted(runId);

  try {
    const logins = await registry.loadLoginsForRun(app.id, env ? { id: envId!, kind: env.kind } : undefined);

    let vars: Record<string, unknown> = {};
    let seedLog: string[] = [];
    // The application's own test-data plan (Setup > Test Data), when it asks to run before each run.
    // It never runs against production.
    const td = app.setup?.testData;
    let plan = req.seedPlan;
    if (!plan && td?.seedBeforeRuns && td.seedPlan && app.environment !== 'production') {
      const parsed = seedPlanSchema.safeParse(td.seedPlan);
      if (parsed.success) plan = parsed.data;
    }
    if (plan) {
      const seeded = await runSeed(plan, { baseUrl: app.baseUrl, logins, runKey: runId, signal: req.signal });
      vars = seeded.vars;
      seedLog = seeded.log;
    }

    const selected = new Set(scenarios.map((s) => s.id));
    const ignoredDependencies: string[] = [];
    const workers = Math.max(1, req.concurrency ?? 1);
    const alone: string[] = [];
    const codeById = new Map<string, string>();
    const specs: ScenarioSpec[] = scenarios.map((s) => {
      const c = compiled.get(s.id);
      let skipReason: string | undefined;
      if (!c) skipReason = 'No compiled test yet. Run "compile" for this application.';
      else if (c.status === 'rejected') skipReason = 'The compiled test was rejected in review. Recompile it with --force.';
      else if (c.status !== 'approved' && !req.includePending) skipReason = 'The compiled test is waiting for approval. Run "review" and "approve".';
      else codeById.set(s.id, c.code);
      const deps = s.dependsOn.filter((d) => {
        if (selected.has(d)) return true;
        ignoredDependencies.push(`${s.id} -> ${d}`);
        return false;
      });
      const exclusive = workers > 1 && !!c && isExclusiveCase(s.steps, s.expected, c.code);
      if (exclusive) alone.push(s.id);
      return { id: s.id, title: s.title, dependsOn: deps, skipReason, severityOnFail: defaultSeverity(s), exclusive };
    });

    const executor = new PlaywrightExecutor({
      baseUrl: app.baseUrl,
      evidenceDir: path.resolve(req.evidenceDir, runId),
      loginRecipe: app.loginRecipe,
      inbox: req.inbox,
      vars,
      chromePath: req.chromePath,
      noSandbox: req.noSandbox,
      headless: req.headless,
      video: Boolean(req.meta?.plan?.video),
      browser: req.meta?.plan?.browser,
      device: req.meta?.plan?.device,
      // Close-match locators for actions; every use is reported on the result. QA_HEAL=0 switches it off.
      heal: req.heal ?? process.env.QA_HEAL !== '0',
      visual: new DbVisualStore(req.db, req.tenantId, app.id),
      loadLogins: async () => logins,
      resolveTest: async (spec): Promise<CompiledTest> => {
        const code = codeById.get(spec.id);
        if (!code) throw new Error(`No approved test for ${spec.id}.`);
        // Checked again here: what runs is whatever is in the database now, not what was reviewed.
        const sc = scenarios.find((x) => x.id === spec.id);
        const check = validateTestCode(code, { kind: compiled.get(spec.id)?.kind ?? 'browser', allowNeedsReview: !sc || wantsHumanJudgement(`${sc.steps} ${sc.expected}`), requireLogin: !!sc && !isPublicCase(`${sc.steps} ${sc.expected}`), requireSecondCompany: !!sc && needsSecondCompany(`${sc.steps} ${sc.expected}`) });
        if (!check.ok) throw new Error(`Stored test code for ${spec.id} failed its safety check: ${check.errors.join(' ')}`);
        const fn = buildTestFunction(code);
        return (ctx: CompiledTestContext) => fn(ctx as unknown as Record<string, unknown>);
      },
    });
    await executor.start();
    try {
      const sink = runStore.sinkFor(runId);
      const orchestrator = new Orchestrator(
        executor,
        { record: async (r) => (await sink.record(req.meta?.plan?.evidence === false ? { ...r, evidence: [] } : r), req.onResult?.(r)) },
        { concurrency: workers, scenarioTimeoutMs: req.scenarioTimeoutMs },
      );
      const summary = await orchestrator.run(specs, req.signal);
      await runStore.markFinished(runId, summary.cancelled ? 'cancelled' : 'completed');
      return { runId, summary, seedLog, ignoredDependencies, parallel: { workers, alone } };
    } finally {
      await executor.stop();
    }
  } catch (e) {
    await runStore.markFinished(runId, 'failed');
    throw e;
  }
}
