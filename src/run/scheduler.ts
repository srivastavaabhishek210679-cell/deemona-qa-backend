import { randomUUID } from 'node:crypto';
import { loadPolicy, mayRunIn } from '../access/policy.js';
import { matchSuite } from '../api/appSetup.js';
import { CompiledTestStore } from '../compiler/store.js';
import type { Db } from '../db/index.js';
import { ScenarioStore } from '../scenarios/store.js';
import { getSection } from '../settings/store.js';
import type { ManagedRun, RunManager } from './manager.js';
import { QueueFullError } from './manager.js';
import { nextRunAt, type TriggerKind } from './schedule.js';
import type { ScheduleNotifier } from './scheduleNotify.js';
import { claimSchedule, claimSlot, dueSchedules, noteSchedule, ScheduleStore, settleSlot, type ScheduleRow, type SlotStatus } from './scheduleStore.js';

export interface SchedulerOptions {
  /** How often to look for due schedules. */
  tickMs?: number;
  /** A schedule that is this late (the computer was off, or the dashboard was closed) is skipped, not run. */
  catchUpMs?: number;
  /** Most browsers a scheduled run may use. */
  maxParallel?: number;
  now?: () => Date;
  /** Tells people when a schedule is missed, fails repeatedly or finishes. */
  notifier?: ScheduleNotifier;
  /** The dashboard's address, for report links. */
  publicUrl?: string;
}

export interface FireResult {
  started: boolean;
  /** True when this slot had already been claimed, so nothing was done. */
  duplicate?: boolean;
  status: SlotStatus | 'duplicate';
  note: string;
  slotId?: string;
}

type Due = ScheduleRow & { applicationName?: string; applicationStatus?: string };

/** The cases with an approved test that a suite names. */
export async function suiteIds(db: Db, tenantId: string, applicationId: string, suite: string): Promise<{ ids: string[]; missing?: string }> {
  const [list, compiled] = await Promise.all([new ScenarioStore(db, tenantId).list(applicationId), new CompiledTestStore(db, tenantId).currentFor(applicationId)]);
  const approved = list.filter((c) => compiled.get(c.id)?.status === 'approved');
  const [kind, ...rest] = suite.split(':');
  const v = rest.join(':').toLowerCase();
  if (kind === 'all') return { ids: approved.map((c) => c.id) };
  if (kind === 'type') return { ids: approved.filter((c) => (c.testType ?? 'functional') === v).map((c) => c.id) };
  if (kind === 'tag') return { ids: approved.filter((c) => (c.tags ?? []).some((t) => t.toLowerCase() === v)).map((c) => c.id) };
  if (kind === 'module') return { ids: approved.filter((c) => c.section.toLowerCase() === v).map((c) => c.id) };
  if (kind === 'priority') return { ids: approved.filter((c) => (c.priority ?? 'medium') === v).map((c) => c.id) };
  if (kind === 'saved') {
    // Saved by id when it was chosen on the schedule form, or by name when it came from a run.
    const sv = (await db.query(`SELECT filter FROM app_suites WHERE tenant_id = $1 AND application_id = $2 AND (id::text = $3 OR lower(name) = $3)`, [tenantId, applicationId, v])).rows[0] as any;
    if (!sv) return { ids: [], missing: 'That test suite no longer exists.' };
    return { ids: approved.filter((c) => matchSuite(sv.filter, c)).map((c) => c.id) };
  }
  return { ids: [], missing: 'Unknown test suite.' };
}

const lineFor = (c: Record<string, number>) => {
  const bits = [`${c.pass ?? 0} passed`];
  if (c.fail) bits.push(`${c.fail} failed`);
  if (c.blocked) bits.push(`${c.blocked} blocked`);
  if (c.needs_review) bits.push(`${c.needs_review} need review`);
  return bits.join(', ') + '.';
};

