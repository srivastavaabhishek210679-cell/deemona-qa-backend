/**
 * Deterministic run orchestrator.
 *
 * Plain code, no AI: it orders scenarios by their dependencies, runs
 * independent ones in parallel, marks anything that depends on a failure as
 * Blocked, and records one result per scenario. The same input always gives
 * the same plan, which is what makes it safe to use as a release gate.
 */

export type ResultStatus = 'pass' | 'fail' | 'blocked' | 'not_run' | 'needs_review';
export type Severity = 'S1' | 'S2' | 'S3' | 'S4';

export interface ScenarioSpec {
  id: string; // e.g. "AR-05"
  title: string;
  dependsOn: string[];
  /** If set, the scenario is skipped on purpose and recorded as Not run with this reason. */
  skipReason?: string;
  severityOnFail?: Severity;
  /** Runs only while nothing else is running, and nothing else starts until it ends. For cases that change shared data. */
  exclusive?: boolean;
}

export interface EvidenceItem {
  kind: 'screenshot' | 'trace' | 'console' | 'network' | 'note' | 'video';
  path?: string;
  detail?: string;
}

/** One step a test reported with step('...', async () => {...}). */
export interface StepResult {
  title: string;
  status: 'pass' | 'fail' | 'not_run';
  ms: number;
  error?: string;
}

export interface ExecResult {
  status: 'pass' | 'fail' | 'needs_review';
  message?: string;
  evidence?: EvidenceItem[];
  steps?: StepResult[];
}

export interface Executor {
  execute(spec: ScenarioSpec, signal: AbortSignal): Promise<ExecResult>;
}

export interface ScenarioResult {
  scenarioId: string;
  title: string;
  status: ResultStatus;
  severity?: Severity;
  message: string;
  durationMs: number;
  evidence: EvidenceItem[];
  steps?: StepResult[];
}

export interface ResultSink {
  record(result: ScenarioResult): Promise<void>;
}

export interface RunSummary {
  total: number;
  counts: Record<ResultStatus, number>;
  /** pass / (pass + fail + blocked). Not-run and needs-review cases are left out. */
  passRate: number;
  durationMs: number;
  cancelled: boolean;
  results: ScenarioResult[];
}

export interface OrchestratorOptions {
  concurrency?: number;
  scenarioTimeoutMs?: number;
}

export class PlanError extends Error {}

/** Checks the scenario set and returns it unchanged, or throws with every problem found. */
export function validatePlan(specs: ScenarioSpec[]): void {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const s of specs) {
    if (ids.has(s.id)) problems.push(`Duplicate scenario id ${s.id}.`);
    ids.add(s.id);
  }
  for (const s of specs) {
    for (const d of s.dependsOn) {
      if (d === s.id) problems.push(`${s.id} depends on itself.`);
      else if (!ids.has(d)) problems.push(`${s.id} depends on unknown scenario ${d}.`);
    }
  }
  if (problems.length === 0) {
    // Cycle check (Kahn's algorithm).
    const indeg = new Map(specs.map((s) => [s.id, s.dependsOn.length]));
    const dependents = new Map<string, string[]>();
    for (const s of specs) for (const d of s.dependsOn) dependents.set(d, [...(dependents.get(d) ?? []), s.id]);
    const queue = [...indeg].filter(([, n]) => n === 0).map(([id]) => id);
    let seen = 0;
    while (queue.length) {
      const id = queue.shift()!;
      seen++;
      for (const nxt of dependents.get(id) ?? []) {
        const n = indeg.get(nxt)! - 1;
        indeg.set(nxt, n);
        if (n === 0) queue.push(nxt);
      }
    }
    if (seen !== specs.length) {
      const stuck = [...indeg].filter(([, n]) => n > 0).map(([id]) => id);
      problems.push(`Circular dependency involving: ${stuck.join(', ')}.`);
    }
  }
  if (problems.length) throw new PlanError(problems.join(' '));
}

const BAD_DEPENDENCY: ResultStatus[] = ['fail', 'blocked', 'not_run'];

export class Orchestrator {
  private readonly concurrency: number;
  private readonly timeoutMs: number;
  private pauseGate: Promise<void> | null = null;
  private releasePause: (() => void) | null = null;

  constructor(
    private readonly executor: Executor,
    private readonly sink: ResultSink,
    opts: OrchestratorOptions = {},
  ) {
    this.concurrency = Math.max(1, opts.concurrency ?? 4);
    this.timeoutMs = opts.scenarioTimeoutMs ?? 120_000;
  }

  /** Stops starting new scenarios. Ones already running finish normally. */
  pause(): void {
    if (this.pauseGate) return;
    this.pauseGate = new Promise<void>((resolve) => (this.releasePause = resolve));
  }

  resume(): void {
    this.releasePause?.();
    this.pauseGate = null;
    this.releasePause = null;
  }

  get isPaused(): boolean {
    return this.pauseGate !== null;
  }

