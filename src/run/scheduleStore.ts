import type { Db } from '../db/index.js';
import { NotFoundError } from '../registry/service.js';
import { DEFAULT_NOTIFY, nextRunAt, todayIn, type Notify, type ScheduleSpec, type TriggerKind } from './schedule.js';

/** What a schedule runs, where and how, beyond when. */
export interface ScheduleOptions {
  trigger: TriggerKind;
  suite: string;
  environmentId: string | null;
  retries: number;
  captureEvidence: boolean;
  video: boolean;
  generateReport: boolean;
  browser: 'chromium' | 'firefox' | 'webkit' | null;
  device: 'desktop' | 'android' | 'ios' | null;
  notify: Notify;
  allowProduction: boolean;
  productionConfirmedBy: string | null;
  draft: boolean;
}
export const DEFAULT_OPTIONS: ScheduleOptions = {
  trigger: 'time', suite: 'all', environmentId: null, retries: 0, captureEvidence: true, video: false, generateReport: true, browser: null, device: null,
  notify: DEFAULT_NOTIFY, allowProduction: false, productionConfirmedBy: null, draft: false,
};

export interface ScheduleRow extends ScheduleSpec, ScheduleOptions {
  id: string;
  tenantId: string;
  applicationId: string;
  name: string;
  parallel: number;
  enabled: boolean;
  nextRunAt: Date | null;
  lastRunAt: Date | null;
  lastStatus: string | null;
  lastNote: string;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  updatedBy: string;
}

export const MAX_SCHEDULES_PER_APP = 10;

const fromRow = (r: any): ScheduleRow => ({
  id: r.id,
  tenantId: r.tenant_id,
  applicationId: r.application_id,
  name: r.name,
  kind: r.kind,
  timeOfDay: r.time_of_day,
  weekdays: r.weekdays ? String(r.weekdays).split(',').filter(Boolean).map(Number) : [],
  everyHours: r.every_hours,
  dayOfMonth: r.day_of_month,
  everyDays: r.every_days,
  startDate: r.start_date ? (r.start_date instanceof Date ? r.start_date.toISOString().slice(0, 10) : String(r.start_date).slice(0, 10)) : null,
  timezone: r.timezone,
  parallel: r.parallel,
  enabled: r.enabled,
  nextRunAt: r.next_run_at ? new Date(r.next_run_at) : null,
  lastRunAt: r.last_run_at ? new Date(r.last_run_at) : null,
  lastStatus: r.last_status,
  lastNote: r.last_note ?? '',
  createdBy: r.created_by,
  createdAt: new Date(r.created_at),
  updatedAt: new Date(r.updated_at ?? r.created_at),
  updatedBy: r.updated_by ?? '',
  trigger: r.trigger_kind ?? 'time',
  suite: r.suite ?? 'all',
  environmentId: r.environment_id ?? null,
  retries: r.retries ?? 0,
  captureEvidence: r.capture_evidence ?? true,
  video: r.video ?? false,
  generateReport: r.generate_report ?? true,
  browser: r.browser ?? null,
  device: r.device ?? null,
  notify: { ...DEFAULT_NOTIFY, ...(r.notify ?? {}) },
  allowProduction: r.allow_production ?? false,
  productionConfirmedBy: r.production_confirmed_by ?? null,
  draft: r.draft ?? false,
});

/** The next time a schedule is due, or null when it only runs when triggered or is switched off. */
export function dueAfter(spec: ScheduleSpec, trigger: TriggerKind, enabled: boolean, now: Date): Date | null {
  if (!enabled || trigger !== 'time' || spec.kind === 'on_demand') return null;
  return nextRunAt(spec, now);
}

export class ScheduleStore {
  constructor(private readonly db: Db, private readonly tenantId: string) {}

  async list(applicationId: string): Promise<ScheduleRow[]> {
    const { rows } = await this.db.query(
      'SELECT * FROM schedules WHERE tenant_id = $1 AND application_id = $2 ORDER BY created_at',
      [this.tenantId, applicationId],
    );
    return rows.map(fromRow);
  }

  async listAll(): Promise<ScheduleRow[]> {
    const { rows } = await this.db.query('SELECT * FROM schedules WHERE tenant_id = $1 ORDER BY created_at', [this.tenantId]);
    return rows.map(fromRow);
  }

  async count(applicationId: string): Promise<number> {
    return Number(((await this.db.query('SELECT count(*)::int AS n FROM schedules WHERE tenant_id = $1 AND application_id = $2', [this.tenantId, applicationId])).rows[0] as any).n);
  }