/**
 * Starts runs when their time comes, or when CI, a release or a person triggers them. It lives inside the dashboard
 * program. Every start is first claimed in the database (one row per schedule and slot), so a second server, a
 * restart or a repeated trigger can never start the same slot twice. A run that comes due while someone else is
 * testing waits in the same line as the Run button.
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
    void this.recover().catch(() => undefined).then(() => this.tick());
    this.timer = setInterval(() => void this.tick(), this.opts.tickMs ?? 30_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * After a restart, a run that was going has no worker any more. It is marked interrupted and is not started again:
   * starting it again could repeat what it already did. Someone can run the schedule again from the page.
   */
  async recover(): Promise<number> {
    const { rows } = await this.db.query(
      `UPDATE schedule_runs SET status = 'interrupted', finished_at = now(),
              note = 'The server restarted while this run was going. It was not started again, so nothing runs twice. Run the schedule again if you need the result.'
        WHERE status IN ('started','queued') RETURNING schedule_id, run_id`,
    );
    for (const r of rows as any[]) {
      if (r.run_id) await this.db.query(`UPDATE runs SET status = 'failed', finished_at = now() WHERE id = $1 AND status = 'running'`, [r.run_id]).catch(() => undefined);
      await noteSchedule(this.db, r.schedule_id, 'interrupted', 'Interrupted by a server restart. Not started again.').catch(() => undefined);
    }
    return rows.length;
  }

  /** One pass: start everything that is due. Exposed for tests. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.now();
      for (const s of await dueSchedules(this.db, now)) {
        try {
          await this.fireDue(s, now);
        } catch (e) {
          await noteSchedule(this.db, s.id, 'skipped', `Could not start: ${e instanceof Error ? e.message : String(e)}`).catch(() => undefined);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  private async fireDue(s: Due, now: Date): Promise<void> {
    const next = nextRunAt(s, now);
    // First claim: the schedule moves on to its next time. Whoever moves it owns this slot.
    if (!(await claimSchedule(this.db, s, next, now))) return;
    const dueAt = s.nextRunAt!;
    const key = `time:${dueAt.toISOString()}`;

    const lateMs = now.getTime() - dueAt.getTime();
    if (lateMs > (this.opts.catchUpMs ?? 2 * 3_600_000)) {
      const note = 'Missed: the dashboard was not running at the scheduled time. Skipped.';
      if (await claimSlot(this.db, s, { key, trigger: 'time', dueAt, actor: 'system', status: 'missed', note })) {
        await noteSchedule(this.db, s.id, 'missed', note);
        await this.opts.notifier?.missed(s, s.applicationName ?? 'the application', note).catch(() => undefined);
      }
      return;
    }
    const r = await this.begin(s, { trigger: 'time', key, dueAt, actor: 'system' }, now, true);
    if (r.status === 'skipped') await noteSchedule(this.db, s.id, 'skipped', r.note);
  }

  /** Starts a schedule because CI, a release or a person asked. The same key never starts it twice. */
  async trigger(scheduleId: string, tenantId: string, via: { trigger: Exclude<TriggerKind, 'time'>; key?: string; actor: string }): Promise<FireResult> {
    const s = await new ScheduleStore(this.db, tenantId).get(scheduleId);
    const now = this.now();
    const bucket = Math.floor(now.getTime() / 300_000);
    const key = via.trigger === 'manual' ? `manual:${randomUUID()}` : via.trigger === 'release' ? `release:${via.key ?? bucket}` : `ci:${via.key ?? bucket}`;
    const app = (await this.db.query(`SELECT name FROM applications WHERE id = $1`, [s.applicationId])).rows[0] as any;
    return this.begin({ ...s, applicationName: app?.name }, { trigger: via.trigger, key, dueAt: now, actor: via.actor }, now, false);
  }

  /** What would stop this schedule from starting right now, if anything. Null means it can start. */
  async blocker(s: Due): Promise<{ status: 'skipped'; note: string; ids?: undefined } | { status: 'ok'; ids: string[]; note: string; environmentId?: string; envKind: string; appName: string }> {
    const app = (await this.db.query(`SELECT name, status, environment FROM applications WHERE tenant_id = $1 AND id = $2`, [s.tenantId, s.applicationId])).rows[0] as any;
    if (!app) return { status: 'skipped', note: 'Skipped: the application no longer exists.' };
    if (app.status !== 'active') return { status: 'skipped', note: `Skipped: ${app.name} is ${app.status}.` };
    let envKind = app.environment as string;
    let environmentId: string | undefined;
    if (s.environmentId) {
      const env = (await this.db.query(`SELECT id, name, kind, status, is_primary FROM app_environments WHERE tenant_id = $1 AND application_id = $2 AND id = $3`, [s.tenantId, s.applicationId, s.environmentId])).rows[0] as any;
      if (!env) return { status: 'skipped', note: 'Skipped: the environment this schedule uses no longer exists.' };
      if (env.status !== 'active') return { status: 'skipped', note: `Skipped: the ${env.name} environment is inactive.` };
      envKind = env.kind;
      if (!env.is_primary) environmentId = env.id;
    }
    // Production is never reached by accident: the schedule must have been allowed by name, by someone who can still run there.
    if (envKind === 'production') {
      if (!s.allowProduction) return { status: 'skipped', note: 'Skipped: this schedule has not been allowed to run in production. An owner or admin can allow it on the schedule.' };
      const who = (await this.db.query(`SELECT role FROM users WHERE tenant_id = $1 AND lower(email) = lower($2) AND disabled_at IS NULL`, [s.tenantId, s.productionConfirmedBy ?? ''])).rows[0] as any;
      if (!who || !mayRunIn(await loadPolicy(this.db, s.tenantId), who.role, 'production')) return { status: 'skipped', note: 'Skipped: the person who allowed production runs for this schedule can no longer run tests in production. Allow it again.' };
    }
    const ex = await getSection(this.db, s.tenantId, 'execution');
    if (s.browser && !ex.browsers.includes(s.browser)) return { status: 'skipped', note: `Skipped: ${s.browser} is no longer an allowed browser (Settings > Test Execution).` };
    if (s.device && !ex.devices.includes(s.device)) return { status: 'skipped', note: `Skipped: ${s.device} is no longer an allowed device (Settings > Test Execution).` };
    if (this.manager.hasRunFor(s.tenantId, s.applicationId)) return { status: 'skipped', note: 'Skipped: a run of this application was already going or waiting.' };
    const { ids, missing } = await suiteIds(this.db, s.tenantId, s.applicationId, s.suite);
    if (missing) return { status: 'skipped', note: `Skipped: ${missing}` };
    if (!ids.length) return { status: 'skipped', note: s.suite === 'all' ? 'Skipped: there are no approved tests to run.' : 'Skipped: no approved test matches this schedule\'s suite.' };
    return { status: 'ok', ids, note: '', environmentId, envKind, appName: app.name };
  }

  private async begin(s: Due, v: { trigger: TriggerKind; key: string; dueAt: Date; actor: string }, now: Date, recordSkips: boolean): Promise<FireResult> {
    const b = await this.blocker(s);
    if (b.status === 'skipped') {
      // A timed slot that cannot run is recorded (and counts as skipped); a person or CI is simply told no.
      if (recordSkips) await claimSlot(this.db, s, { key: v.key, trigger: v.trigger, dueAt: v.dueAt, actor: v.actor, status: 'skipped', note: b.note });
      return { started: false, status: 'skipped', note: b.note };
    }
    const note = `Started with ${b.ids.length} approved case${b.ids.length === 1 ? '' : 's'}.`;
    const slotId = await claimSlot(this.db, s, { key: v.key, trigger: v.trigger, dueAt: v.dueAt, actor: v.actor, status: 'started', note });
    if (!slotId) return { started: false, duplicate: true, status: 'duplicate', note: 'This was already triggered. Nothing was started twice.' };
    const label = v.trigger === 'time' ? `schedule: ${s.name}` : `${v.actor} (schedule: ${s.name})`;
    try {
      this.manager.enqueue({
        tenantId: s.tenantId, applicationId: s.applicationId, applicationName: b.appName, total: b.ids.length, ids: b.ids,
        headless: false, workers: Math.min(s.parallel, this.opts.maxParallel ?? 4), trigger: 'schedule', scheduleName: s.name, scheduleId: s.id,
        meta: {
          name: s.name, suite: s.suite, triggeredBy: label,
          plan: {
            ids: b.ids, parallel: s.parallel, ...(s.video ? { video: true } : {}), ...(b.environmentId ? { environmentId: b.environmentId } : {}), ...(s.browser ? { browser: s.browser } : {}), ...(s.device ? { device: s.device } : {}),
            scheduleRunId: slotId, attempt: 1, retriesLeft: s.retries, ...(s.captureEvidence ? {} : { evidence: false }),
          },
        },
      });
    } catch (e) {
      const why = e instanceof QueueFullError ? e.message : `Could not start: ${e instanceof Error ? e.message : String(e)}`;
      await settleSlot(this.db, slotId, 'skipped', why, { finished: true });
      await noteSchedule(this.db, s.id, 'skipped', why);
      return { started: false, status: 'skipped', note: why, slotId };
    }
    await noteSchedule(this.db, s.id, 'started', note);
    await this.db.query(`UPDATE schedules SET last_run_at = $2 WHERE id = $1`, [s.id, now.toISOString()]);
    return { started: true, status: 'started', note, slotId };
  }

  /**
   * Called when a scheduled run ends. Retries the failed cases if the schedule allows it (the first run keeps its
   * own records), then settles the slot and tells people. Returns true when the run's own alerts should wait for
   * the retry.
   */
  async afterRun(run: ManagedRun): Promise<{ holdAlerts: boolean }> {
    if (!run.scheduleId || run.kind !== 'run') return { holdAlerts: false };
    const plan = run.meta?.plan ?? {};
    const slotId = plan.scheduleRunId;
    let s: ScheduleRow;
    try { s = await new ScheduleStore(this.db, run.tenantId).get(run.scheduleId); } catch { return { holdAlerts: false }; }
    if (!slotId) return { holdAlerts: false };
    const attempt = plan.attempt ?? 1;
    const results = run.outcome?.summary.results ?? [];
    const c = run.outcome?.summary.counts as Record<string, number> | undefined;
    const prev = ((await this.db.query(`SELECT counts FROM schedule_runs WHERE id = $1`, [slotId])).rows[0] as any)?.counts as Record<string, number> | null;
    // A retry replaces the failures it re-ran: add its passes, keep the earlier blocked and review counts.
    const counts: Record<string, number> = attempt > 1 && prev
      ? { pass: (prev.pass ?? 0) + (c?.pass ?? 0), fail: c?.fail ?? 0, blocked: (prev.blocked ?? 0) + (c?.blocked ?? 0), needs_review: (prev.needs_review ?? 0) + (c?.needs_review ?? 0) }
      : { pass: c?.pass ?? 0, fail: c?.fail ?? 0, blocked: c?.blocked ?? 0, needs_review: c?.needs_review ?? 0 };
    const failedIds = results.filter((r) => r.status === 'fail').map((r) => r.scenarioId);

    if (run.state === 'finished' && failedIds.length && (plan.retriesLeft ?? 0) > 0) {
      try {
        this.manager.enqueue({
          tenantId: run.tenantId, applicationId: run.applicationId, applicationName: run.applicationName, total: failedIds.length, ids: failedIds, headless: false, workers: 1,
          trigger: 'schedule', scheduleName: s.name, scheduleId: s.id,
          meta: { ...run.meta, name: `${s.name} – retry ${attempt}`, suite: 'rerun', rerunOf: run.runId, plan: { ...plan, ids: failedIds, parallel: 1, attempt: attempt + 1, retriesLeft: (plan.retriesLeft ?? 1) - 1 } },
        });
        await settleSlot(this.db, slotId, 'started', `Attempt ${attempt}: ${lineFor(counts)} Retrying the ${failedIds.length} failed case${failedIds.length === 1 ? '' : 's'}.`, { counts, attempts: attempt, runId: run.runId, ...(attempt === 1 && run.startedAt ? { startedAt: run.startedAt } : {}) });
        await noteSchedule(this.db, s.id, 'started', `Retrying ${failedIds.length} failed case${failedIds.length === 1 ? '' : 's'}.`);
        return { holdAlerts: true };
      } catch { /* the queue is full: settle as it is */ }
    }

    let status: 'passing' | 'failing' | 'failed' | 'cancelled';
    let note: string;
    if (run.state === 'failed') { status = 'failed'; note = `Did not finish: ${run.error ?? 'the runner stopped.'}`; }
    else if (run.state === 'cancelled') { status = 'cancelled'; note = 'Cancelled before it finished.'; }
    else {
      status = counts.fail || counts.blocked ? 'failing' : 'passing';
      const retried = attempt - 1;
      note = lineFor(counts) + (retried && status === 'passing' ? ` Passed after ${retried} retr${retried === 1 ? 'y' : 'ies'}.` : retried ? ` Still failing after ${retried} retr${retried === 1 ? 'y' : 'ies'}.` : '');
    }
    await settleSlot(this.db, slotId, status, note, { counts, attempts: attempt, runId: run.runId, finished: true, ...(attempt === 1 && run.startedAt ? { startedAt: run.startedAt } : {}) });
    await noteSchedule(this.db, s.id, status, note);

    const link = run.runId && this.opts.publicUrl ? `${this.opts.publicUrl.replace(/\/$/, '')}/report/${run.runId}` : '';
    if (status === 'cancelled') return { holdAlerts: false };
    const n = this.opts.notifier;
    if (n) {
      await n.finished(s, run.applicationName, status, note, link).catch(() => undefined);
      if (status !== 'passing') {
        const hist = (await this.db.query(`SELECT status FROM schedule_runs WHERE schedule_id = $1 AND status IN ('passing','failing','failed') ORDER BY due_at DESC, created_at DESC LIMIT 12`, [s.id])).rows as any[];
        let streak = 0;
        for (const h of hist) { if (h.status === 'passing') break; streak++; }
        if (streak === s.notify.repeatedAfter) await n.repeated(s, run.applicationName, streak, link).catch(() => undefined);
      }
    }
    return { holdAlerts: false };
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
