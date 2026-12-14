import type { Db } from '../db/index.js';
import { NotFoundError } from '../registry/service.js';
import { nextRunAt, type ScheduleSpec } from './schedule.js';

export interface ScheduleRow extends ScheduleSpec {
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
  timezone: r.timezone,
  parallel: r.parallel,
  enabled: r.enabled,
  nextRunAt: r.next_run_at ? new Date(r.next_run_at) : null,
  lastRunAt: r.last_run_at ? new Date(r.last_run_at) : null,
  lastStatus: r.last_status,
  lastNote: r.last_note ?? '',
  createdBy: r.created_by,
  createdAt: new Date(r.created_at),
});

export class ScheduleStore {
  constructor(private readonly db: Db, private readonly tenantId: string) {}

  async list(applicationId: string): Promise<ScheduleRow[]> {
    const { rows } = await this.db.query(
      'SELECT * FROM schedules WHERE tenant_id = $1 AND application_id = $2 ORDER BY created_at',
      [this.tenantId, applicationId],
    );
    return rows.map(fromRow);
  }

  async get(id: string): Promise<ScheduleRow> {
    const { rows } = await this.db.query('SELECT * FROM schedules WHERE tenant_id = $1 AND id = $2', [this.tenantId, id]);
    if (!rows[0]) throw new NotFoundError('Schedule not found.');
    return fromRow(rows[0]);
  }

  async create(
    applicationId: string,
    input: { name: string; spec: ScheduleSpec; parallel: number },
    createdBy: string,
    now = new Date(),
  ): Promise<ScheduleRow> {
    const { spec } = input;
    const { rows } = await this.db.query(
      `INSERT INTO schedules (tenant_id, application_id, name, kind, time_of_day, weekdays, every_hours, timezone, parallel, next_run_at, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [
        this.tenantId, applicationId, input.name, spec.kind, spec.kind === 'daily' ? spec.timeOfDay : null,
        [...new Set(spec.weekdays)].sort((a, b) => a - b).join(','), spec.kind === 'hourly' ? spec.everyHours : null,
        spec.timezone, input.parallel, nextRunAt(spec, now).toISOString(), createdBy,
      ],
    );
    return fromRow(rows[0]);
  }

  async setEnabled(id: string, enabled: boolean, now = new Date()): Promise<void> {
    const s = await this.get(id);
    await this.db.query('UPDATE schedules SET enabled = $3, next_run_at = $4 WHERE tenant_id = $1 AND id = $2', [
      this.tenantId, id, enabled, enabled ? nextRunAt(s, now).toISOString() : null,
    ]);
  }

  async delete(id: string): Promise<boolean> {
    const r = await this.db.query('DELETE FROM schedules WHERE tenant_id = $1 AND id = $2 RETURNING id', [this.tenantId, id]);
    return r.rows.length > 0;
  }
}

/** Schedules that are due now, across every workspace. */
export async function dueSchedules(db: Db, now: Date, limit = 25): Promise<(ScheduleRow & { applicationName: string; applicationStatus: string })[]> {
  const { rows } = await db.query(
    `SELECT s.*, a.name AS application_name, a.status AS application_status FROM schedules s JOIN applications a ON a.id = s.application_id
      WHERE s.enabled AND s.next_run_at IS NOT NULL AND s.next_run_at <= $1 ORDER BY s.next_run_at LIMIT $2`,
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
