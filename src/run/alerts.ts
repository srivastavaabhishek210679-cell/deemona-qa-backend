import type { Mailer, MailMessage } from '../auth/mailer.js';
import { isPrivateTarget } from '../api/targets.js';
import type { Db } from '../db/index.js';
import type { Vault } from '../crypto/vault.js';
import type { ManagedRun } from './manager.js';

export const ALERT_EVENTS = ['run_completed', 'failure', 'recovery', 'defect', 'approval'] as const;
export const ALERT_CHANNELS = ['email', 'slack', 'teams', 'webhook', 'inapp'] as const;
export type AlertEvent = (typeof ALERT_EVENTS)[number];
export type AlertChannel = (typeof ALERT_CHANNELS)[number];
export type EventMatrix = Record<AlertEvent, Record<AlertChannel, boolean>>;
const all = (on: boolean) => Object.fromEntries(ALERT_CHANNELS.map((c) => [c, on])) as Record<AlertChannel, boolean>;
/** Failures and recoveries go everywhere (as before); the rest start quiet except in the app. */
export const DEFAULT_EVENTS: EventMatrix = {
  run_completed: { ...all(false), inapp: true },
  failure: all(true),
  recovery: all(true),
  defect: { ...all(false), slack: true, teams: true, inapp: true },
  approval: { ...all(false), email: true, inapp: true },
};
export function normaliseEvents(raw: unknown): EventMatrix {
  const out = JSON.parse(JSON.stringify(DEFAULT_EVENTS)) as EventMatrix;
  if (raw && typeof raw === 'object') for (const e of ALERT_EVENTS) for (const c of ALERT_CHANNELS) {
    const v = (raw as any)[e]?.[c];
    if (typeof v === 'boolean') out[e][c] = v;
  }
  return out;
}

export interface AlertSettings {
  emails: string[];
  /** A plain webhook (any service). Kept sealed when the store has the vault. */
  webhookUrl: string | null;
  slackUrl: string | null;
  teamsUrl: string | null;
  events: EventMatrix;
  onFailure: boolean;
  onRecovery: boolean;
  scheduledOnly: boolean;
  lastSentAt: Date | null;
  lastError: string | null;
}

export const NO_ALERTS: AlertSettings = { emails: [], webhookUrl: null, slackUrl: null, teamsUrl: null, events: DEFAULT_EVENTS, onFailure: true, onRecovery: true, scheduledOnly: false, lastSentAt: null, lastError: null };

/** The last four characters of a saved address, so a person can tell which one it is without seeing it. */
export const hint = (url: string | null) => (url ? '…' + url.slice(-4) : null);

export class AlertStore {
  constructor(private readonly db: Db, private readonly tenantId: string, private readonly vault?: Vault) {}

  private open(sealed: string | null): string | null {
    if (!sealed || !this.vault) return null;
    try { return this.vault.open(this.tenantId, JSON.parse(sealed)); } catch { return null; }
  }
  private seal(url: string | null): string | null {
    return url && this.vault ? JSON.stringify(this.vault.seal(this.tenantId, url)) : null;
  }

  async get(): Promise<AlertSettings> {
    const { rows } = await this.db.query('SELECT * FROM alert_settings WHERE tenant_id = $1', [this.tenantId]);
    const r = rows[0] as any;
    if (!r) return { ...NO_ALERTS, events: normaliseEvents(null) };
    let emails: string[] = [];
    try { emails = JSON.parse(r.emails); } catch { /* keep empty */ }
    return {
      emails, webhookUrl: this.open(r.webhook_sealed) ?? r.webhook_url ?? null, slackUrl: this.open(r.slack_sealed), teamsUrl: this.open(r.teams_sealed),
      events: normaliseEvents(r.events), onFailure: r.on_failure, onRecovery: r.on_recovery, scheduledOnly: r.scheduled_only,
      lastSentAt: r.last_sent_at ? new Date(r.last_sent_at) : null, lastError: r.last_error,
    };
  }

