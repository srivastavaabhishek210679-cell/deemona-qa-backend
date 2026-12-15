import type { Mailer, MailMessage } from '../auth/mailer.js';
import { isPrivateTarget } from '../api/targets.js';
import type { Db } from '../db/index.js';
import type { ManagedRun } from './manager.js';

export interface AlertSettings {
  emails: string[];
  webhookUrl: string | null;
  onFailure: boolean;
  onRecovery: boolean;
  scheduledOnly: boolean;
  lastSentAt: Date | null;
  lastError: string | null;
}

export const NO_ALERTS: AlertSettings = { emails: [], webhookUrl: null, onFailure: true, onRecovery: true, scheduledOnly: false, lastSentAt: null, lastError: null };

export class AlertStore {
  constructor(private readonly db: Db, private readonly tenantId: string) {}

  async get(): Promise<AlertSettings> {
    const { rows } = await this.db.query('SELECT * FROM alert_settings WHERE tenant_id = $1', [this.tenantId]);
    const r = rows[0] as any;
    if (!r) return { ...NO_ALERTS };
    let emails: string[] = [];
    try { emails = JSON.parse(r.emails); } catch { /* keep empty */ }
    return {
      emails, webhookUrl: r.webhook_url, onFailure: r.on_failure, onRecovery: r.on_recovery, scheduledOnly: r.scheduled_only,
      lastSentAt: r.last_sent_at ? new Date(r.last_sent_at) : null, lastError: r.last_error,
    };
  }

  async put(s: Pick<AlertSettings, 'emails' | 'webhookUrl' | 'onFailure' | 'onRecovery' | 'scheduledOnly'>): Promise<void> {
    await this.db.query(
      `INSERT INTO alert_settings (tenant_id, emails, webhook_url, on_failure, on_recovery, scheduled_only, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6, now())
       ON CONFLICT (tenant_id) DO UPDATE SET emails = EXCLUDED.emails, webhook_url = EXCLUDED.webhook_url,
         on_failure = EXCLUDED.on_failure, on_recovery = EXCLUDED.on_recovery, scheduled_only = EXCLUDED.scheduled_only, updated_at = now()`,
      [this.tenantId, JSON.stringify(s.emails), s.webhookUrl, s.onFailure, s.onRecovery, s.scheduledOnly],
    );
  }