  async get(id: string): Promise<ScheduleRow> {
    const { rows } = await this.db.query('SELECT * FROM schedules WHERE tenant_id = $1 AND id = $2', [this.tenantId, id]);
    if (!rows[0]) throw new NotFoundError('Schedule not found.');
    return fromRow(rows[0]);
  }

  async create(
    applicationId: string,
    input: { name: string; spec: ScheduleSpec; parallel: number; options?: Partial<ScheduleOptions> },
    createdBy: string,
    now = new Date(),
  ): Promise<ScheduleRow> {
    const spec = this.normalise(input.spec, input.options?.trigger ?? 'time', now);
    const o: ScheduleOptions = { ...DEFAULT_OPTIONS, ...(input.options ?? {}) };
    const enabled = !o.draft;
    const next = dueAfter(spec, o.trigger, enabled, now);
    const { rows } = await this.db.query(
      `INSERT INTO schedules (tenant_id, application_id, name, kind, time_of_day, weekdays, every_hours, day_of_month, every_days, start_date, timezone, parallel, enabled, next_run_at, created_by,
         trigger_kind, suite, environment_id, retries, capture_evidence, video, generate_report, browser, device, notify, allow_production, production_confirmed_by, draft, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$15) RETURNING *`,
      [
        this.tenantId, applicationId, input.name, spec.kind, spec.timeOfDay ?? null, [...new Set(spec.weekdays)].sort((a, b) => a - b).join(','), spec.kind === 'hourly' ? spec.everyHours : null,
        spec.kind === 'monthly' ? spec.dayOfMonth : null, spec.kind === 'custom' ? spec.everyDays : null, spec.startDate ?? null, spec.timezone, input.parallel, enabled, next?.toISOString() ?? null, createdBy,
        o.trigger, o.suite, o.environmentId, o.retries, o.captureEvidence, o.video, o.generateReport, o.browser, o.device, JSON.stringify(o.notify), o.allowProduction, o.productionConfirmedBy, o.draft,
      ],
    );
    return fromRow(rows[0]);
  }

  /** Changes a schedule. The next time is worked out again from now. */
  async update(
    id: string,
    input: { name: string; spec: ScheduleSpec; parallel: number; options: ScheduleOptions },
    by: string,
    now = new Date(),
  ): Promise<ScheduleRow> {
    const cur = await this.get(id);
    const spec = this.normalise(input.spec, input.options.trigger, now);
    const o = input.options;
    const enabled = !o.draft && (cur.draft ? true : cur.enabled);
    const next = dueAfter(spec, o.trigger, enabled, now);
    await this.db.query(
      `UPDATE schedules SET name=$3, kind=$4, time_of_day=$5, weekdays=$6, every_hours=$7, day_of_month=$8, every_days=$9, start_date=$10, timezone=$11, parallel=$12, enabled=$13, next_run_at=$14,
         trigger_kind=$15, suite=$16, environment_id=$17, retries=$18, capture_evidence=$19, video=$20, generate_report=$21, browser=$22, device=$23, notify=$24, allow_production=$25, production_confirmed_by=$26,
         draft=$27, updated_at=now(), updated_by=$28 WHERE tenant_id=$1 AND id=$2`,
      [
        this.tenantId, id, input.name, spec.kind, spec.timeOfDay ?? null, [...new Set(spec.weekdays)].sort((a, b) => a - b).join(','), spec.kind === 'hourly' ? spec.everyHours : null,
        spec.kind === 'monthly' ? spec.dayOfMonth : null, spec.kind === 'custom' ? spec.everyDays : null, spec.startDate ?? null, spec.timezone, input.parallel, enabled, next?.toISOString() ?? null,
        o.trigger, o.suite, o.environmentId, o.retries, o.captureEvidence, o.video, o.generateReport, o.browser, o.device, JSON.stringify(o.notify), o.allowProduction, o.productionConfirmedBy, o.draft, by,
      ],
    );
    return this.get(id);
  }

  /** Triggered schedules have no clock; custom schedules count from a start date, which defaults to today. */
  private normalise(spec: ScheduleSpec, trigger: TriggerKind, now: Date): ScheduleSpec {
    if (trigger !== 'time') return { ...spec, kind: 'on_demand', weekdays: [] };
    if (spec.kind === 'custom' && !spec.startDate) return { ...spec, startDate: todayIn(spec.timezone, now) };
    return spec;
  }

