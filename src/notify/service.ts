import { randomUUID } from 'node:crypto';
import { allowedApps, loadPolicy } from '../access/policy.js';
import { isPrivateTarget } from '../api/targets.js';
import type { Db } from '../db/index.js';
import type { IntegrationService } from '../integrations/service.js';
import { ConflictError, NotFoundError } from '../registry/service.js';
import type { Alerter } from '../run/alerts.js';
import type { ManagedRun, RunManager } from '../run/manager.js';
import { nextRunAt, occurrences } from '../run/schedule.js';
import {
  CATEGORIES, categoryOf, conditionText, DEFAULT_CHANNELS, DEFAULT_RULES, higher, KIND_CATEGORY, normalisePrefs, normaliseSettings, SEVERITY_RANK,
  type Category, type Channel, type ChannelFlags, type FeedItem, type Level, type NotificationSettings, type Prefs, type RuleKind, type RuleRow, type Severity, type Viewer,
} from './model.js';

export interface Emit {
  kind: string;
  level: Level;
  /** Used when no rule matches; a matching rule's severity wins. */
  severity?: Severity;
  title: string;
  body?: string | ((rules: RuleRow[]) => string);
  applicationId?: string | null;
  runId?: string | null;
  ref?: string;
  link?: string;
  dedupeKey?: string;
  /** Which kind of alert rule decides where this goes. Without one it only appears in the app. */
  ruleKind?: RuleKind;
  /** What the rule's thresholds are compared with. */
  facts?: { failed?: number; total?: number; failRatePct?: number; minutes?: number; consecutiveFailures?: number; defectSeverity?: string; recovery?: boolean };
  /** With ruleKind: record nothing (not even in the feed) unless a rule matches. */
  onlyIfRule?: boolean;
  /** Always emailed, whatever the rules say (a schedule's own team, the people who approve). */
  directEmails?: string[];
}

