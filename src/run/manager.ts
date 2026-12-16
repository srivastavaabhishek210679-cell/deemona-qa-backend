import type { RunMeta } from '../orchestrator/runStore.js';
import type { ScenarioResult } from '../orchestrator/orchestrator.js';
import type { RunOutcome } from './pipeline.js';

/** What the manager asks the engine to run. The command line supplies the real runner. */
export type StartRun = (req: {
  tenantId: string;
  applicationId: string;
  ids?: string[];
  sections?: string[];
  headless: boolean;
  /** Browsers at once. */
  concurrency?: number;
  trigger?: string;
  meta?: RunMeta;
  signal: AbortSignal;
  onResult: (r: ScenarioResult) => void;
}) => Promise<RunOutcome>;

export type RunState = 'queued' | 'running' | 'finished' | 'failed' | 'cancelled';

/** What a slot in the line is doing: a test run, or one of the engine jobs that also needs the browser or the AI. */
export type JobKind = 'run' | 'compile' | 'explore' | 'record' | 'repair';

/** What a job's work function can report while it goes. */
export interface JobContext {
  signal: AbortSignal;
  /** One more item finished (a case compiled, for example). */
  report(item: { id: string; status: string; message: string }): void;
  /** A short line about what it is doing now. */
  note(text: string): void;
}

export interface ManagedRun {
  id: string;
  kind: JobKind;
  /** For jobs: what is happening now, and the line shown when it ends. */
  note?: string;
  summary?: string;
  /** For a recording: the case being recorded. */
  caseId?: string;
  work?: (ctx: JobContext) => Promise<string>;
  tenantId: string;
  applicationId: string;
  applicationName: string;
  /** Where the run came from: a person clicking Run, or a schedule. */
  trigger: 'dashboard' | 'schedule';
  /** The schedule's name, for runs that came from one. */
  scheduleName?: string;
  scheduleId?: string;
  queuedAt: string;
  startedAt?: string;
  total: number;
  workers: number;
  done: { id: string; status: string; message: string }[];
  state: RunState;
  runId?: string;
  error?: string;
  outcome?: RunOutcome;
  abort: AbortController;
  ids?: string[];
  sections?: string[];
  headless: boolean;
  meta?: RunMeta;
}

export type RunRequestInput = Pick<ManagedRun, 'tenantId' | 'applicationId' | 'applicationName' | 'total' | 'ids' | 'sections' | 'headless' | 'meta'> & {
  workers?: number;
  trigger?: 'dashboard' | 'schedule';
  scheduleName?: string;
  scheduleId?: string;
};

export type JobInput = Pick<ManagedRun, 'tenantId' | 'applicationId' | 'applicationName' | 'total'> & {
  kind: Exclude<JobKind, 'run'>;
  caseId?: string;
  work: (ctx: JobContext) => Promise<string>;
};

export class QueueFullError extends Error {}

export interface RunManagerOptions {
  /** Most runs one workspace may have waiting. */
  maxQueuePerTenant?: number;
  /** Called after every run that ran (finished, failed or cancelled). Errors here are ignored. */
  onFinished?: (run: ManagedRun) => void | Promise<void>;
  /** Called when a run begins. Errors here are ignored. */
  onStarted?: (run: ManagedRun) => void | Promise<void>;
}

let counter = 0;

/**
 * Runs one run at a time and keeps the rest in line, oldest first. The dashboard's Run button and the scheduler
 * both go through it, so a scheduled run that comes due while someone is testing simply waits its turn.
 */
export class RunManager {
  private running: ManagedRun | null = null;
  /** The run in progress, or the latest one that ended. The dashboard banner shows this. */
  current: ManagedRun | null = null;
  private queue: ManagedRun[] = [];

  constructor(
    private readonly startRun: StartRun,
    private readonly opts: RunManagerOptions = {},
  ) {}

  get isRunning(): boolean {
    return this.running !== null;
  }

  queuedFor(tenantId: string): ManagedRun[] {
    return this.queue.filter((r) => r.tenantId === tenantId);
  }

  /** True when this application already has a run going or waiting for its workspace. */
  hasRunFor(tenantId: string, applicationId: string): boolean {
    return (this.running?.tenantId === tenantId && this.running.applicationId === applicationId) ||
      this.queue.some((r) => r.tenantId === tenantId && r.applicationId === applicationId);
  }