  /**
   * Saves the settings. For each address, undefined keeps what is saved and null removes it. With the vault,
   * addresses are stored sealed and the old plain column is cleared.
   */
  async put(s: Pick<AlertSettings, 'emails' | 'onFailure' | 'onRecovery' | 'scheduledOnly'> & { webhookUrl?: string | null; slackUrl?: string | null; teamsUrl?: string | null; events?: EventMatrix }): Promise<void> {
    const cur = await this.get();
    const pick = (k: 'webhookUrl' | 'slackUrl' | 'teamsUrl') => (s[k] === undefined ? cur[k] : s[k] || null);
    const webhook = pick('webhookUrl'), slack = pick('slackUrl'), teams = pick('teamsUrl');
    await this.db.query(
      `INSERT INTO alert_settings (tenant_id, emails, webhook_url, webhook_sealed, slack_sealed, teams_sealed, events, on_failure, on_recovery, scheduled_only, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
       ON CONFLICT (tenant_id) DO UPDATE SET emails = EXCLUDED.emails, webhook_url = EXCLUDED.webhook_url, webhook_sealed = EXCLUDED.webhook_sealed,
         slack_sealed = EXCLUDED.slack_sealed, teams_sealed = EXCLUDED.teams_sealed, events = EXCLUDED.events,
         on_failure = EXCLUDED.on_failure, on_recovery = EXCLUDED.on_recovery, scheduled_only = EXCLUDED.scheduled_only, updated_at = now()`,
      [this.tenantId, JSON.stringify(s.emails), this.vault ? null : webhook, this.seal(webhook), this.seal(slack), this.seal(teams),
        JSON.stringify(s.events ?? cur.events), s.onFailure, s.onRecovery, s.scheduledOnly],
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
  /** Opens the sealed Slack, Teams and webhook addresses. */
  vault?: Vault;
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

  private store(tenantId: string) { return new AlertStore(this.o.db, tenantId, this.o.vault); }

  /** Checks a Slack or Teams incoming-webhook address. */
  checkChannel(kind: 'slack' | 'teams', url: string): string | null {
    const bad = this.checkWebhook(url);
    if (bad) return bad;
    const host = new URL(url).hostname.toLowerCase();
    if (new URL(url).protocol !== 'https:') return 'Use the https:// address the service gives you.';
    if (kind === 'slack' && host !== 'hooks.slack.com') return 'A Slack incoming webhook starts with https://hooks.slack.com/.';
    if (kind === 'teams' && !/(\.webhook\.office\.com|\.logic\.azure\.com|\.environment\.api\.powerplatform\.com|^outlook\.office\.com)$/.test(host)) return 'Use the Teams workflow or incoming-webhook address (it ends in webhook.office.com, logic.azure.com or powerplatform.com).';
    return null;
  }

  async afterRun(run: ManagedRun): Promise<void> {
    if (run.kind !== 'run' || run.state === 'cancelled' || run.state === 'queued') return;
    const store = this.store(run.tenantId);
    const s = await store.get();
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
      await this.deliver(run.tenantId, this.forEvent(s, 'failure'), subject, lines);
      return;
    }
    if (s.onRecovery && run.state === 'finished' && results.length && (await this.previousFailures(run)) > 0) {
      await this.deliver(run.tenantId, this.forEvent(s, 'recovery'), `Deemona QA: ${run.applicationName} is passing again`, [
        `The ${label} of ${run.applicationName} passed all ${passed} case${passed === 1 ? '' : 's'} it ran. The previous run had failures.`,
        ...(link ? [`Report (sign in to open): ${link}`] : []),
      ]);
      return;
    }
    if (run.state === 'finished') {
      await this.deliver(run.tenantId, this.forEvent(s, 'run_completed'), `Deemona QA: ${run.applicationName} run finished`, [
        `The ${label} of ${run.applicationName} finished: ${passed} passed${blocked ? `, ${blocked} blocked` : ''}.`,
        ...(link ? [`Report (sign in to open): ${link}`] : []),
      ], true);
    }
  }

  /** Only the channels this event is switched on for. */
  private forEvent(s: AlertSettings, e: AlertEvent, emails?: string[]): AlertSettings {
    const m = s.events[e];
    return { ...s, emails: m.email ? (emails ?? s.emails) : [], slackUrl: m.slack ? s.slackUrl : null, teamsUrl: m.teams ? s.teamsUrl : null, webhookUrl: m.webhook ? s.webhookUrl : null };
  }

  /** A defect was raised or changed, or something waits for approval. Approval emails go to the people who can approve. */
  async event(tenantId: string, e: 'defect' | 'approval', subject: string, lines: string[], approverEmails?: string[]): Promise<void> {
    const s = await this.store(tenantId).get();
    await this.deliver(tenantId, this.forEvent(s, e, e === 'approval' ? approverEmails ?? [] : undefined), subject, lines, true).catch(() => undefined);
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
    const s = await this.store(tenantId).get();
    if (!s.emails.length && !s.webhookUrl && !s.slackUrl && !s.teamsUrl) return { sent: [], problems: ['Add an email address, Slack, Teams or a webhook first, and save.'] };
    return this.deliver(tenantId, s, 'Deemona QA: test alert', [`This is a test alert, sent by ${by}. If you can read it, failure alerts will reach you here.`]);
  }

  /** What is set up to send to: used by the notification screens. */
  async configured(tenantId: string): Promise<{ emails: string[]; slack: boolean; teams: boolean; webhook: boolean; lastSentAt: Date | null; lastError: string | null }> {
    const a = await this.store(tenantId).get();
    return { emails: a.emails, slack: Boolean(a.slackUrl), teams: Boolean(a.teamsUrl), webhook: Boolean(a.webhookUrl), lastSentAt: a.lastSentAt, lastError: a.lastError };
  }

  /**
   * Sends one message to chosen channels and says how each went. Email goes to the addresses given; Slack, Teams and
   * the webhook use the saved addresses. A channel that is not set up is left out of the answer.
   */
  async dispatch(tenantId: string, want: { emails?: string[]; slack?: boolean; teams?: boolean; webhook?: boolean }, subject: string, lines: string[]): Promise<{ channel: 'email' | 'slack' | 'teams' | 'webhook'; ok: boolean; error: string; recipients?: string[] }[]> {
    const s = await this.store(tenantId).get();
    const none = { ...s, emails: [], slackUrl: null, teamsUrl: null, webhookUrl: null };
    const out: { channel: 'email' | 'slack' | 'teams' | 'webhook'; ok: boolean; error: string; recipients?: string[] }[] = [];
    const one = async (channel: 'email' | 'slack' | 'teams' | 'webhook', st: AlertSettings, recipients?: string[]) => {
      const r = await this.deliver(tenantId, st, subject, lines, true);
      out.push({ channel, ok: r.problems.length === 0 && r.sent.length > 0, error: r.problems.join(' ').slice(0, 300), recipients });
    };
    if (want.emails?.length) await one('email', { ...none, emails: [...new Set(want.emails)].slice(0, 100) }, want.emails);
    if (want.slack && s.slackUrl) await one('slack', { ...none, slackUrl: s.slackUrl });
    if (want.teams && s.teamsUrl) await one('teams', { ...none, teamsUrl: s.teamsUrl });
    if (want.webhook && s.webhookUrl) await one('webhook', { ...none, webhookUrl: s.webhookUrl });
    const failed = out.filter((x) => !x.ok);
    await this.store(tenantId).recordDelivery(failed.length ? failed.map((x) => `${x.channel}: ${x.error}`).join(' ').slice(0, 300) : out.length ? null : (s.lastError ?? null)).catch(() => undefined);
    return out;
  }

  /** A message a person chose to send, e.g. about one failure, to the people they picked. */
  async notify(tenantId: string, to: { emails: string[]; webhook: boolean }, subject: string, lines: string[]): Promise<{ sent: string[]; problems: string[] }> {
    const s = await this.store(tenantId).get();
    return this.deliver(tenantId, { ...s, emails: [...new Set(to.emails)].slice(0, 50), webhookUrl: to.webhook ? s.webhookUrl : null, slackUrl: to.webhook ? s.slackUrl : null, teamsUrl: to.webhook ? s.teamsUrl : null }, subject, lines);
  }

  private async deliver(tenantId: string, s: AlertSettings, subject: string, lines: string[], quiet = false): Promise<{ sent: string[]; problems: string[] }> {
    if (!s.emails.length && !s.webhookUrl && !s.slackUrl && !s.teamsUrl) return { sent: [], problems: [] };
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
    const post = async (name: string, url: string, body: unknown) => {
      const bad = this.checkWebhook(url);
      if (bad) { problems.push(`${name}: ${bad}`); return; }
      try {
        const res = await (this.o.fetchImpl ?? fetch)(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
        if (res.ok) sent.push(name.toLowerCase()); else problems.push(`${name}: the address answered HTTP ${res.status}.`);
      } catch (e) { problems.push(`${name}: ${e instanceof Error ? e.message : String(e)}`); }
    };
    if (s.slackUrl) await post('Slack', s.slackUrl, { text: `*${subject}*\n${lines.join('\n')}` });
    if (s.teamsUrl) await post('Teams', s.teamsUrl, {
      type: 'message', text: text.slice(0, 2000),
      attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: { $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4',
        body: [{ type: 'TextBlock', text: subject, weight: 'Bolder', wrap: true }, ...lines.map((l) => ({ type: 'TextBlock', text: l, wrap: true, spacing: 'Small' }))] } }],
    });
    // Routine messages (a finished run, a defect) do not overwrite the last alert status unless they fail.
    if (!quiet || problems.length) await this.store(tenantId).recordDelivery(problems.length ? problems.join(' ').slice(0, 300) : null).catch(() => undefined);
    return { sent, problems };
  }
}
