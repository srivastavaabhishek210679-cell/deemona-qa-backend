import { describe, expect, it } from 'vitest';
import {
  Orchestrator,
  PlanError,
  validatePlan,
  type ExecResult,
  type Executor,
  type ResultSink,
  type ScenarioResult,
  type ScenarioSpec,
} from '../src/orchestrator/orchestrator.js';

const spec = (id: string, dependsOn: string[] = [], extra: Partial<ScenarioSpec> = {}): ScenarioSpec => ({
  id,
  title: `Case ${id}`,
  dependsOn,
  ...extra,
});

class MemorySink implements ResultSink {
  records: ScenarioResult[] = [];
  async record(r: ScenarioResult) {
    this.records.push(r);
  }
}

const executorFrom = (fn: (s: ScenarioSpec, signal: AbortSignal) => Promise<ExecResult>): Executor => ({
  execute: fn,
});

const pass = async (): Promise<ExecResult> => ({ status: 'pass' });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('validatePlan', () => {
  it('accepts a valid plan', () => {
    expect(() => validatePlan([spec('A'), spec('B', ['A'])])).not.toThrow();
  });
  it('reports unknown dependencies, duplicates and self-dependency together', () => {
    expect(() => validatePlan([spec('A', ['Z']), spec('A'), spec('B', ['B'])])).toThrow(PlanError);
    try {
      validatePlan([spec('A', ['Z']), spec('A'), spec('B', ['B'])]);
    } catch (e: any) {
      expect(e.message).toContain('unknown scenario Z');
      expect(e.message).toContain('Duplicate scenario id A');
      expect(e.message).toContain('depends on itself');
    }
  });
  it('detects cycles', () => {
    expect(() => validatePlan([spec('A', ['B']), spec('B', ['A'])])).toThrow(/Circular/);
  });
});

describe('Orchestrator', () => {
  it('runs dependencies before dependents', async () => {
    const order: string[] = [];
    const sink = new MemorySink();
    const o = new Orchestrator(
      executorFrom(async (s) => {
        await sleep(s.id === 'A' ? 30 : 1);
        order.push(s.id);
        return { status: 'pass' };
      }),
      sink,
      { concurrency: 4 },
    );
    const summary = await o.run([spec('B', ['A']), spec('A'), spec('C', ['B'])]);
    expect(order).toEqual(['A', 'B', 'C']);
    expect(summary.counts.pass).toBe(3);
    expect(sink.records).toHaveLength(3);
  });

  it('blocks everything downstream of a failure, with the reason', async () => {
    const o = new Orchestrator(
      executorFrom(async (s) => (s.id === 'A' ? { status: 'fail', message: 'boom' } : { status: 'pass' })),
      new MemorySink(),
    );
    const s = await o.run([spec('A'), spec('B', ['A']), spec('C', ['B']), spec('D')]);
    const by = Object.fromEntries(s.results.map((r) => [r.scenarioId, r]));
    expect(by.A!.status).toBe('fail');
    expect(by.B!.status).toBe('blocked');
    expect(by.B!.message).toContain('A did not pass');
    expect(by.C!.status).toBe('blocked');
    expect(by.D!.status).toBe('pass');
    expect(s.passRate).toBeCloseTo(1 / 4);
  });

  it('does not block dependents when a case needs review', async () => {
    const o = new Orchestrator(
      executorFrom(async (s) => (s.id === 'A' ? { status: 'needs_review', message: 'as designed' } : { status: 'pass' })),
      new MemorySink(),
    );
    const s = await o.run([spec('A'), spec('B', ['A'])]);
    expect(s.counts).toMatchObject({ needs_review: 1, pass: 1, blocked: 0 });
  });

  it('records skipped scenarios as Not run and blocks what depends on them', async () => {
    const o = new Orchestrator(executorFrom(pass), new MemorySink());
    const s = await o.run([spec('A', [], { skipReason: 'No Zoho test account' }), spec('B', ['A'])]);
    expect(s.results.find((r) => r.scenarioId === 'A')).toMatchObject({ status: 'not_run', message: 'No Zoho test account' });
    expect(s.results.find((r) => r.scenarioId === 'B')!.status).toBe('blocked');
  });

  it('turns thrown errors into failures instead of crashing the run', async () => {
    const o = new Orchestrator(
      executorFrom(async (s) => {
        if (s.id === 'A') throw new Error('browser crashed');
        return { status: 'pass' };
      }),
      new MemorySink(),
    );
    const s = await o.run([spec('A'), spec('B')]);
    expect(s.results.find((r) => r.scenarioId === 'A')).toMatchObject({ status: 'fail', message: 'browser crashed' });
    expect(s.results.find((r) => r.scenarioId === 'B')!.status).toBe('pass');
  });

  it('fails a scenario that exceeds its timeout and aborts its signal', async () => {
    let aborted = false;
    const o = new Orchestrator(
      executorFrom(async (_s, signal) => {
        signal.addEventListener('abort', () => (aborted = true));
        await sleep(300);
        return { status: 'pass' };
      }),
      new MemorySink(),
      { scenarioTimeoutMs: 40 },
    );
    const s = await o.run([spec('A')]);
    expect(s.results[0]).toMatchObject({ status: 'fail' });
    expect(s.results[0]!.message).toContain('Timed out');
    expect(aborted).toBe(true);
  });

  it('never exceeds the concurrency limit', async () => {
    let active = 0;
    let peak = 0;
    const o = new Orchestrator(
      executorFrom(async () => {
        active++;
        peak = Math.max(peak, active);
        await sleep(15);
        active--;
        return { status: 'pass' };
      }),
      new MemorySink(),
      { concurrency: 3 },
    );
    await o.run(Array.from({ length: 12 }, (_, i) => spec(`S${i}`)));
    expect(peak).toBe(3);
  });

  it('marks unstarted scenarios Not run when cancelled', async () => {
    const controller = new AbortController();
    const o = new Orchestrator(
      executorFrom(async (s) => {
        if (s.id === 'S0') controller.abort();
        await sleep(5);
        return { status: 'pass' };
      }),
      new MemorySink(),
      { concurrency: 1 },
    );
    const s = await o.run(Array.from({ length: 5 }, (_, i) => spec(`S${i}`)), controller.signal);
    expect(s.cancelled).toBe(true);
    expect(s.counts.pass).toBe(1);
    expect(s.counts.not_run).toBe(4);
    expect(s.results.find((r) => r.status === 'not_run')!.message).toContain('cancelled');
  });

  it('stops starting new scenarios while paused and continues on resume', async () => {
    const started: string[] = [];
    const o = new Orchestrator(
      executorFrom(async (s) => {
        started.push(s.id);
        await sleep(10);
        return { status: 'pass' };
      }),
      new MemorySink(),
      { concurrency: 1 },
    );
    o.pause();
    const done = o.run([spec('A'), spec('B'), spec('C')]);
    await sleep(60);
    expect(started).toEqual([]);
    expect(o.isPaused).toBe(true);
    o.resume();
    const s = await done;
    expect(started).toEqual(['A', 'B', 'C']);
    expect(s.counts.pass).toBe(3);
  });

  it('rejects an invalid plan before running anything', async () => {
    let ran = false;
    const o = new Orchestrator(executorFrom(async () => ((ran = true), { status: 'pass' as const })), new MemorySink());
    await expect(o.run([spec('A', ['B']), spec('B', ['A'])])).rejects.toBeInstanceOf(PlanError);
    expect(ran).toBe(false);
  });
});
