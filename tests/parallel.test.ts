import { describe, expect, it } from 'vitest';
import { Orchestrator, type ExecResult, type Executor, type ResultSink, type ScenarioResult, type ScenarioSpec } from '../src/orchestrator/orchestrator.js';
import { RunManager, QueueFullError, type StartRun } from '../src/run/manager.js';
import { isExclusiveCase } from '../src/run/parallel.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const spec = (id: string, extra: Partial<ScenarioSpec> = {}): ScenarioSpec => ({ id, title: id, dependsOn: [], ...extra });
class Sink implements ResultSink {
  results: ScenarioResult[] = [];
  async record(r: ScenarioResult) { this.results.push(r); }
}

describe('which cases may share a browser', () => {
  it('treats reading pages as safe to run together', () => {
    const code = `await login('A-owner'); await page.goto('/invoices'); await expect(page.getByRole('heading', { name: 'Invoices' })).toBeVisible();`;
    expect(isExclusiveCase('Open the invoice list', 'The list shows', code)).toBe(false);
  });
  it('treats a button that saves or creates as changing data', () => {
    expect(isExclusiveCase('', '', `await page.getByRole('button', { name: /save/i }).click();`)).toBe(true);
    expect(isExclusiveCase('', '', `await page.getByText('Create invoice').click();`)).toBe(true);
    expect(isExclusiveCase('', '', `await page.locator('button.primary', { hasText: 'Delete' }).first().click();`)).toBe(true);
  });
  it('treats requests that are not reads as changing data', () => {
    expect(isExclusiveCase('', '', `const r = await request.post('/api/invoices', { data: {} });`)).toBe(true);
    expect(isExclusiveCase('', '', `await request.get('/api/health');`)).toBe(false);
  });
  it('does not count a button that is only checked, not clicked', () => {
    expect(isExclusiveCase('The Create button is visible', '', `await expect(page.getByRole('button', { name: 'Create invoice' })).toBeVisible();`)).toBe(false);
  });
  it('uses the wording when there is no code yet', () => {
    expect(isExclusiveCase('Create a new customer and save it', '', '')).toBe(true);
    expect(isExclusiveCase('Open the dashboard', 'Totals appear', '')).toBe(false);
  });
});

describe('running cases together', () => {
  it('keeps cases that change data away from everything else, and runs them one at a time', async () => {
    let active = 0;
    let peak = 0;
    let peakWhileExclusive = 0;
    const exclusive = new Set(['W1', 'W2']);
    const executor: Executor = {
      async execute(s): Promise<ExecResult> {
        active++;
        peak = Math.max(peak, active);
        if (exclusive.has(s.id)) peakWhileExclusive = Math.max(peakWhileExclusive, active);
        await sleep(20);
        active--;
        return { status: 'pass' };
      },
    };
    const sink = new Sink();
    const o = new Orchestrator(executor, sink, { concurrency: 3 });
    const specs = [spec('W1', { exclusive: true }), spec('R1'), spec('R2'), spec('W2', { exclusive: true }), spec('R3'), spec('R4')];
    const summary = await o.run(specs);
    expect(summary.counts.pass).toBe(6);
    expect(peak).toBe(3);
    expect(peakWhileExclusive).toBe(1);
    // The shared cases go first, the data-changing ones afterwards, in document order.
    expect(sink.results.map((r) => r.scenarioId).slice(-2).sort()).toEqual(['W1', 'W2']);
  });

  it('still blocks a case whose prerequisite failed, in parallel', async () => {
    const executor: Executor = { execute: async (s) => (s.id === 'A' ? { status: 'fail', message: 'no' } : { status: 'pass' }) };
    const o = new Orchestrator(executor, new Sink(), { concurrency: 3 });
    const s = await o.run([spec('A', { exclusive: true }), spec('B', { dependsOn: ['A'] }), spec('C')]);
    expect(s.results.find((r) => r.scenarioId === 'B')!.status).toBe('blocked');
    expect(s.results.find((r) => r.scenarioId === 'C')!.status).toBe('pass');
  });

  it('with one browser nothing changes order', async () => {
    const order: string[] = [];
    const o = new Orchestrator({ execute: async (s) => (order.push(s.id), { status: 'pass' as const }) }, new Sink(), { concurrency: 1 });
    await o.run([spec('X'), spec('Y'), spec('Z')]);
    expect(order).toEqual(['X', 'Y', 'Z']);
  });
});

describe('the run queue', () => {
  const outcome = (runId: string) => ({ runId, summary: {} as never, seedLog: [], ignoredDependencies: [], parallel: { workers: 1, alone: [] } });
  const input = (tenant: string, app: string) => ({ tenantId: tenant, applicationId: app, applicationName: app, total: 1, headless: false });

  it('runs one at a time and starts the next in line when one ends', async () => {
    const releases: (() => void)[] = [];
    const startedApps: string[] = [];
    const startRun: StartRun = (req) => new Promise((resolve) => {
      startedApps.push(req.applicationId);
      releases.push(() => resolve(outcome(req.applicationId)));
    });
    const m = new RunManager(startRun);
    const a = m.enqueue(input('t1', 'A'));
    const b = m.enqueue(input('t1', 'B'));
    const c = m.enqueue(input('t2', 'C'));
    expect([a.state, b.state, c.state]).toEqual(['running', 'queued', 'queued']);
    expect(m.queuedFor('t1').map((r) => r.applicationId)).toEqual(['B']);
    expect(m.hasRunFor('t1', 'B')).toBe(true);
    releases[0]!();
    await sleep(10);
    expect(a.state).toBe('finished');
    expect(b.state).toBe('running');
    expect(startedApps).toEqual(['A', 'B']);
    releases[1]!();
    await sleep(10);
    expect(c.state).toBe('running');
    releases[2]!();
    await sleep(10);
    expect(c.state).toBe('finished');
    expect(m.isRunning).toBe(false);
  });

  it('lets a person remove a waiting run, but only their own', async () => {
    const m = new RunManager(() => new Promise(() => undefined));
    m.enqueue(input('t1', 'A'));
    const b = m.enqueue(input('t1', 'B'));
    expect(m.removeQueued('t2', b.id)).toBe(false);
    expect(m.removeQueued('t1', b.id)).toBe(true);
    expect(b.state).toBe('cancelled');
    expect(m.queuedFor('t1')).toEqual([]);
  });

  it('marks a run failed when the runner throws, and carries on with the next', async () => {
    let n = 0;
    const m = new RunManager(async (req) => {
      if (n++ === 0) throw new Error('Chrome would not start');
      return outcome(req.applicationId);
    });
    const a = m.enqueue(input('t1', 'A'));
    const b = m.enqueue(input('t1', 'B'));
    await sleep(20);
    expect(a.state).toBe('failed');
    expect(a.error).toContain('Chrome');
    expect(b.state).toBe('finished');
  });

  it('refuses more than the allowed number waiting', () => {
    const m = new RunManager(() => new Promise(() => undefined), { maxQueuePerTenant: 2 });
    m.enqueue(input('t1', 'A'));
    m.enqueue(input('t1', 'B'));
    m.enqueue(input('t1', 'C'));
    expect(() => m.enqueue(input('t1', 'D'))).toThrow(QueueFullError);
  });

  it('tells a hook when a run ends', async () => {
    const seen: string[] = [];
    const m = new RunManager(async (req) => outcome(req.applicationId), { onFinished: (r) => void seen.push(`${r.applicationId}:${r.state}`) });
    m.enqueue(input('t1', 'A'));
    await sleep(20);
    expect(seen).toEqual(['A:finished']);
  });
});
