import { compileAll } from '../compiler/compiler.js';
import { exploreApp, type ExploreOptions } from '../compiler/explore.js';
import type { LlmClient } from '../compiler/llm.js';
import { SYSTEM_PROMPT, systemPromptFor, userPrompt, type TestKind } from '../compiler/prompt.js';
import { extractRecordedSteps, RecordingStore } from '../compiler/recordings.js';
import { CompiledTestStore } from '../compiler/store.js';
import { classifyFailure, NOT_REPAIRABLE, RepairStore, repairRequest, weakened } from '../compiler/repair.js';
import { extractCode, isPublicCase, needsSecondCompany, validateTestCode, wantsHumanJudgement } from '../compiler/validate.js';
import { makeTrialRunner } from '../compiler/trial.js';
import type { RecordOptions } from '../compiler/record.js';
import { recordFlow } from '../compiler/record.js';
import type { Vault } from '../crypto/vault.js';
import type { Db } from '../db/index.js';
import type { Inbox } from '../inbox/resendInbox.js';
import { TenantRegistry, type Application } from '../registry/service.js';
import { ScenarioStore, type StoredScenario } from '../scenarios/store.js';
import type { JobContext } from './manager.js';
import { selectScenarios } from './pipeline.js';

/** Everything the dashboard's compile, explore and record buttons need from the outside world. Tests supply fakes. */
export interface Engine {
  /** The AI model's name, shown in the cost note. */
  model: string;
  /** False when no API key is set in .env. */
  aiConfigured: boolean;
  /** False on a hosted copy: it has no screen to open a browser window on. */
  canUseBrowser: boolean;
  /** The AI for one call. A model name picks one of allowedModels; without it, the default. */
  makeLlm(model?: string): LlmClient;
  /** Models a workspace may choose. The first is the default. */
  allowedModels?: string[];
  /** The workspace's standing instructions, added to what the AI is told when writing tests. */
  orgNotes?: string;
  makeTrial: typeof makeTrialRunner;
  explore: (o: ExploreOptions) => Promise<string | null>;
  record: (o: RecordOptions) => Promise<string>;
  inbox: () => Inbox;
  /** Where the recorder keeps its temporary files. */
  workDir: string;
  /** Where a failed sign-in leaves a screenshot. */
  debugDir: string;
  browserOpts: () => { chromePath?: string; noSandbox: boolean };
}

export const realEngineParts = { exploreApp, recordFlow, makeTrialRunner };

interface Ids { db: Db; vault: Vault; tenantId: string; applicationId: string }

// ---- cost estimate ---------------------------------------------------------

export interface CompileEstimate {
  toCompile: number;
  upToDate: number;
  /** Typical use, and the most it could use if every case needs all its attempts. */
  typical: { inputTokens: number; outputTokens: number; usd: number | null };
  most: { inputTokens: number; outputTokens: number; usd: number | null };
  model: string;
  hasMap: boolean;
  trial: boolean;
}

/** Dollars per million tokens for models whose price is known. Anything else shows tokens only. */
export function priceFor(model: string): { input: number; output: number } | null {
  return /haiku-4-5/.test(model) ? { input: 1, output: 5 } : null;
}

/** A rough size of the AI work, worked out from the real prompts. Real use differs; it is a guide, not a quote. */
export function estimateCompile(o: {
  app: Application; scenarios: StoredScenario[]; existing: Set<string>; force: boolean; trial: boolean;
  loginLabels: string[]; recordings: Map<string, { steps: string; mustProve: string; loginLabel: string }>; model: string; kind?: TestKind;
}): CompileEstimate {
  const todo = o.scenarios.filter((s) => o.force || !o.existing.has(s.id));
  let promptTokens = 0;
  for (const s of todo) {
    const chars = systemPromptFor(o.kind).length + userPrompt({ appName: o.app.name, baseUrl: o.app.baseUrl, stack: o.app.stack, scenario: s, loginLabels: o.loginLabels, siteMap: o.app.siteMap, notes: o.app.notes, recording: o.recordings.get(s.id) }).length;
    promptTokens += Math.ceil(chars / 3.5);
  }
  const OUT = 700; // tokens of test code per attempt
  const REPAIR_EXTRA = 3000; // the previous code and a page snapshot, added to each repair attempt
  const n = todo.length;
  const use = (attempts: number) => {
    const inputTokens = Math.round(promptTokens * attempts + n * Math.max(0, attempts - 1) * REPAIR_EXTRA);
    const outputTokens = Math.round(n * OUT * attempts);
    const p = priceFor(o.model);
    return { inputTokens, outputTokens, usd: p ? Math.round(((inputTokens * p.input + outputTokens * p.output) / 1_000_000) * 100) / 100 : null };
  };
  return { toCompile: n, upToDate: o.scenarios.length - n, typical: use(o.trial ? 1.8 : 1.2), most: use(3), model: o.model, hasMap: Boolean(o.app.siteMap), trial: o.trial };
}