  async recordDelivery(error: string | null): Promise<void> {
    await this.db.query(
      `UPDATE alert_settings SET last_sent_at = CASE WHEN $2::text IS NULL THEN now() ELSE last_sent_at END, last_error = $2 WHERE tenant_id = $1`,
      [this.tenantId, error],
    );
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export interface AlerterOptions {
  db: Db;
  mailer: Mailer;
  /** The dashboard's address, for the report link. */
  publicUrl: string;
  fetchImpl?: typeof fetch;
  /** A hosted copy refuses to send to local or private addresses. */
  blockPrivateTargets?: boolean;
}

/** Tells people when a run finds failures, and when a failing application is passing again. */
export class Alerter {
  constructor(private readonly o: AlerterOptions) {}

  /** The dashboard's address, for links in messages. */
  get publicUrl(): string { return this.o.publicUrl; }

  /** Checks a web address the person typed for the alert webhook. Returns a problem, or null. */
  checkWebhook(url: string): string | null {
    let u: URL;
    try { u = new URL(url); } catch { return 'That is not a web address.'; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return 'The webhook must start with https://.';
    if (this.o.blockPrivateTargets && isPrivateTarget(url)) return 'This copy cannot send to local or private addresses.';
    return null;
  }

  async afterRun(run: ManagedRun): Promise<void> {
    if (run.kind !== 'run' || run.state === 'cancelled' || run.state === 'queued') return;
    const store = new AlertStore(this.o.db, run.tenantId);
    const s = await store.get();
    if (!s.emails.length && !s.webhookUrl) return;
    if (s.scheduledOnly && run.trigger !== 'schedule') return;

    const results = run.outcome?.summary.results ?? [];
    const failing = results.filter((r) => r.status === 'fail');
    const blocked = results.filter((r) => r.status === 'blocked').length;
    const didNotFinish = run.state === 'failed';
    const passed = results.filter((r) => r.status === 'pass').length;
    const link = run.runId ? `${this.o.publicUrl.replace(/\/$/, '')}/report/${run.runId}` : '';
    const label = run.trigger === 'schedule' ? `scheduled run${run.scheduleName ? ` "${run.scheduleName}"` : ''}` : 'run';

    if (didNotFinish || failing.length) {
      if (!s.onFailure) return;
      const subject = didNotFinish ? `Deemona QA: the ${label} of ${run.applicationName} did not finish` : `Deemona QA: ${failing.length} failing in ${run.applicationName}`;
      const lines = [
        didNotFinish ? `The ${label} of ${run.applicationName} stopped before it finished: ${run.error ?? 'unknown error'}.` : `The ${label} of ${run.applicationName} found ${failing.length} failing case${failing.length === 1 ? '' : 's'}.`,
        `${passed} passed, ${failing.length} failed${blocked ? `, ${blocked} blocked` : ''}.`,
        ...failing.slice(0, 8).map((r) => `- ${r.scenarioId}: ${r.message.replace(/\s+/g, ' ').slice(0, 200)}`),
        ...(failing.length > 8 ? [`- and ${failing.length - 8} more`] : []),
        ...(link ? [`Report (sign in to open): ${link}`] : []),
      ];
      await this.deliver(run.tenantId, s, subject, lines);
      return;
    }
    if (s.onRecovery && run.state === 'finished' && results.length && (await this.previousFailures(run)) > 0) {
      await this.deliver(run.tenantId, s, `Deemona QA: ${run.applicationName} is passing again`, [
        `The ${label} of ${run.applicationName} passed all ${passed} case${passed === 1 ? '' : 's'} it ran. The previous run had failures.`,
        ...(link ? [`Report (sign in to open): ${link}`] : []),
      ]);
    }
  }

  /** Failures in the run just before this one for the same application. */
  private async previousFailures(run: ManagedRun): Promise<number> {
    if (!run.runId) return 0;
    const { rows } = await this.o.db.query(
      `SELECT count(rr.*) FILTER (WHERE rr.status = 'fail')::int AS fails
         FROM runs r LEFT JOIN run_results rr ON rr.run_id = r.id
        WHERE r.tenant_id = $1 AND r.application_id = $2 AND r.status = 'completed' AND r.id <> $3
          AND r.created_at < (SELECT created_at FROM runs WHERE id = $3)
        GROUP BY r.id ORDER BY max(r.created_at) DESC LIMIT 1`,
      [run.tenantId, run.applicationId, run.runId],
    );
    return Number((rows[0] as any)?.fails ?? 0);
  }

  async sendTest(tenantId: string, by: string): Promise<{ sent: string[]; problems: string[] }> {
    const s = await new AlertStore(this.o.db, tenantId).get();
    if (!s.emails.length && !s.webhookUrl) return { sent: [], problems: ['Add an email address or a webhook first, and save.'] };
    return this.deliver(tenantId, s, 'Deemona QA: test alert', [`This is a test alert, sent by ${by}. If you can read it, failure alerts will reach you here.`]);
  }

  /** A message a person chose to send, e.g. about one failure, to the people they picked. */
  async notify(tenantId: string, to: { emails: string[]; webhook: boolean }, subject: string, lines: string[]): Promise<{ sent: string[]; problems: string[] }> {
    const s = await new AlertStore(this.o.db, tenantId).get();
    return this.deliver(tenantId, { ...s, emails: [...new Set(to.emails)].slice(0, 50), webhookUrl: to.webhook ? s.webhookUrl : null }, subject, lines);
  }

  private async deliver(tenantId: string, s: AlertSettings, subject: string, lines: string[]): Promise<{ sent: string[]; problems: string[] }> {
    const text = `${subject}\n\n${lines.join('\n')}`;
    const sent: string[] = [];
    const problems: string[] = [];
    for (const to of s.emails) {
      const m: MailMessage = {
        to, subject, text: `${lines.join('\n')}\n\nDeemona QA`,
        html: `<div style="font:15px/1.5 system-ui,Segoe UI,Arial,sans-serif;color:#1b2430;max-width:560px">${lines.map((l) => `<p style="margin:0 0 8px">${esc(l)}</p>`).join('')}<p style="color:#6b7686;font-size:13px">Deemona QA</p></div>`,
      };
      try { await this.o.mailer.send(m); sent.push(to); } catch (e) { problems.push(`${to}: ${e instanceof Error ? e.message : String(e)}`); }
    }
    if (s.webhookUrl) {
      const bad = this.checkWebhook(s.webhookUrl);
      if (bad) problems.push(`Webhook: ${bad}`);
      else {
        try {
          // "text" is what Slack reads, "content" is what Discord reads.
          const res = await (this.o.fetchImpl ?? fetch)(s.webhookUrl, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, content: text.slice(0, 1900) }), signal: AbortSignal.timeout(10_000),
          });
          if (res.ok) sent.push('webhook'); else problems.push(`Webhook: the address answered HTTP ${res.status}.`);
        } catch (e) {
          problems.push(`Webhook: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
    await new AlertStore(this.o.db, tenantId).recordDelivery(problems.length ? problems.join(' ').slice(0, 300) : null).catch(() => undefined);
    return { sent, problems };
  }
}