  async run(specs: ScenarioSpec[], signal: AbortSignal = new AbortController().signal): Promise<RunSummary> {
    validatePlan(specs);
    const started = Date.now();
    const byId = new Map(specs.map((s) => [s.id, s]));
    const status = new Map<string, ResultStatus>();
    const results: ScenarioResult[] = [];
    const pending = new Set(specs.map((s) => s.id));
    const running = new Map<string, Promise<void>>();
    // Keep the original document order when several scenarios are ready.
    const order = new Map(specs.map((s, i) => [s.id, i]));

    const finish = async (r: ScenarioResult) => {
      status.set(r.scenarioId, r.status);
      results.push(r);
      await this.sink.record(r);
    };

    const settleWithoutRunning = async (spec: ScenarioSpec, st: ResultStatus, message: string) => {
      pending.delete(spec.id);
      await finish({ scenarioId: spec.id, title: spec.title, status: st, message, durationMs: 0, evidence: [] });
    };

    while (pending.size > 0 || running.size > 0) {
      if (this.pauseGate && !signal.aborted) await this.pauseGate;

      if (signal.aborted) {
        for (const id of [...pending].sort((a, b) => order.get(a)! - order.get(b)!)) {
          await settleWithoutRunning(byId.get(id)!, 'not_run', 'Run was cancelled before this scenario started.');
        }
        if (running.size) await Promise.all(running.values());
        break;
      }

      // Settle everything whose outcome is already decided without running it.
      let progressed = true;
      while (progressed) {
        progressed = false;
        for (const id of [...pending].sort((a, b) => order.get(a)! - order.get(b)!)) {
          const spec = byId.get(id)!;
          if (spec.skipReason) {
            await settleWithoutRunning(spec, 'not_run', spec.skipReason);
            progressed = true;
            continue;
          }
          const depStates = spec.dependsOn.map((d) => [d, status.get(d)] as const);
          const bad = depStates.find(([, st]) => st && BAD_DEPENDENCY.includes(st));
          if (bad) {
            await settleWithoutRunning(spec, 'blocked', `Blocked because ${bad[0]} did not pass (${bad[1]}).`);
            progressed = true;
          }
        }
      }

      // Start whatever is ready, up to the concurrency limit.
      const ready = [...pending]
        .filter((id) => !running.has(id))
        .filter((id) => byId.get(id)!.dependsOn.every((d) => status.has(d)))
        .sort((a, b) => order.get(a)! - order.get(b)!);

      const launch = (id: string) => {
        pending.delete(id);
        const spec = byId.get(id)!;
        const p = this.runOne(spec, signal)
          .then((r) => finish(r))
          .finally(() => running.delete(id));
        running.set(id, p);
      };
      // Cases that change shared data wait until nothing else is running, then run one at a time. Everything
      // else shares the browsers up to the concurrency limit, and goes first.
      const exclusiveRunning = [...running.keys()].some((rid) => byId.get(rid)!.exclusive);
      if (!exclusiveRunning && !this.pauseGate) {
        const shared = ready.filter((id) => !byId.get(id)!.exclusive);
        for (const id of shared) {
          if (running.size >= this.concurrency) break;
          launch(id);
        }
        const alone = ready.find((id) => byId.get(id)!.exclusive);
        if (alone && shared.length === 0 && running.size === 0) launch(alone);
      }

      if (running.size > 0) {
        await Promise.race(running.values());
      } else if (pending.size > 0 && !this.pauseGate) {
        // Nothing running and nothing ready cannot happen after validatePlan, but never spin.
        throw new PlanError('Scheduler stalled; check scenario dependencies.');
      }
    }

    const counts: Record<ResultStatus, number> = { pass: 0, fail: 0, blocked: 0, not_run: 0, needs_review: 0 };
    for (const r of results) counts[r.status]++;
    const denom = counts.pass + counts.fail + counts.blocked;
    return {
      total: results.length,
      counts,
      passRate: denom === 0 ? 0 : counts.pass / denom,
      durationMs: Date.now() - started,
      cancelled: signal.aborted,
      results,
    };
  }

  private async runOne(spec: ScenarioSpec, runSignal: AbortSignal): Promise<ScenarioResult> {
    const t0 = Date.now();
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    runSignal.addEventListener('abort', onAbort, { once: true });
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`Timed out after ${this.timeoutMs} ms.`));
        }, this.timeoutMs);
      });
      const res = await Promise.race([this.executor.execute(spec, controller.signal), timeout]);
      return {
        scenarioId: spec.id,
        title: spec.title,
        status: res.status,
        severity: res.status === 'fail' ? spec.severityOnFail : undefined,
        message: res.message ?? '',
        durationMs: Date.now() - t0,
        evidence: res.evidence ?? [],
        steps: res.steps,
      };
    } catch (err) {
      return {
        scenarioId: spec.id,
        title: spec.title,
        status: 'fail',
        severity: spec.severityOnFail,
        message: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - t0,
        evidence: [],
      };
    } finally {
      if (timer) clearTimeout(timer);
      runSignal.removeEventListener('abort', onAbort);
    }
  }
}
