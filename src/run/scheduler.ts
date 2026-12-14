import { CompiledTestStore } from '../compiler/store.js';
import type { Db } from '../db/index.js';
import { ScenarioStore } from '../scenarios/store.js';
import type { ManagedRun, RunManager } from './manager.js';
import { nextRunAt } from './schedule.js';
import { claimSchedule, dueSchedules, noteSchedule, type ScheduleRow } from './scheduleStore.js';

export interface SchedulerOptions {
  /** How often to look for due schedules. */
  tickMs?: number;
  /** A schedule that is this late (the computer was off, or the dashboard was closed) is skipped, not run. */
  catchUpMs?: number;
  /** Most browsers a scheduled run may use. */
  maxParallel?: number;
  now?: () => Date;
}

/**
 * Starts runs when their time comes. It lives inside the dashboard program, so schedules only fire while the
 * dashboard is running on a computer that is awake. A run that comes due while someone else is testing waits
 * in the same line as the Run button.
 */
export class Scheduler {
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private readonly now: () => Date;

  constructor(
    private readonly db: Db,
    private readonly manager: RunManager,
    private readonly opts: SchedulerOptions = {},
  ) {
    this.now = opts.now ?? (() => new Date());
  }

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.opts.tickMs ?? 30_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One pass: start everything that is due. Exposed for tests. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.now();
      for (const s of await dueSchedules(this.db, now)) {
        try {
          await this.fire(s, now);
        } catch (e) {
          await noteSchedule(this.db, s.id, 'skipped', `Could not start: ${e instanceof Error ? e.message : String(e)}`).catch(() => undefined);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  private async fire(s: ScheduleRow & { applicationName: string; applicationStatus?: string }, now: Date): Promise<void> {
    const next = nextRunAt(s, now);
    if (!(await claimSchedule(this.db, s, next, now))) return;

    const lateMs = now.getTime() - s.nextRunAt!.getTime();
    if (lateMs > (this.opts.catchUpMs ?? 2 * 3_600_000)) {
      await noteSchedule(this.db, s.id, 'missed', 'Missed: the dashboard was not running at the scheduled time. Skipped.');
      return;
    }
    if (s.applicationStatus && s.applicationStatus !== 'active') {
      await noteSchedule(this.db, s.id, 'skipped', `Skipped: ${s.applicationName} is ${s.applicationStatus}.`);
      return;
    }
    if (this.manager.hasRunFor(s.tenantId, s.applicationId)) {
      await noteSchedule(this.db, s.id, 'skipped', 'Skipped: a run of this application was already going or waiting.');
      return;
    }
    const scenarios = await new ScenarioStore(this.db, s.tenantId).list(s.applicationId);
    const compiled = await new CompiledTestStore(this.db, s.tenantId).currentFor(s.applicationId);
    const ids = scenarios.filter((sc) => compiled.get(sc.id)?.status === 'approved').map((sc) => sc.id);
    if (!ids.length) {
      await noteSchedule(this.db, s.id, 'skipped', 'Skipped: there are no approved tests to run.');
      return;
    }
    this.manager.enqueue({
      tenantId: s.tenantId, applicationId: s.applicationId, applicationName: s.applicationName, total: ids.length, ids,
      headless: false, workers: Math.min(s.parallel, this.opts.maxParallel ?? 4), trigger: 'schedule', scheduleName: s.name, scheduleId: s.id,
      meta: { name: s.name, suite: 'all', triggeredBy: `schedule: ${s.name}`, plan: { ids, parallel: s.parallel } },
    });
    await noteSchedule(this.db, s.id, 'started', `Started with ${ids.length} approved case${ids.length === 1 ? '' : 's'}.`);
  }
}

/** One line on how a scheduled run ended, shown on the schedule. */
export function runSummaryLine(run: ManagedRun): { status: string; note: string } {
  if (run.state === 'failed') return { status: 'failed', note: `Did not finish: ${run.error ?? 'the runner stopped.'}` };
  if (run.state === 'cancelled') return { status: 'cancelled', note: 'Cancelled before it finished.' };
  const c = run.outcome?.summary.counts;
  if (!c) return { status: 'finished', note: 'Finished.' };
  const bits = [`${c.pass} passed`];
  if (c.fail) bits.push(`${c.fail} failed`);
  if (c.blocked) bits.push(`${c.blocked} blocked`);
  if (c.needs_review) bits.push(`${c.needs_review} need review`);
  return { status: c.fail || c.blocked ? 'failing' : 'passing', note: bits.join(', ') + '.' };
}