// ---- compile ---------------------------------------------------------------

export async function planCompile(ids: Ids, e: Engine, opts: { ids?: string[]; force: boolean; trial: boolean; kind?: TestKind; revisionOf?: string }) {
  const reg = new TenantRegistry(ids.db, ids.vault, ids.tenantId);
  const app = await reg.getApplication(ids.applicationId);
  const store = new ScenarioStore(ids.db, ids.tenantId);
  const all = await store.list(app.id);
  let scenarios = selectScenarios(all, opts.ids);
  if (opts.revisionOf) {
    // Write the test for a proposed change; the approved version keeps running meanwhile.
    const c = all.find((x) => x.id === opts.revisionOf);
    const r = c ? await store.pendingRevision(app.id, c.id) : undefined;
    if (!c || !r) throw new Error('There is no change waiting for approval on this case.');
    scenarios = [store.asScenario(c, r)];
    opts.force = true;
  }
  const existing = new Set((await new CompiledTestStore(ids.db, ids.tenantId).currentFor(app.id)).keys());
  const logins = Object.keys(await reg.loadLoginsForRun(app.id));
  const recordings = await new RecordingStore(ids.db, ids.tenantId).all(app.id);
  return { app, scenarios, logins, recordings, estimate: estimateCompile({ app, scenarios, existing, force: opts.force, trial: opts.trial, loginLabels: logins, recordings, model: e.model, kind: opts.kind }) };
}