  enqueue(input: RunRequestInput): ManagedRun {
    const max = this.opts.maxQueuePerTenant ?? 10;
    if (this.queuedFor(input.tenantId).length >= max) {
      throw new QueueFullError(`There are already ${max} runs waiting. Wait for some to finish or remove them.`);
    }
    const run: ManagedRun = {
      id: `r${Date.now().toString(36)}${(counter++).toString(36)}`,
      kind: 'run',
      tenantId: input.tenantId,
      applicationId: input.applicationId,
      applicationName: input.applicationName,
      trigger: input.trigger ?? 'dashboard',
      scheduleName: input.scheduleName,
      scheduleId: input.scheduleId,
      queuedAt: new Date().toISOString(),
      total: input.total,
      workers: Math.max(1, input.workers ?? 1),
      done: [],
      state: 'queued',
      abort: new AbortController(),
      ids: input.ids,
      sections: input.sections,
      headless: input.headless,
      meta: input.meta,
    };
    this.queue.push(run);
    this.pump();
    return run;
  }

  /** Puts an engine job (compile, explore, record) in the same line as test runs: only one thing uses the browser at a time. */
  enqueueJob(input: JobInput): ManagedRun {
    const max = this.opts.maxQueuePerTenant ?? 10;
    if (this.queuedFor(input.tenantId).length >= max) throw new QueueFullError(`There are already ${max} items waiting. Wait for some to finish or remove them.`);
    const job: ManagedRun = {
      id: `j${Date.now().toString(36)}${(counter++).toString(36)}`,
      kind: input.kind,
      tenantId: input.tenantId,
      applicationId: input.applicationId,
      applicationName: input.applicationName,
      trigger: 'dashboard',
      queuedAt: new Date().toISOString(),
      total: input.total,
      workers: 1,
      done: [],
      state: 'queued',
      abort: new AbortController(),
      headless: false,
      caseId: input.caseId,
      work: input.work,
    };
    this.queue.push(job);
    this.pump();
    return job;
  }

  /** Cancels what is running (it stops after the case already started) if it belongs to this workspace. */
  cancelRunning(tenantId: string): boolean {
    if (this.running && this.running.tenantId === tenantId) {
      this.running.abort.abort();
      return true;
    }
    return false;
  }

  /** Takes a waiting run out of the line. */
  removeQueued(tenantId: string, id: string): boolean {
    const i = this.queue.findIndex((r) => r.id === id && r.tenantId === tenantId);
    if (i < 0) return false;
    const [run] = this.queue.splice(i, 1);
    run!.state = 'cancelled';
    run!.abort.abort();
    return true;
  }

  private pump(): void {
    if (this.running || !this.queue.length) return;
    const run = this.queue.shift()!;
    this.running = run;
    this.current = run;
    run.state = 'running';
    run.startedAt = new Date().toISOString();
    if (this.opts.onStarted) void Promise.resolve().then(() => this.opts.onStarted!(run)).catch(() => undefined);
    const started: Promise<RunOutcome | string> = run.work
      ? run.work({
          signal: run.abort.signal,
          report: (item) => run.done.push({ id: item.id, status: item.status, message: item.message.slice(0, 300) }),
          note: (text) => { run.note = text.slice(0, 200); },
        })
      : this.startRun({
          tenantId: run.tenantId,
          applicationId: run.applicationId,
          ids: run.ids,
          sections: run.sections,
          headless: run.headless,
          concurrency: run.workers,
          trigger: run.trigger === 'schedule' ? `schedule${run.scheduleName ? `: ${run.scheduleName}` : ''}` : 'dashboard',
          meta: run.meta,
          signal: run.abort.signal,
          onResult: (r) => run.done.push({ id: r.scenarioId, status: r.status, message: r.message.slice(0, 300) }),
        });
    void started
      .then((o) => {
        if (typeof o === 'string') run.summary = o;
        else {
          run.runId = o.runId;
          run.outcome = o;
        }
        run.state = run.abort.signal.aborted ? 'cancelled' : 'finished';
      })
      .catch((e: unknown) => {
        run.state = 'failed';
        run.error = e instanceof Error ? e.message : String(e);
      })
      .finally(() => {
        this.running = null;
        if (this.opts.onFinished) void Promise.resolve().then(() => this.opts.onFinished!(run)).catch(() => undefined);
        this.pump();
      });
  }
}
