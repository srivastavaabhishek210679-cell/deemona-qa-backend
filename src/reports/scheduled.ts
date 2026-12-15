import { z } from 'zod';
import type { Mailer } from '../auth/mailer.js';
import type { Db } from '../db/index.js';
import { isValidTimezone, nextRunAt } from '../run/schedule.js';
import { buildReport, observations, type ReportFilters } from './analytics.js';
import { customDef, REPORT_TITLE, REPORT_TYPES, reportWorkbook, type ReportType } from './export.js';

/** The filters a saved report keeps: a moving window ("last 30 days"), not fixed dates. */
export const savedFilters = z.object({
  app: z.string().uuid().nullable().optional(), suite: z.string().max(80).nullable().optional(), environment: z.string().max(20).nullable().optional(),
  person: z.string().max(200).nullable().optional(), release: z.string().max(80).nullable().optional(), days: z.number().int().min(1).max(365).default(30),
});
export const savedReportInput = z.object({
  name: z.string().trim().min(1).max(80),
  reportType: z.enum(REPORT_TYPES),
  filters: savedFilters,
  custom: customDef.optional(),
  schedule: z.object({
    enabled: z.boolean(), timeOfDay: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), weekdays: z.array(z.number().int().min(0).max(6)).max(7).default([]),
    timezone: z.string().refine(isValidTimezone, 'Unknown time zone.'), recipients: z.array(z.string().email().max(200)).max(30).default([]),
  }).optional(),
}).superRefine((v, ctx) => {
  if (v.reportType === 'custom' && !v.custom) ctx.addIssue({ code: 'custom', path: ['custom'], message: 'A custom report needs its columns.' });
  if (v.schedule?.enabled && !v.schedule.recipients.length) ctx.addIssue({ code: 'custom', path: ['schedule', 'recipients'], message: 'Add at least one recipient.' });
});
export type SavedReportInput = z.infer<typeof savedReportInput>;

export function filtersFor(f: z.infer<typeof savedFilters>, now: Date, offset = 0): ReportFilters {
  return { app: f.app ?? null, suite: f.suite ?? null, environment: f.environment ?? null, person: f.person ?? null, release: f.release ?? null, from: new Date(now.getTime() - f.days * 86_400_000), to: now, offset };
}

/** The people a workspace may send its reports to: its members and its alert list. */
export async function allowedRecipients(db: Db, tenantId: string): Promise<Set<string>> {
  const users = (await db.query(`SELECT lower(email) AS e FROM users WHERE tenant_id = $1`, [tenantId])).rows.map((r: any) => r.e as string);
  const alerts = (await db.query(`SELECT emails FROM alert_settings WHERE tenant_id = $1`, [tenantId])).rows[0] as any;
  let list: string[] = [];
  try { list = JSON.parse(alerts?.emails ?? '[]'); } catch { /* none */ }
  return new Set([...users, ...list.map((e) => e.toLowerCase())]);
}

export async function sendSavedReport(db: Db, mailer: Mailer, publicUrl: string, row: any, now = new Date()): Promise<{ sent: string[]; problems: string[] }> {
  const def = row.def as { filters: z.infer<typeof savedFilters>; custom?: z.infer<typeof customDef> };
  const report = await buildReport(db, row.tenant_id, filtersFor(def.filters, now, 0));
  const scope = (def.filters.app ? report.byApplication[0]?.name ?? 'One application' : 'All applications') + ` · last ${def.filters.days} days`;
  const file = await reportWorkbook(report, row.report_type as ReportType, { scope, custom: def.custom });
  const k = report.kpi;
  const lines = [
    `${row.name} (${REPORT_TITLE[row.report_type as ReportType]}) · ${scope}`,
    `${k.runs} runs · pass rate ${k.passRate}%${k.change.passRatePp != null ? ` (${k.change.passRatePp >= 0 ? '+' : ''}${k.change.passRatePp} pp)` : ''} · coverage ${report.coverage.pct}% · ${report.defects.open + report.defects.inProgress} open defects`,
    ...observations(report).slice(0, 5).map((o) => `- ${o.text}`),
    'The full report is attached as an Excel file.', ...(publicUrl ? [`Open Reports & Analytics: ${publicUrl.replace(/\/$/, '')}/#/reports`] : []),
  ];
  const allowed = await allowedRecipients(db, row.tenant_id);
  const sent: string[] = []; const problems: string[] = [];
  const stamp = now.toISOString().slice(0, 10);
  for (const to of (row.recipients as string[])) {
    if (!allowed.has(to.toLowerCase())) { problems.push(`${to} is not in this workspace or its alert list.`); continue; }
    try {
      await mailer.send({ to, subject: `Deemona QA report: ${row.name}`, text: lines.join('\n') + '\n\nDeemona QA',
        html: `<div style="font:15px/1.5 system-ui,Segoe UI,Arial,sans-serif;color:#1b2430;max-width:600px">${lines.map((l) => `<p style="margin:0 0 8px">${l.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!)}</p>`).join('')}</div>`,
        attachments: [{ filename: `${String(row.name).replace(/[^\w -]+/g, '').trim().replace(/\s+/g, '-') || 'report'}-${stamp}.xlsx`, content: file }] });
      sent.push(to);
    } catch (e) { problems.push(`${to}: ${e instanceof Error ? e.message : String(e)}`); }
  }
  return { sent, problems };
}

export function nextSend(row: { time_of_day: string; weekdays: number[]; timezone: string }, from: Date): Date {
  return nextRunAt({ kind: 'daily', timeOfDay: row.time_of_day, weekdays: row.weekdays ?? [], timezone: row.timezone }, from);
}

/** Emails saved reports when they are due. */
export class ReportScheduler {
  private timer?: NodeJS.Timeout;
  private busy = false;
  constructor(private readonly db: Db, private readonly mailer: Mailer, private readonly publicUrl: string, private readonly now: () => Date = () => new Date()) {}
  start(tickMs = 60_000): void { if (this.timer) return; this.timer = setInterval(() => void this.tick(), tickMs); this.timer.unref?.(); }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }
  async tick(): Promise<number> {
    if (this.busy) return 0;
    this.busy = true;
    let n = 0;
    try {
      const now = this.now();
      const due = (await this.db.query(`SELECT * FROM saved_reports WHERE schedule_enabled AND next_send_at <= $1 ORDER BY next_send_at LIMIT 20`, [now])).rows as any[];
      for (const row of due) {
        // Move the next time first, so a slow or failing send is not repeated every minute.
        await this.db.query(`UPDATE saved_reports SET next_send_at = $2 WHERE id = $1`, [row.id, nextSend(row, now)]);
        try {
          const out = await sendSavedReport(this.db, this.mailer, this.publicUrl, row, now);
          await this.db.query(`UPDATE saved_reports SET last_sent_at = $2, last_error = $3 WHERE id = $1`, [row.id, now, out.problems.length ? out.problems.join(' ').slice(0, 500) : null]);
        } catch (e) {
          await this.db.query(`UPDATE saved_reports SET last_error = $2 WHERE id = $1`, [row.id, (e instanceof Error ? e.message : String(e)).slice(0, 500)]);
        }
        n++;
      }
    } finally { this.busy = false; }
    return n;
  }
}
