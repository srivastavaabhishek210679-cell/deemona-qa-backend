import type { StoredScenario } from '../scenarios/store.js';
import type { LlmClient, LlmMessage } from './llm.js';
import { repairPrompt, systemPromptFor, userPrompt, type TestKind } from './prompt.js';
import { CompiledTestStore } from './store.js';
import { extractCode, isPublicCase, needsSecondCompany, validateTestCode, wantsHumanJudgement } from './validate.js';

export interface DryRunOutcome {
  ok: boolean;
  /** Why it failed, in words the model can act on. */
  error?: string;
  /** Accessibility snapshot of the page when it failed. */
  snapshot?: string;
}

export interface CompileOptions {
  llm: LlmClient;
  appName: string;
  baseUrl: string;
  stack?: string;
  loginLabels: string[];
  siteMap?: string;
  notes?: string;
  /** Steps recorded by a person, keyed by case ID. */
  recordings?: Map<string, { steps: string; mustProve: string; loginLabel: string }>;
  maxAttempts?: number;
  /** Browser steps (default), direct API calls, or a screenshot comparison. */
  kind?: TestKind;
  /** Runs the code once against the real app and reports how it went. Optional. */
  dryRun?: (code: string, scenario: StoredScenario) => Promise<DryRunOutcome>;
}

export interface CompileOutcome {
  scenarioId: string;
  /** compiled = passed every check; needs_attention = saved, but a person must look (see note). */
  result: 'compiled' | 'needs_attention' | 'failed';
  code?: string;
  attempts: number;
  note: string;
  inputTokens: number;
  outputTokens: number;
}

export async function compileScenario(scenario: StoredScenario, o: CompileOptions): Promise<CompileOutcome> {
  const maxAttempts = o.maxAttempts ?? 3;
  const messages: LlmMessage[] = [
    {
      role: 'user',
      content: userPrompt({ appName: o.appName, baseUrl: o.baseUrl, stack: o.stack, scenario, loginLabels: o.loginLabels, siteMap: o.siteMap, notes: o.notes, recording: o.recordings?.get(scenario.id) }),
    },
  ];
  let inputTokens = 0;
  let outputTokens = 0;
  let lastCode: string | undefined;
  let lastProblem = '';
  let staticallyValid = false;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await o.llm.complete({ system: systemPromptFor(o.kind), messages, maxTokens: 2000 });
    inputTokens += res.inputTokens;
    outputTokens += res.outputTokens;
    const code = extractCode(res.text);
    lastCode = code;

    const check = validateTestCode(code, { kind: o.kind ?? 'browser', allowNeedsReview: wantsHumanJudgement(`${scenario.steps} ${scenario.expected}`), requireLogin: !isPublicCase(`${scenario.steps} ${scenario.expected}`), requireSecondCompany: needsSecondCompany(`${scenario.steps} ${scenario.expected}`) });
    if (!check.ok) {
      staticallyValid = false;
      lastProblem = check.errors.join(' ');
      messages.push({ role: 'assistant', content: res.text }, { role: 'user', content: repairPrompt(code, lastProblem) });
      continue;
    }
    staticallyValid = true;

    if (!o.dryRun) {
      return { scenarioId: scenario.id, result: 'compiled', code, attempts: attempt, note: '', inputTokens, outputTokens };
    }
    const dry = await o.dryRun(code, scenario);
    if (dry.ok) {
      return { scenarioId: scenario.id, result: 'compiled', code, attempts: attempt, note: 'Passed a live trial run.', inputTokens, outputTokens };
    }
    lastProblem = dry.error ?? 'The trial run failed.';
    messages.push({ role: 'assistant', content: res.text }, { role: 'user', content: repairPrompt(code, lastProblem, dry.snapshot) });
  }

  // Out of attempts. Valid-but-failing code is still worth a person's look: the app may really be broken.
  if (staticallyValid && lastCode) {
    return {
      scenarioId: scenario.id,
      result: 'needs_attention',
      code: lastCode,
      attempts: maxAttempts,
      note: `Trial run still failing after ${maxAttempts} attempts: ${lastProblem}`.slice(0, 600),
      inputTokens,
      outputTokens,
    };
  }
  return {
    scenarioId: scenario.id,
    result: 'failed',
    attempts: maxAttempts,
    note: `Could not produce valid test code after ${maxAttempts} attempts: ${lastProblem}`.slice(0, 600),
    inputTokens,
    outputTokens,
  };
}

export interface CompileAllSummary {
  compiled: number;
  needsAttention: number;
  failed: number;
  skipped: number;
  inputTokens: number;
  outputTokens: number;
  outcomes: CompileOutcome[];
}

/** Compiles every scenario that has no up-to-date compiled test. Saved tests await human approval. */
export async function compileAll(args: {
  store: CompiledTestStore;
  applicationId: string;
  scenarios: StoredScenario[];
  options: CompileOptions;
  force?: boolean;
  concurrency?: number;
  onProgress?: (o: CompileOutcome, done: number, total: number) => void;
  signal?: AbortSignal;
}): Promise<CompileAllSummary> {
  const existing = await args.store.currentFor(args.applicationId);
  const todo = args.scenarios.filter((s) => args.force || !existing.has(s.id));
  const summary: CompileAllSummary = {
    compiled: 0, needsAttention: 0, failed: 0, skipped: args.scenarios.length - todo.length,
    inputTokens: 0, outputTokens: 0, outcomes: [],
  };
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < todo.length && !args.signal?.aborted) {
      const s = todo[next++]!;
      let outcome: CompileOutcome;
      try {
        outcome = await compileScenario(s, args.options);
      } catch (e) {
        outcome = {
          scenarioId: s.id, result: 'failed', attempts: 0, inputTokens: 0, outputTokens: 0,
          note: `AI request failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 600),
        };
      }
      if (outcome.code) {
        await args.store.save(args.applicationId, {
          scenarioId: s.id, sourceHash: s.sourceHash, code: outcome.code,
          model: args.options.llm.model, attempts: outcome.attempts, note: outcome.note, kind: args.options.kind ?? 'browser',
        });
      }
      summary.inputTokens += outcome.inputTokens;
      summary.outputTokens += outcome.outputTokens;
      if (outcome.result === 'compiled') summary.compiled++;
      else if (outcome.result === 'needs_attention') summary.needsAttention++;
      else summary.failed++;
      summary.outcomes.push(outcome);
      args.onProgress?.(outcome, ++done, todo.length);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, args.concurrency ?? 3) }, worker));
  return summary;
}
