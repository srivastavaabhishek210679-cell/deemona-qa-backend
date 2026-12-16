import type { Db } from '../db/index.js';
import type { NotificationService } from '../notify/service.js';
import type { Alerter } from './alerts.js';
import type { ScheduleRow } from './scheduleStore.js';

/**
 * What a schedule tells people. A completion notice goes to the schedule's team (or the person who set it up).
 * Missed and repeated-failure notices also go to the workspace's Slack, Teams and webhook, because nobody is
 * watching when a schedule silently stops working.
 */
export class ScheduleNotifier {
  constructor(private readonly db: Db, private readonly alerter: Alerter, private readonly feed?: NotificationService) {}

  /** The people who should hear about this schedule. */
  async recipients(s: Pick<ScheduleRow, 'tenantId' | 'notify' | 'createdBy' | 'updatedBy'>): Promise<string[]> {
    if (s.notify.teamId) {
      const rows = (await this.db.query(
        `SELECT u.email FROM team_members m JOIN teams t ON t.id = m.team_id JOIN users u ON u.id = m.user_id
          WHERE t.tenant_id = $1 AND t.id = $2 AND u.tenant_id = $1 AND u.disabled_at IS NULL`, [s.tenantId, s.notify.teamId])).rows as any[];
      return rows.map((r) => r.email as string);
    }
    const who = [s.updatedBy, s.createdBy].find((e) => /@/.test(e));
    if (!who) return [];
    const ok = (await this.db.query(`SELECT 1 FROM users WHERE tenant_id = $1 AND lower(email) = lower($2) AND disabled_at IS NULL`, [s.tenantId, who])).rows.length > 0;
    return ok ? [who] : [];
  }

  private async send(s: ScheduleRow, channels: boolean, subject: string, lines: string[]): Promise<void> {
    const emails = await this.recipients(s);
    if (!emails.length && !channels) return;
    await this.alerter.notify(s.tenantId, { emails, webhook: channels }, subject, lines).catch(() => undefined);
  }

  async missed(s: ScheduleRow, appName: string, note: string): Promise<void> {
    if (this.feed) {
      // The feed always records it; the schedule's own team is told when it asked to be; the workspace rule decides the shared channels.
      await this.feed.emit(s.tenantId, { kind: 'scheduled_missed', level: 'warning', severity: 'medium', ruleKind: 'scheduled_missed', title: 'Scheduled Run Missed', applicationId: s.applicationId, link: '/#/schedules',
        body: `"${s.name}" of ${appName} was due and did not start. ${note}`, dedupeKey: `sched_missed:${s.id}`, directEmails: s.notify.missed ? await this.recipients(s) : [] }).catch(() => undefined);
      return;
    }
    if (!s.notify.missed) return;
    await this.send(s, true, `Deemona QA: the schedule "${s.name}" did not run`, [`The scheduled run "${s.name}" of ${appName} was due and did not start.`, note, 'Open Scheduled Testing to see why and to run it now.']);
  }

  async repeated(s: ScheduleRow, appName: string, n: number, link: string): Promise<void> {
    if (this.feed) {
      await this.feed.emit(s.tenantId, { kind: 'schedule_repeated', level: 'failure', severity: 'high', ruleKind: 'run_failed', facts: { failed: 1 }, title: `"${s.name}" has failed ${n} times in a row`, applicationId: s.applicationId, link: link || '/#/schedules',
        body: `The scheduled run "${s.name}" of ${appName} has failed its last ${n} runs. Someone should look at it before the next release.`, dedupeKey: `sched_repeat:${s.id}`, directEmails: s.notify.repeated ? await this.recipients(s) : [] }).catch(() => undefined);
      return;
    }
    if (!s.notify.repeated) return;
    await this.send(s, true, `Deemona QA: "${s.name}" has failed ${n} times in a row`, [`The scheduled run "${s.name}" of ${appName} has failed its last ${n} runs.`, 'Someone should look at it before it keeps failing quietly.', ...(link ? [`Latest report (sign in to open): ${link}`] : [])]);
  }

  async finished(s: ScheduleRow, appName: string, status: 'passing' | 'failing' | 'failed', note: string, link: string): Promise<void> {
    if (status === 'passing' ? !s.notify.success : !s.notify.failure) return;
    const subject = status === 'passing' ? `Deemona QA: "${s.name}" passed` : status === 'failed' ? `Deemona QA: "${s.name}" did not finish` : `Deemona QA: "${s.name}" has failures`;
    await this.send(s, false, subject, [`The scheduled run "${s.name}" of ${appName}: ${note}`, ...(s.generateReport && link ? [`Report (sign in to open): ${link}`] : [])]);
  }
}