const rowRule = (r: any): RuleRow => ({
  id: r.id, tenantId: r.tenant_id, kind: r.kind, name: r.name, params: r.params ?? {}, severity: r.severity, enabled: r.enabled,
  channels: { ...DEFAULT_CHANNELS, ...(r.channels ?? {}), inapp: true }, appIds: r.app_ids ?? null, createdBy: r.created_by, updatedBy: r.updated_by,
  createdAt: new Date(r.created_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString(),
});

const SEV_ORDER = ['low', 'medium', 'high', 'critical'];
const sevOk = (have: string | undefined, need: string | undefined) => SEV_ORDER.indexOf(have ?? 'low') >= SEV_ORDER.indexOf(need ?? 'low');

function matches(r: RuleRow, e: Emit): boolean {
  if (!r.enabled) return false;
  if (r.appIds && e.applicationId && !r.appIds.includes(e.applicationId)) return false;
  if (r.appIds && !e.applicationId) return false;
  const f = e.facts ?? {}, p = r.params;
  switch (r.kind) {
    case 'run_failed': return f.recovery ? true : (f.failed ?? 0) >= Number(p.minFailures ?? 1);
    case 'high_failure_rate': return (f.failRatePct ?? 0) > Number(p.thresholdPct ?? 10) && (f.total ?? 0) >= Number(p.minCases ?? 0);
    case 'run_delay': return (f.minutes ?? 0) >= Number(p.maxMinutes ?? 30);
    case 'new_defect': return sevOk(f.defectSeverity, String(p.minSeverity ?? 'low'));
    case 'env_unavailable': return f.recovery ? true : (f.consecutiveFailures ?? 0) >= Number(p.failuresBeforeAlert ?? 2);
    case 'scheduled_missed': return true;
  }
}

const esc = (s: string) => s.replace(/'/g, "''");
const pad4 = (n: number) => String(n).padStart(4, '0');

export interface NotifyDeps {
  db: Db;
  alerter: Alerter;
  integrations?: IntegrationService;
  publicUrl: string;
  /** Whether outgoing email really leaves this server (false when it only prints to the console). */
  emailIsReal?: boolean;
  blockPrivateTargets?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export class NotificationService {
  private manager?: RunManager;
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private lastPrune = 0;
  private readonly now: () => Date;

  constructor(private readonly d: NotifyDeps) { this.now = d.now ?? (() => new Date()); }

  attachManager(m: RunManager): void { this.manager = m; }
  start(): void { if (this.timer) return; this.timer = setInterval(() => void this.tick(), 30_000); this.timer.unref?.(); }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  private get db(): Db { return this.d.db; }

  // ------------------------------------------------------------------ settings, rules, preferences
  async getSettings(t: string): Promise<NotificationSettings> {
    const r = (await this.db.query(`SELECT routing, dedupe_minutes, digest, weekly FROM notification_settings WHERE tenant_id = $1`, [t])).rows[0] as any;
    return normaliseSettings(r ?? null);
  }
  async putSettings(t: string, s: NotificationSettings, by: string): Promise<void> {
    await this.db.query(
      `INSERT INTO notification_settings (tenant_id, routing, dedupe_minutes, digest, weekly, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,$6, now())
       ON CONFLICT (tenant_id) DO UPDATE SET routing = EXCLUDED.routing, dedupe_minutes = EXCLUDED.dedupe_minutes, digest = EXCLUDED.digest, weekly = EXCLUDED.weekly, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [t, JSON.stringify(s.routing), s.dedupeMinutes, JSON.stringify(s.digest), JSON.stringify(s.weekly), by]);
  }

  async getPrefs(t: string, userId: string): Promise<Prefs> {
    const r = (await this.db.query(`SELECT prefs FROM notification_prefs WHERE user_id = $1 AND tenant_id = $2`, [userId, t])).rows[0] as any;
    return normalisePrefs(r?.prefs);
  }
  async putPrefs(t: string, userId: string, p: Prefs): Promise<void> {
    await this.db.query(`INSERT INTO notification_prefs (user_id, tenant_id, prefs, updated_at) VALUES ($1,$2,$3, now()) ON CONFLICT (user_id) DO UPDATE SET prefs = EXCLUDED.prefs, updated_at = now()`, [userId, t, JSON.stringify(p)]);
  }

  /** The six standard rules appear on first use. They start from what the workspace already chose under Settings. */
  async ensureRules(t: string): Promise<void> {
    if ((await this.db.query(`SELECT 1 FROM alert_rules WHERE tenant_id = $1 LIMIT 1`, [t])).rows.length) return;
    const legacy = (await this.db.query(`SELECT events, on_failure FROM alert_settings WHERE tenant_id = $1`, [t])).rows[0] as any;
    let ev: any = {};
    try { ev = typeof legacy?.events === 'string' ? JSON.parse(legacy.events) : legacy?.events ?? {}; } catch { /* defaults */ }
    for (const d of DEFAULT_RULES) {
      const m = (d.kind === 'new_defect' ? ev.defect : ev.failure) ?? {};
      const channels: ChannelFlags = { ...DEFAULT_CHANNELS, ...(typeof m.email === 'boolean' ? { email: m.email, slack: m.slack ?? true, teams: m.teams ?? true, webhook: m.webhook ?? false } : {}), inapp: true };
      const enabled = legacy && legacy.on_failure === false && (d.kind === 'run_failed' || d.kind === 'high_failure_rate') ? false : true;
      await this.db.query(`INSERT INTO alert_rules (tenant_id, kind, name, params, severity, enabled, channels, created_by, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,'system','system')`,
        [t, d.kind, d.name, JSON.stringify(d.params), d.severity, enabled, JSON.stringify(channels)]);
    }
  }
  async listRules(t: string): Promise<RuleRow[]> {
    await this.ensureRules(t);
    return ((await this.db.query(`SELECT * FROM alert_rules WHERE tenant_id = $1 ORDER BY array_position(ARRAY['run_failed','high_failure_rate','run_delay','new_defect','env_unavailable','scheduled_missed'], kind), created_at`, [t])).rows as any[]).map(rowRule);
  }
  async getRule(t: string, id: string): Promise<RuleRow> {
    const r = (await this.db.query(`SELECT * FROM alert_rules WHERE tenant_id = $1 AND id = $2`, [t, id])).rows[0];
    if (!r) throw new NotFoundError('Alert rule not found.');
    return rowRule(r);
  }
  async saveRule(t: string, id: string | null, v: { kind: RuleKind; name: string; params: Record<string, any>; severity: Severity; enabled: boolean; channels: ChannelFlags; appIds: string[] | null }, by: string): Promise<RuleRow> {
    await this.ensureRules(t);
    if (v.appIds?.length) {
      const n = Number(((await this.db.query(`SELECT count(*)::int AS n FROM applications WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [t, v.appIds])).rows[0] as any).n);
      if (n !== new Set(v.appIds).size) throw new NotFoundError('One of those applications is not in this workspace.');
    }
    const ch = JSON.stringify({ ...v.channels, inapp: true });
    if (id) {
      const cur = await this.getRule(t, id);
      if (cur.kind !== v.kind) throw new ConflictError('The kind of a rule cannot change. Create a new rule instead.');
      await this.db.query(`UPDATE alert_rules SET name=$3, params=$4, severity=$5, enabled=$6, channels=$7, app_ids=$8, updated_by=$9, updated_at=now() WHERE tenant_id=$1 AND id=$2`,
        [t, id, v.name, JSON.stringify(v.params), v.severity, v.enabled, ch, v.appIds?.length ? v.appIds : null, by]);
      return this.getRule(t, id);
    }
    if (Number(((await this.db.query(`SELECT count(*)::int AS n FROM alert_rules WHERE tenant_id = $1`, [t])).rows[0] as any).n) >= 40) throw new ConflictError('A workspace can have at most 40 alert rules.');
    const r = (await this.db.query(`INSERT INTO alert_rules (tenant_id, kind, name, params, severity, enabled, channels, app_ids, created_by, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9) RETURNING id`,
      [t, v.kind, v.name, JSON.stringify(v.params), v.severity, v.enabled, ch, v.appIds?.length ? v.appIds : null, by])).rows[0] as any;
    return this.getRule(t, r.id);
  }
  async deleteRule(t: string, id: string): Promise<RuleRow> {
    const r = await this.getRule(t, id);
    await this.db.query(`DELETE FROM alert_rules WHERE tenant_id = $1 AND id = $2`, [t, id]);
    return r;
  }

  // ------------------------------------------------------------------ emitting
  /** Records a notification, folds repeats together, and sends it where the matching rules and severity routing say. */
  async emit(t: string, e: Emit): Promise<{ id: string | null; deduplicated: boolean; severity: Severity }> {
    let rules: RuleRow[] = [];
    if (e.ruleKind) {
      await this.ensureRules(t);
      rules = (await this.listRules(t)).filter((r) => r.kind === e.ruleKind && matches(r, e));
      if (e.onlyIfRule && !rules.length) return { id: null, deduplicated: false, severity: e.severity ?? 'low' };
    }
    const severity: Severity = rules.reduce<Severity>((s, r) => higher(s, r.severity), e.severity ?? (rules[0]?.severity ?? 'low'));
    const settings = await this.getSettings(t);
    const body = typeof e.body === 'function' ? e.body(rules) : e.body ?? '';
    const now = this.now();

    if (e.dedupeKey && settings.dedupeMinutes > 0) {
      const dup = (await this.db.query(
        `UPDATE notifications SET occurrences = occurrences + 1, last_seen_at = $4, body = $5, link = CASE WHEN $6 <> '' THEN $6 ELSE link END, run_id = COALESCE($7, run_id), ref = CASE WHEN $8 <> '' THEN $8 ELSE ref END
          WHERE id = (SELECT id FROM notifications WHERE tenant_id = $1 AND dedupe_key = $2 AND resolved_at IS NULL AND last_seen_at >= $3 ORDER BY last_seen_at DESC LIMIT 1)
          RETURNING id`,
        [t, e.dedupeKey, new Date(now.getTime() - settings.dedupeMinutes * 60_000).toISOString(), now.toISOString(), body, e.link ?? '', e.runId ?? null, e.ref ?? ''])).rows[0] as any;
      if (dup) {
        if (rules.length || e.directEmails?.length) await this.db.query(`INSERT INTO notification_deliveries (tenant_id, notification_id, channel, target, mode, status, error, subject) VALUES ($1,$2,'email','repeat','immediate','deduplicated','Folded into the earlier notification.',$3)`, [t, dup.id, e.title]).catch(() => undefined);
        return { id: dup.id, deduplicated: true, severity };
      }
    }
    const n = (await this.db.query(
      `INSERT INTO notifications (tenant_id, kind, level, severity, title, body, application_id, run_id, ref, link, rule_id, dedupe_key, created_at, last_seen_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13) RETURNING id`,
      [t, e.kind, e.level, severity, e.title, body, e.applicationId ?? null, e.runId ?? null, e.ref ?? '', e.link ?? '', rules[0]?.id ?? null, e.dedupeKey ?? '', now.toISOString()])).rows[0] as any;

    // Where it goes: the matching rules' channels, plus any addresses that must always hear about it.
    const want: ChannelFlags = { email: false, slack: false, teams: false, webhook: false, sms: false, inapp: true };
    for (const r of rules) for (const c of ['email', 'slack', 'teams', 'webhook', 'sms'] as const) if (r.channels[c]) want[c] = true;
    const direct = [...new Set((e.directEmails ?? []).map((x) => x.toLowerCase()))];
    if (want.email || direct.length || want.slack || want.teams || want.webhook || want.sms) {
      await this.route(t, n.id, { title: e.title, body, link: e.link ?? '', severity, kind: e.kind, appId: e.applicationId ?? null }, want, direct).catch((err) => console.error('notify route failed:', err instanceof Error ? err.message : err));
    }
    return { id: n.id, deduplicated: false, severity };
  }

  private async route(t: string, notificationId: string, m: { title: string; body: string; link: string; severity: Severity; kind: string; appId: string | null }, want: ChannelFlags, direct: string[]): Promise<void> {
    const settings = await this.getSettings(t);
    const mode = settings.routing[m.severity];
    const now = this.now();
    const due = mode.mode === 'immediate' ? now : mode.mode === 'group' ? new Date(now.getTime() + (mode.windowMinutes ?? 15) * 60_000) : this.nextDigest(settings, now);
    const cfg = await this.d.alerter.configured(t);
    const rows: { channel: Channel; target: string; recipients: string[] }[] = [];
    const emails = want.email || direct.length ? await this.emailRecipients(t, categoryOf(m.kind), m.severity, m.appId, direct, want.email) : [];
    if (emails.length) rows.push({ channel: 'email', target: emails.length === 1 ? emails[0]! : `${emails.length} recipients`, recipients: emails });
    if (want.slack && cfg.slack) rows.push({ channel: 'slack', target: 'Slack channel', recipients: [] });
    if (want.teams && cfg.teams) rows.push({ channel: 'teams', target: 'Teams channel', recipients: [] });
    if (want.webhook && cfg.webhook) rows.push({ channel: 'webhook', target: 'Webhook', recipients: [] });
    if (want.sms && this.d.integrations && (await this.d.integrations.smsConnected(t))) rows.push({ channel: 'sms', target: 'SMS', recipients: [] });
    const ids: string[] = [];
    for (const r of rows) {
      const id = (await this.db.query(
        `INSERT INTO notification_deliveries (tenant_id, notification_id, channel, target, recipients, mode, status, due_at, subject) VALUES ($1,$2,$3,$4,$5,$6,'queued',$7,$8) RETURNING id`,
        [t, notificationId, r.channel, r.target, JSON.stringify(r.recipients), mode.mode, due.toISOString(), m.title])).rows[0] as any;
      ids.push(id.id);
    }
    if (mode.mode === 'immediate' && ids.length) await this.sendQueued(t, ids);
  }

  /** Workspace addresses, people who asked for email, and addresses that must always be told. Nobody gets news about an application they cannot see. */
  private async emailRecipients(t: string, category: Category, severity: Severity, appId: string | null, direct: string[], useRules: boolean): Promise<string[]> {
    const out = new Set<string>(direct);
    if (!useRules) return [...out];
    const cfg = await this.d.alerter.configured(t);
    const policy = await loadPolicy(this.db, t);
    const users = (await this.db.query(
      `SELECT u.id, u.email, u.role, p.prefs FROM users u LEFT JOIN notification_prefs p ON p.user_id = u.id WHERE u.tenant_id = $1 AND u.disabled_at IS NULL`, [t])).rows as any[];
    const byEmail = new Map(users.map((u) => [String(u.email).toLowerCase(), u]));
    const sees = async (u: any) => { if (!appId) return true; const a = await allowedApps(this.db, t, u.id, u.role, policy); return !a || a.includes(appId); };
    const strong = SEVERITY_RANK[severity] >= SEVERITY_RANK.high;
    for (const raw of cfg.emails) {
      const email = raw.toLowerCase();
      const u = byEmail.get(email);
      if (u) {
        const pr = normalisePrefs(u.prefs);
        if (!strong && pr.categories[category] === false) continue;
        if (!(await sees(u))) continue;
      }
      out.add(email);
    }
    for (const u of users) {
      const pr = normalisePrefs(u.prefs);
      if (pr.email && pr.categories[category] && (await sees(u))) out.add(String(u.email).toLowerCase());
    }
    return [...out];
  }

  private nextDigest(s: NotificationSettings, now: Date): Date {
    return nextRunAt({ kind: 'daily', timeOfDay: s.digest.time, weekdays: [], timezone: s.digest.timezone }, now);
  }

  // ------------------------------------------------------------------ sending
  /** Sends queued delivery rows, merged into one message per channel and recipient list. */
  private async sendQueued(t: string, ids: string[], claim = false): Promise<void> {
    const rows = (await this.db.query(
      `SELECT d.*, n.title AS n_title, n.body AS n_body, n.link AS n_link, n.severity AS n_severity, n.occurrences AS n_occ
         FROM notification_deliveries d LEFT JOIN notifications n ON n.id = d.notification_id WHERE d.tenant_id = $1 AND d.id = ANY($2::uuid[]) ORDER BY d.created_at`, [t, ids])).rows as any[];
    const groups = new Map<string, any[]>();
    for (const r of rows) {
      const k = `${r.channel}|${r.mode}|${JSON.stringify([...(r.recipients ?? [])].sort())}`;
      groups.set(k, [...(groups.get(k) ?? []), r]);
    }
    for (const items of groups.values()) {
      const batch = randomUUID();
      const gid = items.map((x) => x.id as string);
      if (claim) {
        // Whoever moves these rows out of "due" owns them; a crash makes them due again after ten minutes.
        const got = (await this.db.query(
          `UPDATE notification_deliveries SET batch_id = $2, due_at = $3::timestamptz + interval '10 minutes', attempts = attempts + 1 WHERE id = ANY($1::uuid[]) AND status IN ('queued','failed') AND due_at <= $3 RETURNING id`, [gid, batch, this.now().toISOString()])).rows as any[];
        if (!got.length) continue;
        items.splice(0, items.length, ...items.filter((x) => got.some((g) => g.id === x.id)));
      } else await this.db.query(`UPDATE notification_deliveries SET batch_id = $2, attempts = attempts + 1 WHERE id = ANY($1::uuid[])`, [gid, batch]);
      const ch = items[0].channel as Channel;
      const { subject, lines } = this.compose(items);
      let ok = false, error = '';
      try {
        if (ch === 'sms') {
          const r = await this.d.integrations?.sms(t, `${subject}${lines[0] ? ': ' + lines[0] : ''}`.slice(0, 600));
          ok = Boolean(r?.ok); error = r?.error || (r && !r.configured ? 'No SMS tool is connected.' : '');
        } else {
          const res = await this.d.alerter.dispatch(t, ch === 'email' ? { emails: items[0].recipients } : { [ch]: true } as any, subject, lines);
          const x = res.find((y) => y.channel === ch);
          ok = Boolean(x?.ok); error = x?.error || (!x ? 'This channel is no longer set up.' : '');
        }
      } catch (e) { error = e instanceof Error ? e.message : String(e); }
      const final = items.map((x) => x.id as string);
      if (ok) await this.db.query(`UPDATE notification_deliveries SET status = 'sent', sent_at = now(), error = '' WHERE id = ANY($1::uuid[])`, [final]);
      else await this.db.query(`UPDATE notification_deliveries SET status = 'failed', error = $2, due_at = $3::timestamptz + interval '5 minutes' WHERE id = ANY($1::uuid[])`, [final, error.slice(0, 300) || 'Could not be sent.', this.now().toISOString()]);
    }
  }

  private compose(items: any[]): { subject: string; lines: string[] } {
    const link = (l: string) => (l ? (/^https?:/.test(l) ? l : `${this.d.publicUrl.replace(/\/$/, '')}${l}`) : '');
    if (items.length === 1 && items[0].mode !== 'digest') {
      const x = items[0];
      return { subject: `Deemona QA: ${x.n_title ?? x.subject}`, lines: [x.n_body ?? '', ...(link(x.n_link ?? '') ? [`Open (sign in first): ${link(x.n_link)}`] : [])].filter(Boolean) };
    }
    const digest = items[0].mode === 'digest';
    const lines = items.map((x) => `• [${x.n_severity ?? 'info'}] ${x.n_title ?? x.subject}${x.n_body ? ' — ' + String(x.n_body).replace(/\s+/g, ' ').slice(0, 160) : ''}`);
    return { subject: digest ? `Deemona QA: daily digest (${items.length} notification${items.length === 1 ? '' : 's'})` : `Deemona QA: ${items.length} notifications`, lines: [...lines.slice(0, 40), ...(items.length > 40 ? [`…and ${items.length - 40} more in the Notifications feed.`] : []), `Open the feed: ${this.d.publicUrl.replace(/\/$/, '')}/#/notifications`] };
  }

  /** Sends what has become due: grouped messages, the daily digest, and retries of failed sends. */
  async flush(): Promise<number> {
    const due = (await this.db.query(
      `SELECT id, tenant_id FROM notification_deliveries
        WHERE due_at <= $1 AND ((status = 'queued' AND mode IN ('group','digest','immediate')) OR (status = 'failed' AND attempts < 3 AND created_at > $1::timestamptz - interval '2 hours')) ORDER BY created_at LIMIT 400`, [this.now().toISOString()])).rows as any[];
    const byTenant = new Map<string, string[]>();
    for (const r of due) byTenant.set(r.tenant_id, [...(byTenant.get(r.tenant_id) ?? []), r.id]);
    for (const [t, ids] of byTenant) await this.sendQueued(t, ids, true).catch((e) => console.error('notify flush failed:', e instanceof Error ? e.message : e));
    return due.length;
  }

  async retry(t: string, id: string): Promise<void> {
    const r = (await this.db.query(`SELECT status FROM notification_deliveries WHERE tenant_id = $1 AND id = $2`, [t, id])).rows[0] as any;
    if (!r) throw new NotFoundError('Delivery not found.');
    if (r.status !== 'failed') throw new ConflictError('Only a failed delivery can be sent again.');
    await this.db.query(`UPDATE notification_deliveries SET due_at = $2 WHERE id = $1`, [id, this.now().toISOString()]);
    await this.sendQueued(t, [id], true);
  }

  // ------------------------------------------------------------------ run events
  async runNumber(t: string, runId: string | undefined): Promise<number> {
    if (!runId) return 0;
    const r = (await this.db.query(`SELECT count(*)::int AS n FROM runs WHERE tenant_id = $1 AND (created_at, id) <= (SELECT created_at, id FROM runs WHERE id = $2)`, [t, runId])).rows[0] as any;
    return Number(r?.n ?? 0);
  }
  private reportLink = (runId?: string) => (runId ? `${this.d.publicUrl.replace(/\/$/, '')}/report/${runId}` : '');

  async runStarted(run: ManagedRun): Promise<void> {
    if (run.kind !== 'run') return;
    const sched = Boolean(run.scheduleId);
    await this.emit(run.tenantId, {
      kind: sched ? 'scheduled_started' : 'run_started', level: 'info', title: `${sched ? 'Scheduled Run' : 'Test Run'} Started`,
      body: `${run.applicationName}${run.meta?.name ? ' – ' + run.meta.name : ''} started: ${run.total} test case${run.total === 1 ? '' : 's'}.`,
      applicationId: run.applicationId, link: '/#/runs',
    }).catch(() => undefined);
  }

  /** A run ended: say so in the feed, and send failures, a high failure rate and recoveries where the rules say. */
  async runFinished(run: ManagedRun): Promise<void> {
    if (run.kind !== 'run' || run.state === 'cancelled' || run.state === 'queued') return;
    const t = run.tenantId;
    const results = run.outcome?.summary.results ?? [];
    const failing = results.filter((r) => r.status === 'fail');
    const total = results.length;
    const passed = results.filter((r) => r.status === 'pass').length;
    const blocked = results.filter((r) => r.status === 'blocked').length;
    const did = run.state !== 'failed';
    const no = await this.runNumber(t, run.runId);
    const ref = no ? 'RUN-' + pad4(no) : '';
    const sched = Boolean(run.scheduleId);
    const label = sched ? 'Scheduled Run' : 'Test Run';
    const name = run.meta?.name ? ` – ${run.meta.name}` : '';
    const base = { applicationId: run.applicationId, runId: run.runId ?? null, ref, link: this.reportLink(run.runId) };

    if (!did || failing.length) {
      const n = did ? failing.length : 1;
      const list = failing.slice(0, 3).map((r) => r.scenarioId).join(', ');
      await this.emit(t, {
        ...base, kind: 'run_failed', level: 'failure', severity: 'high', ruleKind: 'run_failed', facts: { failed: n, total },
        title: `${label} Failed${ref ? ' – ' + ref : ''}`, dedupeKey: `run_failed:${run.applicationId}`,
        body: did ? `${run.applicationName}${name}: ${n} test case${n === 1 ? '' : 's'} failed${list ? ' (' + list + (failing.length > 3 ? ', …' : '') + ')' : ''}. ${passed} passed${blocked ? ', ' + blocked + ' blocked' : ''}.` : `${run.applicationName}${name} did not finish: ${run.error ?? 'the runner stopped'}.`,
      });
      if (did && total > 0) {
        const rate = Math.round((failing.length / total) * 1000) / 10;
        await this.emit(t, {
          ...base, kind: 'high_failure_rate', level: 'warning', severity: 'medium', ruleKind: 'high_failure_rate', onlyIfRule: true, facts: { failRatePct: rate, total, failed: failing.length },
          title: 'High Failure Rate Detected', dedupeKey: `high_rate:${run.applicationId}`,
          body: (rules) => `${run.applicationName}: failure rate is ${rate}% (threshold: ${Math.min(...rules.map((r) => Number(r.params.thresholdPct ?? 10)))}%).`,
        });
      }
      return;
    }
    if (total && (await this.previousFailures(run)) > 0) {
      await this.resolveByKey(t, `run_failed:${run.applicationId}`, 'system');
      await this.emit(t, { ...base, kind: 'run_recovered', level: 'success', severity: 'medium', ruleKind: 'run_failed', facts: { recovery: true }, title: `${run.applicationName} is passing again${ref ? ' – ' + ref : ''}`, body: `The ${label.toLowerCase()}${name} passed all ${passed} case${passed === 1 ? '' : 's'}. The run before it had failures.` });
      return;
    }
    await this.emit(t, { ...base, kind: sched ? 'scheduled_completed' : 'run_completed', level: 'success', title: `${label} Completed${ref ? ' – ' + ref : ''}`, body: `${run.applicationName}${name}: ${passed} of ${total} passed${blocked ? ', ' + blocked + ' blocked' : ''}.` });
  }

  private async previousFailures(run: ManagedRun): Promise<number> {
    if (!run.runId) return 0;
    const { rows } = await this.db.query(
      `SELECT count(rr.*) FILTER (WHERE rr.status = 'fail')::int AS fails FROM runs r LEFT JOIN run_results rr ON rr.run_id = r.id
        WHERE r.tenant_id = $1 AND r.application_id = $2 AND r.status = 'completed' AND r.id <> $3 AND r.created_at < (SELECT created_at FROM runs WHERE id = $3)
        GROUP BY r.id ORDER BY max(r.created_at) DESC LIMIT 1`, [run.tenantId, run.applicationId, run.runId]);
    return Number((rows[0] as any)?.fails ?? 0);
  }

  async resolveByKey(t: string, key: string, by: string): Promise<void> {
    await this.db.query(`UPDATE notifications SET resolved_at = now(), resolved_by = $3 WHERE tenant_id = $1 AND dedupe_key = $2 AND resolved_at IS NULL`, [t, key, by]);
  }

  // ------------------------------------------------------------------ watching: slow runs and environments
  /** Runs that have been going too long. Called every tick. */
  async checkRunDelays(): Promise<void> {
    const m = this.manager;
    const cur = m?.current;
    if (!m || !cur || cur.kind !== 'run' || cur.state !== 'running' || !cur.startedAt) return;
    const minutes = Math.floor((this.now().getTime() - new Date(cur.startedAt).getTime()) / 60_000);
    if (minutes < 1) return;
    if ((await this.db.query(`SELECT 1 FROM notifications WHERE tenant_id = $1 AND dedupe_key = $2 LIMIT 1`, [cur.tenantId, `run_delay:${cur.id}`])).rows.length) return;
    const no = await this.runNumber(cur.tenantId, cur.runId);
    await this.emit(cur.tenantId, {
      kind: 'run_delay', level: 'warning', severity: 'medium', ruleKind: 'run_delay', onlyIfRule: true, facts: { minutes },
      title: `Test Run Delayed${no ? ' – RUN-' + pad4(no) : ''}`, dedupeKey: `run_delay:${cur.id}`, applicationId: cur.applicationId, runId: cur.runId ?? null, ref: no ? 'RUN-' + pad4(no) : '', link: this.reportLink(cur.runId),
      body: (rules) => `${cur.applicationName} has been running for ${minutes} minutes. It was expected to finish within ${Math.min(...rules.map((r) => Number(r.params.maxMinutes ?? 30)))}.`,
    }).catch(() => undefined);
  }

  /** Asks each active environment whether it answers. Only workspaces with an enabled "environment down" rule are checked. */
  async checkEnvironments(): Promise<number> {
    const rules = (await this.db.query(`SELECT tenant_id, params, app_ids FROM alert_rules WHERE kind = 'env_unavailable' AND enabled`)).rows as any[];
    let checked = 0;
    const now = this.now();
    for (const t of new Set(rules.map((r) => r.tenant_id as string))) {
      const mine = rules.filter((r) => r.tenant_id === t);
      const every = Math.max(1, Math.min(...mine.map((r) => Number(r.params?.intervalMinutes ?? 15))));
      const envs = (await this.db.query(
        `SELECT e.id, e.name, e.base_url, e.application_id, a.name AS app_name, h.status AS h_status, h.consecutive_failures AS h_fails, h.last_checked_at AS h_at
           FROM app_environments e JOIN applications a ON a.id = e.application_id LEFT JOIN environment_health h ON h.environment_id = e.id
          WHERE e.tenant_id = $1 AND e.status = 'active' AND a.status = 'active'`, [t])).rows as any[];
      for (const e of envs) {
        if (!mine.some((r) => !r.app_ids || r.app_ids.includes(e.application_id))) continue;
        if (e.h_at && now.getTime() - new Date(e.h_at).getTime() < every * 60_000 - 5_000) continue;
        if (this.d.blockPrivateTargets && isPrivateTarget(e.base_url)) continue;
        checked++;
        let up = false, status: number | null = null, error = '';
        try {
          const res = await (this.d.fetchImpl ?? fetch)(e.base_url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(10_000), headers: { 'User-Agent': 'DeemonaQA-HealthCheck/1' } });
          status = res.status; up = res.status < 500; if (!up) error = `The environment answered HTTP ${res.status}.`;
          await res.body?.cancel().catch(() => undefined);
        } catch (err) { error = err instanceof Error ? (err.name === 'TimeoutError' ? 'No answer within 10 seconds.' : err.message) : String(err); }
        const wasDown = e.h_status === 'down';
        const fails = up ? 0 : Number(e.h_fails ?? 0) + 1;
        await this.db.query(
          `INSERT INTO environment_health (environment_id, tenant_id, status, consecutive_failures, last_checked_at, last_change_at, last_error, http_status) VALUES ($1,$2,$3,$4,$5,$5,$6,$7)
           ON CONFLICT (environment_id) DO UPDATE SET status = EXCLUDED.status, consecutive_failures = EXCLUDED.consecutive_failures, last_checked_at = EXCLUDED.last_checked_at,
             last_change_at = CASE WHEN environment_health.status <> EXCLUDED.status THEN EXCLUDED.last_checked_at ELSE environment_health.last_change_at END, last_error = EXCLUDED.last_error, http_status = EXCLUDED.http_status`,
          [e.id, t, up ? 'up' : (fails >= Math.min(...mine.map((r) => Number(r.params?.failuresBeforeAlert ?? 2))) ? 'down' : 'up'), fails, now.toISOString(), error.slice(0, 300), status]);
        const key = `env:${e.id}`;
        if (!up) {
          await this.emit(t, {
            kind: 'env_unavailable', level: 'warning', severity: 'high', ruleKind: 'env_unavailable', onlyIfRule: true, facts: { consecutiveFailures: fails }, dedupeKey: key,
            title: 'Environment Unavailable', body: `${e.name} environment of ${e.app_name} is not answering (${fails} failed check${fails === 1 ? '' : 's'} in a row). ${error}`, applicationId: e.application_id,
          }).catch(() => undefined);
        } else if (wasDown) {
          await this.resolveByKey(t, key, 'system');
          await this.emit(t, { kind: 'env_recovered', level: 'success', severity: 'medium', ruleKind: 'env_unavailable', facts: { recovery: true }, title: 'Environment Update', body: `${e.name} environment of ${e.app_name} is available again.`, applicationId: e.application_id }).catch(() => undefined);
        }
      }
    }
    return checked;
  }

  // ------------------------------------------------------------------ weekly summary
  async weekly(t: string, allowed: string[] | null, end: Date, days = 7) {
    const from = new Date(end.getTime() - days * 86_400_000);
    const args: unknown[] = [t, from.toISOString(), end.toISOString()];
    const sf = allowed ? (args.push(allowed), ' AND r.application_id = ANY($4::uuid[])') : '';
    const runs = (await this.db.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE r.status = 'completed' AND COALESCE(c.fail, 0) = 0 AND COALESCE(c.blocked, 0) = 0)::int AS ok,
              count(*) FILTER (WHERE r.status = 'failed' OR COALESCE(c.fail, 0) > 0 OR COALESCE(c.blocked, 0) > 0)::int AS failed,
              count(*) FILTER (WHERE r.status = 'cancelled')::int AS cancelled
         FROM runs r LEFT JOIN (SELECT run_id, count(*) FILTER (WHERE status = 'fail') AS fail, count(*) FILTER (WHERE status = 'blocked') AS blocked FROM run_results GROUP BY run_id) c ON c.run_id = r.id
        WHERE r.tenant_id = $1 AND r.created_at >= $2 AND r.created_at < $3 AND r.status IN ('completed','failed','cancelled')${sf}`, args)).rows[0] as any;
    const sargs: unknown[] = [t, from.toISOString(), end.toISOString()];
    const ssf = allowed ? (sargs.push(allowed), ' AND application_id = ANY($4::uuid[])') : '';
    const sk = (await this.db.query(`SELECT count(*)::int AS n FROM schedule_runs WHERE tenant_id = $1 AND due_at >= $2 AND due_at < $3 AND status IN ('skipped','missed','interrupted')${ssf}`, sargs)).rows[0] as any;
    return { from: from.toISOString(), to: end.toISOString(), executions: Number(runs.total), successful: Number(runs.ok), failed: Number(runs.failed), skipped: Number(sk.n) + Number(runs.cancelled) };
  }

  /** Sends the weekly summary for the most recent slot, once. force sends it now (and says so). */
  async sendWeekly(t: string, opts: { force?: boolean; by?: string } = {}): Promise<{ sent: boolean; reason?: string }> {
    const s = await this.getSettings(t);
    const now = this.now();
    let period = `manual:${randomUUID()}`;
    if (!opts.force) {
      if (!s.weekly.enabled) return { sent: false, reason: 'off' };
      const last = occurrences({ kind: 'weekly', timeOfDay: s.weekly.time, weekdays: [s.weekly.day], timezone: s.weekly.timezone }, new Date(now.getTime() - 8 * 86_400_000), now, 10).pop();
      if (!last || now.getTime() - last.getTime() > 24 * 3_600_000) return { sent: false, reason: 'not due' };
      period = last.toISOString();
    }
    const claim = await this.db.query(`INSERT INTO notification_periods (tenant_id, kind, period) VALUES ($1,'weekly',$2) ON CONFLICT DO NOTHING RETURNING period`, [t, period]);
    if (!claim.rows.length) return { sent: false, reason: 'already sent' };
    const w = await this.weekly(t, null, now);
    const fmt = (iso: string) => new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: s.weekly.timezone });
    const lines = [`Weekly QA summary, ${fmt(w.from)} to ${fmt(w.to)}`, `Total executions: ${w.executions}`, `Successful: ${w.successful}`, `Failed: ${w.failed}`, `Skipped or missed: ${w.skipped}`, `Detailed report: ${this.d.publicUrl.replace(/\/$/, '')}/#/reports`];
    const cfg = await this.d.alerter.configured(t);
    const users = (await this.db.query(`SELECT u.email, p.prefs FROM users u JOIN notification_prefs p ON p.user_id = u.id WHERE u.tenant_id = $1 AND u.disabled_at IS NULL`, [t])).rows as any[];
    const emails = [...new Set([...cfg.emails.map((x) => x.toLowerCase()), ...users.filter((u) => normalisePrefs(u.prefs).digest).map((u) => String(u.email).toLowerCase())])];
    const subject = `Deemona QA: weekly QA summary (${fmt(w.from)} – ${fmt(w.to)})`;
    const res = await this.d.alerter.dispatch(t, { emails, slack: true, teams: true }, subject, lines).catch(() => []);
    for (const r of res) await this.db.query(`INSERT INTO notification_deliveries (tenant_id, channel, target, recipients, mode, status, error, subject, sent_at, attempts) VALUES ($1,$2,$3,$4,'summary',$5,$6,$7, now(), 1)`,
      [t, r.channel, r.channel === 'email' ? `${emails.length} recipients` : r.channel, JSON.stringify(r.recipients ?? []), r.ok ? 'sent' : 'failed', r.error, subject]);
    await this.emit(t, { kind: 'weekly_summary', level: 'info', title: 'Weekly QA Summary', body: `${w.executions} executions: ${w.successful} successful, ${w.failed} failed, ${w.skipped} skipped or missed.`, link: '/#/reports' }).catch(() => undefined);
    return { sent: true };
  }

  // ------------------------------------------------------------------ the loop
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.flush().catch(() => undefined);
      await this.checkRunDelays().catch(() => undefined);
      await this.checkEnvironments().catch(() => undefined);
      const tenants = (await this.db.query(`SELECT tenant_id FROM notification_settings WHERE (weekly->>'enabled')::boolean IS NOT FALSE UNION SELECT tenant_id FROM alert_rules`)).rows as any[];
      for (const r of tenants) await this.sendWeekly(r.tenant_id).catch(() => undefined);
      if (this.now().getTime() - this.lastPrune > 3_600_000) { this.lastPrune = this.now().getTime(); await this.prune().catch(() => undefined); }
    } finally { this.ticking = false; }
  }
  async prune(): Promise<void> {
    await this.db.query(`DELETE FROM notifications WHERE last_seen_at < now() - interval '90 days'`);
    await this.db.query(`DELETE FROM notification_deliveries WHERE created_at < now() - interval '90 days'`);
    await this.db.query(`DELETE FROM notification_periods WHERE sent_at < now() - interval '120 days'`);
  }

  // ------------------------------------------------------------------ reading
  /** Kinds a person muted, as a list for SQL. High and critical alerts are never muted. */
  private muted(p: Prefs): string[] { return Object.entries(KIND_CATEGORY).filter(([, c]) => p.categories[c] === false).map(([k]) => k); }

  async feed(t: string, v: Viewer, allowed: string[] | null, q: { days: number; tab: string; search: string; appId?: string; limit: number; offset: number }) {
    const prefs = await this.getPrefs(t, v.userId);
    const args: unknown[] = [t, v.userId, new Date(this.now().getTime() - q.days * 86_400_000).toISOString()];
    const w: string[] = ['n.tenant_id = $1', 'n.last_seen_at >= $3', '$2::uuid IS NOT NULL'];
    const add = (sql: string, val: unknown) => { args.push(val); w.push(sql.replace('?', '$' + args.length)); };
    if (allowed) add('(n.application_id IS NULL OR n.application_id = ANY(?::uuid[]))', allowed);
    if (q.appId) add('n.application_id = ?', q.appId);
    if (q.search.trim()) add(`(n.title ILIKE ? OR n.body ILIKE ? OR n.ref ILIKE ?)`.replace(/\?/g, '$' + (args.length + 1)), '%' + q.search.trim().replace(/[%_\\]/g, '\\$&') + '%');
    const where = w.join(' AND ');
    const tabSql: Record<string, string> = { all: 'TRUE', alerts: `n.level IN ('warning','action')`, failures: `n.level = 'failure'`, success: `n.level = 'success'`, info: `n.level = 'info'` };
    const counts = (await this.db.query(
      `SELECT count(*)::int AS "all", count(*) FILTER (WHERE ${tabSql.alerts})::int AS alerts, count(*) FILTER (WHERE ${tabSql.failures})::int AS failures,
              count(*) FILTER (WHERE ${tabSql.success})::int AS success, count(*) FILTER (WHERE ${tabSql.info})::int AS info FROM notifications n WHERE ${where}`, args)).rows[0] as any;
    const rows = (await this.db.query(
      `SELECT n.*, a.name AS app_name, (nr.user_id IS NOT NULL) AS is_read FROM notifications n LEFT JOIN applications a ON a.id = n.application_id
         LEFT JOIN notification_reads nr ON nr.notification_id = n.id AND nr.user_id = $2
        WHERE ${where} AND ${tabSql[q.tab] ?? 'TRUE'} ORDER BY n.last_seen_at DESC, n.id LIMIT ${q.limit} OFFSET ${q.offset}`, args)).rows as any[];
    const total = Number(counts[q.tab === 'all' || !tabSql[q.tab] ? 'all' : q.tab]);
    return { items: rows.map((r) => this.item(r, prefs)), total, counts: { all: counts.all, alerts: counts.alerts, failures: counts.failures, success: counts.success, info: counts.info } };
  }

  private item(r: any, prefs?: Prefs): FeedItem {
    return {
      id: r.id, kind: r.kind, level: r.level, severity: r.severity, title: r.title, body: r.body, applicationId: r.application_id, applicationName: r.app_name ?? '', runId: r.run_id, ref: r.ref, link: r.link,
      at: new Date(r.last_seen_at).toISOString(), firstAt: new Date(r.created_at).toISOString(), occurrences: Number(r.occurrences), resolved: Boolean(r.resolved_at), read: Boolean(r.is_read), category: categoryOf(r.kind),
    };
  }

  async kpis(t: string, allowed: string[] | null, days: number) {
    const args: unknown[] = [t, new Date(this.now().getTime() - days * 86_400_000).toISOString()];
    const sf = allowed ? (args.push(allowed), ' AND (application_id IS NULL OR application_id = ANY($3::uuid[]))') : '';
    const r = (await this.db.query(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE level IN ('success','info'))::int AS good, count(*) FILTER (WHERE level = 'failure')::int AS failures,
              count(*) FILTER (WHERE level = 'warning')::int AS warnings, count(*) FILTER (WHERE level = 'action' AND resolved_at IS NULL)::int AS action
         FROM notifications WHERE tenant_id = $1 AND last_seen_at >= $2${sf}`, args)).rows[0] as any;
    return { total: Number(r.total), good: Number(r.good), failures: Number(r.failures), warnings: Number(r.warnings), action: Number(r.action) };
  }

  /** The bell: how many are unread, and the latest few. */
  async bell(t: string, v: Viewer, allowed: string[] | null) {
    const prefs = await this.getPrefs(t, v.userId);
    const muted = this.muted(prefs);
    const args: unknown[] = [t, v.userId, muted];
    const sf = allowed ? (args.push(allowed), ' AND (n.application_id IS NULL OR n.application_id = ANY($4::uuid[]))') : '';
    const base = `FROM notifications n LEFT JOIN notification_reads nr ON nr.notification_id = n.id AND nr.user_id = $2
      WHERE n.tenant_id = $1 AND n.last_seen_at >= now() - interval '30 days' AND (n.kind <> ALL($3::text[]) OR n.severity IN ('critical','high'))${sf}`;
    const unread = Number(((await this.db.query(`SELECT count(*)::int AS n ${base} AND nr.user_id IS NULL AND n.level <> 'success' AND n.level <> 'info'`, args)).rows[0] as any).n);
    const items = (await this.db.query(`SELECT n.*, (nr.user_id IS NOT NULL) AS is_read, (SELECT name FROM applications WHERE id = n.application_id) AS app_name ${base} ORDER BY n.last_seen_at DESC LIMIT 6`, args)).rows as any[];
    return { unread, items: items.map((r) => this.item(r)) };
  }

  async markRead(t: string, v: Viewer, allowed: string[] | null, ids: string[] | 'all'): Promise<number> {
    const args: unknown[] = [t, v.userId];
    let sel = `SELECT n.id FROM notifications n WHERE n.tenant_id = $1 AND n.last_seen_at >= now() - interval '90 days'`;
    if (allowed) { args.push(allowed); sel += ` AND (n.application_id IS NULL OR n.application_id = ANY($${args.length}::uuid[]))`; }
    if (ids !== 'all') { args.push(ids); sel += ` AND n.id = ANY($${args.length}::uuid[])`; }
    const r = await this.db.query(`INSERT INTO notification_reads (user_id, notification_id) SELECT $2, x.id FROM (${sel}) x ON CONFLICT DO NOTHING RETURNING notification_id`, args);
    return r.rows.length;
  }

  async resolve(t: string, id: string, allowed: string[] | null, by: string): Promise<void> {
    const n = (await this.db.query(`SELECT application_id, level FROM notifications WHERE tenant_id = $1 AND id = $2`, [t, id])).rows[0] as any;
    if (!n || (allowed && n.application_id && !allowed.includes(n.application_id))) throw new NotFoundError('Notification not found.');
    if (n.level !== 'action') throw new ConflictError('Only an item that needs action can be marked done.');
    await this.db.query(`UPDATE notifications SET resolved_at = COALESCE(resolved_at, now()), resolved_by = COALESCE(resolved_by, $3) WHERE tenant_id = $1 AND id = $2`, [t, id, by]);
  }

  async deliveries(t: string, allowed: string[] | null, q: { days: number; status: string; channel: string; limit: number }) {
    const args: unknown[] = [t, new Date(this.now().getTime() - q.days * 86_400_000).toISOString()];
    const w = ['d.tenant_id = $1', 'd.created_at >= $2'];
    const add = (sql: string, v: unknown) => { args.push(v); w.push(sql.replace('?', '$' + args.length)); };
    if (q.status) add('d.status = ?', q.status);
    if (q.channel) add('d.channel = ?', q.channel);
    if (allowed) add('(n.application_id IS NULL OR n.application_id = ANY(?::uuid[]))', allowed);
    const rows = (await this.db.query(
      `SELECT d.*, n.title, n.severity, n.kind FROM notification_deliveries d LEFT JOIN notifications n ON n.id = d.notification_id WHERE ${w.join(' AND ')} ORDER BY d.created_at DESC LIMIT ${q.limit}`, args)).rows as any[];
    return rows.map((r) => ({
      id: r.id, notificationId: r.notification_id, title: r.title ?? r.subject, severity: r.severity ?? null, channel: r.channel, target: r.target, mode: r.mode, status: r.status, error: r.error, attempts: r.attempts,
      at: new Date(r.sent_at ?? r.created_at).toISOString(), dueAt: r.status === 'queued' ? new Date(r.due_at).toISOString() : null, batchId: r.batch_id,
    }));
  }

  /** How each channel stands: set up or not, and whether the last send worked. */
  async channels(t: string) {
    const cfg = await this.d.alerter.configured(t);
    const last = (await this.db.query(
      `SELECT DISTINCT ON (channel) channel, status, error, COALESCE(sent_at, created_at) AS at FROM notification_deliveries WHERE tenant_id = $1 AND status IN ('sent','failed') ORDER BY channel, COALESCE(sent_at, created_at) DESC`, [t])).rows as any[];
    const by = new Map(last.map((r) => [r.channel as string, r]));
    const sms = this.d.integrations ? await this.d.integrations.smsConnected(t) : false;
    const mk = (id: Channel | 'inapp', configured: boolean, detail: string) => {
      const l = by.get(id);
      const status = id === 'inapp' ? 'enabled' : !configured ? 'disabled' : l?.status === 'failed' ? 'error' : 'enabled';
      return { id, status, detail, lastAt: l ? new Date(l.at).toISOString() : null, lastStatus: l?.status ?? null, lastError: l?.status === 'failed' ? String(l.error) : '' };
    };
    return [
      mk('email', cfg.emails.length > 0, cfg.emails.length ? `${cfg.emails.length} address${cfg.emails.length === 1 ? '' : 'es'}${this.d.emailIsReal === false ? ' (printed to the server log: email is not set up)' : ''}` : 'No address added'),
      mk('slack', cfg.slack, cfg.slack ? 'Incoming webhook saved' : 'Not connected'),
      mk('teams', cfg.teams, cfg.teams ? 'Workflow webhook saved' : 'Not connected'),
      mk('inapp', true, 'Always on'),
      mk('sms', sms, sms ? 'Twilio connected' : 'Connect Twilio under Integrations'),
      mk('webhook', cfg.webhook, cfg.webhook ? 'Webhook saved' : 'Not set'),
    ];
  }

  async testChannel(t: string, channel: Channel, by: string): Promise<{ ok: boolean; error: string }> {
    const subject = 'Deemona QA: test notification';
    const lines = [`This is a test notification sent by ${by}. If you can read it, ${channel === 'email' ? 'email' : channel} alerts will reach you here.`];
    const cfg = await this.d.alerter.configured(t);
    let ok = false, error = '', target = channel === 'email' ? `${cfg.emails.length + 1} recipients` : channel;
    if (channel === 'sms') {
      const r = await this.d.integrations?.sms(t, `${subject}. ${lines[0]}`);
      if (!r?.configured) throw new ConflictError('Connect Twilio under Integrations first.');
      ok = r.ok; error = r.error;
    } else {
      if (channel === 'slack' && !cfg.slack) throw new ConflictError('Add a Slack webhook first.');
      if (channel === 'teams' && !cfg.teams) throw new ConflictError('Add a Teams webhook first.');
      if (channel === 'webhook' && !cfg.webhook) throw new ConflictError('Add a webhook address first.');
      const res = await this.d.alerter.dispatch(t, channel === 'email' ? { emails: [...new Set([...cfg.emails, by.includes('@') ? by : ''].filter(Boolean))] } : { [channel]: true } as any, subject, lines);
      const x = res.find((y) => y.channel === channel);
      ok = Boolean(x?.ok); error = x?.error ?? (x ? '' : 'Nothing was sent.');
      if (channel === 'email' && !cfg.emails.length && !by.includes('@')) throw new ConflictError('Add an email address first.');
    }
    await this.db.query(`INSERT INTO notification_deliveries (tenant_id, channel, target, mode, status, error, subject, sent_at, attempts) VALUES ($1,$2,$3,'manual',$4,$5,$6, now(), 1)`, [t, channel, target, ok ? 'sent' : 'failed', error, subject]);
    return { ok, error };
  }
}

export { conditionText, CATEGORIES };