// Playwright error text carries terminal colour codes; the page cannot show them.
const stripAnsi = (t: string): string => t.replace(/\u001b\[[0-9;]*m/g, '').replace(/\s+/g, ' ').trim();

export async function runCompileJob(ids: Ids, e: Engine, ctx: JobContext, opts: { ids?: string[]; force: boolean; trial: boolean; kind?: 'browser' | 'api' | 'visual'; revisionOf?: string }): Promise<string> {
  const reg = new TenantRegistry(ids.db, ids.vault, ids.tenantId);
  const planOpts = { ...opts };
  const { app, scenarios, recordings } = await planCompile(ids, e, planOpts);
  opts = planOpts;
  const logins = await reg.loadLoginsForRun(app.id);
  const labels = Object.keys(logins);
  if (!labels.length) throw new Error('Save a test login first (Setup tab). Tests sign in with it.');
  const llm = e.makeLlm();
  ctx.note(opts.trial ? 'Opening the browser for trial runs…' : 'Writing tests…');
  const trial = opts.trial
    ? await e.makeTrial({ baseUrl: app.baseUrl, logins, loginRecipe: app.loginRecipe, inbox: e.inbox(), headless: false, ...e.browserOpts() })
    : undefined;
  try {
    const summary = await compileAll({
      store: new CompiledTestStore(ids.db, ids.tenantId),
      applicationId: app.id,
      scenarios,
      force: opts.force,
      // A trial uses one browser, so cases go one after another; without it several can be written at once.
      concurrency: trial ? 1 : 3,
      signal: ctx.signal,
      options: { llm, appName: app.name, baseUrl: app.baseUrl, stack: app.stack, loginLabels: labels, siteMap: app.siteMap, notes: [app.notes, e.orgNotes ? `Standing instructions from the organization:\n${e.orgNotes}` : ''].filter(Boolean).join('\n\n'), recordings, maxAttempts: 3, dryRun: trial?.dryRun, kind: opts.kind ?? 'browser' },
      onProgress: (r, done, total) => {
        ctx.report({ id: r.scenarioId, status: r.result, message: stripAnsi(r.note) });
        ctx.note(`${done} of ${total} cases`);
      },
    });
    const bits = [`${summary.compiled} ready for review`];
    if (summary.needsAttention) bits.push(`${summary.needsAttention} need attention`);
    if (summary.failed) bits.push(`${summary.failed} failed`);
    if (summary.skipped) bits.push(`${summary.skipped} already up to date`);
    return `${bits.join(', ')}. AI used about ${summary.inputTokens.toLocaleString('en-US')} input and ${summary.outputTokens.toLocaleString('en-US')} output tokens.`;
  } finally {
    await trial?.close();
  }
}

// ---- explore ---------------------------------------------------------------

export async function runExploreJob(ids: Ids, e: Engine, ctx: JobContext, opts: { loginLabel: string; maxPages: number }): Promise<string> {
  const reg = new TenantRegistry(ids.db, ids.vault, ids.tenantId);
  const app = await reg.getApplication(ids.applicationId);
  const logins = await reg.loadLoginsForRun(app.id);
  const login = logins[opts.loginLabel];
  if (!login) throw new Error(`There is no saved test login called "${opts.loginLabel}". Save one on the Setup tab first.`);
  ctx.note('Signing in…');
  const map = await e.explore({
    baseUrl: app.baseUrl, login, loginLabel: opts.loginLabel, loginRecipe: app.loginRecipe, maxPages: opts.maxPages,
    onPage: (p) => { ctx.report({ id: p, status: 'visited', message: '' }); ctx.note(`Visited ${p}`); },
    headless: false, debugDir: e.debugDir, ...e.browserOpts(),
  });
  if (!map) throw new Error('Nothing was found after signing in. Check the login and the application’s sign-in settings.');
  await reg.updateApplication(app.id, { siteMap: map });
  return `Saved a map of ${countPages(map)} pages. Tests compiled from now on use it.`;
}

export const countPages = (map: string) => (map ? map.split('\nPAGE ').length : 0);

// ---- record ----------------------------------------------------------------

export interface PendingRecording { caseId: string; steps: string; loginLabel: string; at: number }

/** A recording waits here, in memory only, until the person says what the test must prove. It is never written to disk. */
export class PendingRecordings {
  private readonly items = new Map<string, PendingRecording>();
  constructor(private readonly ttlMs = 60 * 60_000) {}
  private key(t: string, a: string, c: string) { return `${t}|${a}|${c.toLowerCase()}`; }
  put(t: string, a: string, r: PendingRecording) { this.items.set(this.key(t, a, r.caseId), r); }
  get(t: string, a: string, c: string): PendingRecording | undefined {
    const k = this.key(t, a, c);
    const r = this.items.get(k);
    if (r && Date.now() - r.at > this.ttlMs) { this.items.delete(k); return undefined; }
    return r;
  }
  drop(t: string, a: string, c: string) { this.items.delete(this.key(t, a, c)); }
}

export async function runRecordJob(ids: Ids, e: Engine, ctx: JobContext, pending: PendingRecordings, opts: { caseId: string; loginLabel: string }): Promise<string> {
  const reg = new TenantRegistry(ids.db, ids.vault, ids.tenantId);
  const app = await reg.getApplication(ids.applicationId);
  const logins = await reg.loadLoginsForRun(app.id);
  if (!logins[opts.loginLabel]) throw new Error(`There is no saved test login called "${opts.loginLabel}".`);
  ctx.note('Signing in…');
  const raw = await e.record({
    baseUrl: app.baseUrl, logins, loginLabel: opts.loginLabel, loginRecipe: app.loginRecipe, workDir: e.workDir,
    say: (l) => ctx.note(l), signal: ctx.signal, quiet: true, ...e.browserOpts(),
  });
  if (ctx.signal.aborted) return 'Recording cancelled.';
  const steps = extractRecordedSteps(raw, app.baseUrl);
  pending.put(ids.tenantId, app.id, { caseId: opts.caseId, steps, loginLabel: opts.loginLabel, at: Date.now() });
  return `Recorded ${steps.split('\n').length} steps for ${opts.caseId}. Say what the test must prove to save it.`;
}


// ---- repair ----------------------------------------------------------------

/**
 * Looks at a test that stopped working and proposes a fix for a person to approve. It first runs the
 * test again, because a failure may have been temporary, then asks the AI for a version that finds
 * things the way the page does now, and tries that version before offering it. Fixes that would
 * weaken a check, and failures that are the app's fault, are never offered.
 */
export async function runRepairJob(ids: Ids, e: Engine, ctx: JobContext, opts: { caseId: string }): Promise<string> {
  const reg = new TenantRegistry(ids.db, ids.vault, ids.tenantId);
  const app = await reg.getApplication(ids.applicationId);
  const scenario = (await new ScenarioStore(ids.db, ids.tenantId).list(app.id)).find((s) => s.id === opts.caseId);
  if (!scenario) throw new Error('Case not found.');
  const current = (await new CompiledTestStore(ids.db, ids.tenantId).currentFor(app.id)).get(scenario.id);
  if (!current) throw new Error('This case has no test to repair. Write one first.');
  if (current.kind !== 'browser') throw new Error(`Repair suggestions work on browser tests. This is ${current.kind === 'api' ? 'an API' : 'a visual'} test.`);
  const logins = await reg.loadLoginsForRun(app.id);
  if (!Object.keys(logins).length) throw new Error('Save a test login first (Setup tab).');

  const last = (await ids.db.query(
    `SELECT rr.message, rr.status FROM run_results rr JOIN runs r ON r.id = rr.run_id
      WHERE rr.tenant_id = $1 AND r.application_id = $2 AND rr.scenario_external_id = $3 AND rr.status <> 'not_run'
      ORDER BY rr.created_at DESC LIMIT 1`,
    [ids.tenantId, app.id, scenario.id],
  )).rows[0] as { message: string; status: string } | undefined;
  const earlier = last && last.status === 'fail' ? stripAnsi(last.message) : '';
  const healed = last && last.status === 'pass' && /healed/i.test(last.message) ? stripAnsi(last.message) : '';
  const first = classifyFailure(earlier);
  if (first === 'app_error' || first === 'assertion') return NOT_REPAIRABLE[first];

  ctx.note('Opening the browser to run the test again…');
  const trial = await e.makeTrial({ baseUrl: app.baseUrl, logins, loginRecipe: app.loginRecipe, inbox: e.inbox(), headless: false, ...e.browserOpts() });
  try {
    const again = await trial.dryRun(current.code, scenario);
    if (again.ok && !healed) {
      ctx.report({ id: scenario.id, status: 'no_change', message: '' });
      return 'The test passed when I ran it again just now, so there is nothing to repair. The earlier failure may have been temporary.';
    }
    const failure = again.ok ? healed : stripAnsi(again.error ?? earlier);
    const kind = again.ok ? 'locator' : classifyFailure(failure);
    if (kind === 'app_error' || kind === 'assertion') return NOT_REPAIRABLE[kind];

    const llm = e.makeLlm();
    const opts2 = { allowNeedsReview: wantsHumanJudgement(`${scenario.steps} ${scenario.expected}`), requireLogin: !isPublicCase(`${scenario.steps} ${scenario.expected}`), requireSecondCompany: needsSecondCompany(`${scenario.steps} ${scenario.expected}`) };
    let snapshot = again.snapshot;
    let problem = failure;
    let previous: { code: string; problem: string } | undefined;
    let inTok = 0, outTok = 0, lastGood: { code: string; verified: boolean; attempts: number; why: string } | undefined;
    for (let attempt = 1; attempt <= 3 && !ctx.signal.aborted; attempt++) {
      ctx.note(`Asking the AI for a fix (attempt ${attempt} of 3)…`);
      const res = await llm.complete({ system: SYSTEM_PROMPT, messages: [{ role: 'user', content: repairRequest({ scenario, code: current.code, failure: problem, snapshot, siteMap: app.siteMap, previous }) }], maxTokens: 2000 });
      inTok += res.inputTokens; outTok += res.outputTokens;
      const text = res.text.trim();
      const bug = /^APP_PROBLEM:\s*(.*)/i.exec(text);
      if (bug) return `The AI thinks the app is at fault, not the test: ${bug[1]!.slice(0, 300)} I did not change the test.`;
      const code = extractCode(text);
      const check = validateTestCode(code, opts2);
      const lost = check.ok ? weakened(current.code, code) : [];
      if (!check.ok || lost.length) {
        problem = !check.ok ? check.errors.join(' ') : `The change is not allowed: ${lost.join('; ')}. Keep every check.`;
        previous = { code, problem };
        continue;
      }
      const dry = await trial.dryRun(code, scenario);
      if (dry.ok) {
        lastGood = { code, verified: true, attempts: attempt, why: 'The new version passed a live trial run.' };
        break;
      }
      lastGood = { code, verified: false, attempts: attempt, why: `The new version still failed its trial run: ${stripAnsi(dry.error ?? '').slice(0, 300)}` };
      problem = stripAnsi(dry.error ?? 'The trial run failed.');
      snapshot = dry.snapshot ?? snapshot;
      previous = { code, problem };
    }
    if (ctx.signal.aborted) return 'Cancelled. Nothing was changed.';
    const tokens = ` AI used about ${inTok.toLocaleString('en-US')} input and ${outTok.toLocaleString('en-US')} output tokens.`;
    if (!lastGood) return `I could not produce a safe fix.${tokens}`;
    if (code_same(lastGood.code, current.code)) return `The AI sent back the same code, so there is nothing to suggest.${tokens}`;
    await new RepairStore(ids.db, ids.tenantId).create(app.id, { scenarioId: scenario.id, sourceHash: current.sourceHash, oldCode: current.code, newCode: lastGood.code, failure: failure, verified: lastGood.verified, model: llm.model, attempts: lastGood.attempts, note: lastGood.why });
    ctx.report({ id: scenario.id, status: 'suggested', message: lastGood.why });
    return `${lastGood.verified ? 'A fix is ready for you to read and approve.' : 'A possible fix is ready, but it did not pass its trial, so read it carefully.'}${tokens}`;
  } finally {
    await trial.close();
  }
}

const code_same = (a: string, b: string) => a.replace(/\s+/g, '') === b.replace(/\s+/g, '');