  async setEnabled(id: string, enabled: boolean, now = new Date()): Promise<void> {
    const s = await this.get(id);
    const next = dueAfter(s, s.trigger, enabled, now);
    await this.db.query('UPDATE schedules SET enabled = $3, draft = false, next_run_at = $4, updated_at = now() WHERE tenant_id = $1 AND id = $2', [this.tenantId, id, enabled, next?.toISOString() ?? null]);
  }

  async delete(id: string): Promise<boolean> {
    const r = await this.db.query('DELETE FROM schedules WHERE tenant_id = $1 AND id = $2 RETURNING id', [this.tenantId, id]);
    return r.rows.length > 0;
  }

  async setNotify(id: string, notify: Notify, by: string): Promise<void> {
    await this.db.query('UPDATE schedules SET notify = $3, updated_at = now(), updated_by = $4 WHERE tenant_id = $1 AND id = $2', [this.tenantId, id, JSON.stringify(notify), by]);
  }
}

/** Schedules that are due now, across every workspace. */
export async function dueSchedules(db: Db, now: Date, limit = 25): Promise<(ScheduleRow & { applicationName: string; applicationStatus: string })[]> {
  const { rows } = await db.query(
    `SELECT s.*, a.name AS application_name, a.status AS application_status FROM schedules s JOIN applications a ON a.id = s.application_id
      WHERE s.enabled AND s.trigger_kind = 'time' AND s.next_run_at IS NOT NULL AND s.next_run_at <= $1 ORDER BY s.next_run_at LIMIT $2`,
    [now.toISOString(), limit],
  );
  return rows.map((r: any) => ({ ...fromRow(r), applicationName: r.application_name as string, applicationStatus: (r.application_status ?? 'active') as string }));
}

/** Moves a due schedule on to its next time. False if something else already did. */
export async function claimSchedule(db: Db, s: ScheduleRow, next: Date, now: Date): Promise<boolean> {
  const r = await db.query(
    'UPDATE schedules SET next_run_at = $2, last_run_at = $3 WHERE id = $1 AND next_run_at = $4 RETURNING id',
    [s.id, next.toISOString(), now.toISOString(), s.nextRunAt!.toISOString()],
  );
  return r.rows.length > 0;
}

export async function noteSchedule(db: Db, id: string, status: string, note: string): Promise<void> {
  await db.query('UPDATE schedules SET last_status = $2, last_note = $3 WHERE id = $1', [id, status, note.slice(0, 300)]);
}

export type SlotStatus = 'started' | 'queued' | 'skipped' | 'missed' | 'passing' | 'failing' | 'failed' | 'cancelled' | 'interrupted';

/**
 * Claims one slot of a schedule. The first caller gets the id; everyone else (a second server, a repeated
 * trigger, a restart replaying the same slot) gets null and must not start anything.
 */
export async function claimSlot(
  db: Db,
  s: Pick<ScheduleRow, 'id' | 'tenantId' | 'applicationId'>,
  slot: { key: string; trigger: TriggerKind; dueAt: Date; actor: string; status: SlotStatus; note: string },
): Promise<string | null> {
  const r = await db.query(
    `INSERT INTO schedule_runs (tenant_id, schedule_id, application_id, slot_key, trigger, due_at, started_at, status, note, actor)
     VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $7 IN ('started','queued') THEN now() END, $7, $8, $9)
     ON CONFLICT (schedule_id, slot_key) DO NOTHING RETURNING id`,
    [s.tenantId, s.id, s.applicationId, slot.key, slot.trigger, slot.dueAt.toISOString(), slot.status, slot.note.slice(0, 300), slot.actor],
  );
  return (r.rows[0] as any)?.id ?? null;
}

export async function settleSlot(db: Db, id: string, status: SlotStatus, note: string, extra: { runId?: string; counts?: Record<string, number>; attempts?: number; finished?: boolean; startedAt?: string } = {}): Promise<void> {
  await db.query(
    `UPDATE schedule_runs SET status = $2, note = $3, run_id = COALESCE($4::uuid, run_id), counts = COALESCE($5::jsonb, counts), attempts = COALESCE($6, attempts),
       finished_at = CASE WHEN $7 THEN now() ELSE finished_at END, started_at = COALESCE($8::timestamptz, started_at, CASE WHEN $2 IN ('started','queued') THEN now() END) WHERE id = $1`,
    [id, status, note.slice(0, 300), extra.runId ?? null, extra.counts ? JSON.stringify(extra.counts) : null, extra.attempts ?? null, extra.finished ?? false, extra.startedAt ?? null],
  );
}
