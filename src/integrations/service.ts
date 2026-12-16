import { randomBytes } from 'node:crypto';
import type { Db } from '../db/index.js';
import type { Vault } from '../crypto/vault.js';
import { audit } from '../access/audit.js';
import { DEFAULT_SYNC, PROVIDER, type SyncOptions } from './catalog.js';
import * as P from './providers.js';

export interface IntegrationRow {
  id: string; provider: string; name: string; status: 'setup' | 'connected' | 'disconnected' | 'error'; authMethod: 'token' | 'oauth';
  config: Record<string, any>; sync: SyncOptions; secretSet: boolean; secretHint: string; connectedAt: string | null; connectedBy: string;
  rotatedAt: string | null; lastCheckedAt: string | null; lastSyncAt: string | null; lastError: string | null; failures: number; createdAt: string; tokenAgeDays: number | null;
}
export interface JiraOAuthApp { clientId: string; clientSecret: string; redirectUri: string }
export interface ServiceOptions { fetch?: typeof fetch; blockPrivate?: boolean; publicUrl: string; jiraOAuth?: JiraOAuthApp | null }

const fromRow = (r: any): IntegrationRow => {
  const since = r.rotated_at ?? r.connected_at;
  return {
    id: r.id, provider: r.provider, name: r.name, status: r.status, authMethod: r.auth_method, config: r.config?.settings ?? {}, sync: { ...DEFAULT_SYNC, ...(r.config?.sync ?? {}) },
    secretSet: Boolean(r.secret_sealed), secretHint: r.secret_hint, connectedAt: r.connected_at && new Date(r.connected_at).toISOString(), connectedBy: r.connected_by,
    rotatedAt: r.rotated_at && new Date(r.rotated_at).toISOString(), lastCheckedAt: r.last_checked_at && new Date(r.last_checked_at).toISOString(),
    lastSyncAt: r.last_sync_at && new Date(r.last_sync_at).toISOString(), lastError: r.last_error, failures: r.failures, createdAt: new Date(r.created_at).toISOString(),
    tokenAgeDays: since && r.auth_method === 'token' ? Math.floor((Date.now() - new Date(since).getTime()) / 86_400_000) : null,
  };
};
const hintOf = (s: string) => (s.length >= 8 ? '…' + s.slice(-4) : '…');

/**
 * Integrations for one server: connecting, testing and the work they do when defects are raised,
 * runs finish, and on a timer. Secrets are opened only to make a request and never returned.
 */
export class IntegrationService {
  private refreshing = new Map<string, Promise<void>>();
  constructor(private readonly db: Db, private readonly vault: Vault, private readonly o: ServiceOptions) {}

  get jiraOAuthReady(): boolean { return Boolean(this.o.jiraOAuth?.clientId && this.o.jiraOAuth.clientSecret); }

  private seal(t: string, v: Record<string, unknown>) { return JSON.stringify(this.vault.seal(t, JSON.stringify(v))); }
  private open(t: string, sealed: string | null): Record<string, any> {
    if (!sealed) return {};
    try { return JSON.parse(this.vault.open(t, JSON.parse(sealed))); } catch { return {}; }
  }

  async list(t: string): Promise<IntegrationRow[]> {
    return ((await this.db.query(`SELECT * FROM integrations WHERE tenant_id = $1 ORDER BY created_at`, [t])).rows as any[]).map(fromRow);
  }
  async get(t: string, id: string): Promise<IntegrationRow> {
    const r = (await this.db.query(`SELECT * FROM integrations WHERE tenant_id = $1 AND id = $2`, [t, id])).rows[0];
    if (!r) throw new P.IntegrationError('Integration not found.', 404);
    return fromRow(r);
  }

  /** Adds an integration in "setup". For webhooks the signing secret is made here and returned once. */
  async create(t: string, v: { provider: string; name: string; authMethod: 'token' | 'oauth'; settings: Record<string, any>; secret?: Record<string, string> }, by: string): Promise<{ row: IntegrationRow; signingSecret?: string }> {
    const p = PROVIDER[v.provider];
    if (!p || p.managed) throw new P.IntegrationError('This tool is set up elsewhere in Deemona QA.');
    if (!p.auth.includes(v.authMethod)) throw new P.IntegrationError(`${p.name} does not support that sign-in method.`);
    this.checkSettings(v.provider, v.settings);
    let secret = v.secret ?? {};
    let signingSecret: string | undefined;
    if (v.provider === 'webhook') { signingSecret = 'whsec_' + randomBytes(24).toString('base64url'); secret = { token: signingSecret }; }
    try {
      const r = (await this.db.query(`INSERT INTO integrations (tenant_id, provider, name, auth_method, config, secret_sealed, secret_hint, created_by, rotated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8, CASE WHEN $6::text IS NULL THEN NULL ELSE now() END) RETURNING *`,
        [t, v.provider, v.name, v.authMethod, JSON.stringify({ settings: v.settings, sync: DEFAULT_SYNC }), secret.token ? this.seal(t, secret) : null, secret.token ? hintOf(secret.token) : '', by])).rows[0];
      return { row: fromRow(r), signingSecret };
    } catch (e: any) {
      if (e?.code === '23505' || String(e?.message).includes('unique')) throw new P.IntegrationError(`There is already a ${p.name} integration called ${v.name}.`, 409);
      throw e;
    }
  }

  private checkSettings(provider: string, s: Record<string, any>) {
    const p = PROVIDER[provider]!;
    for (const f of p.fields) {
      const val = s[f.key];
      if (f.required && (val === undefined || val === null || String(val).trim() === '' || (Array.isArray(val) && !val.length))) throw new P.IntegrationError(`${f.label} is required.`);
      if (f.kind === 'url' && val) P.checkUrl(String(val), Boolean(this.o.blockPrivate));
    }
    if (provider === 'github' && s.repo && !/^[\w.-]+\/[\w.-]+$/.test(s.repo)) throw new P.IntegrationError('Write the repository as owner/name.');
    if (provider === 'jira' && s.projectKey && !/^[A-Z][A-Z0-9_]{0,19}$/i.test(s.projectKey)) throw new P.IntegrationError('A Jira project key uses letters and digits, e.g. FIN.');
    if (provider === 'twilio' && s.accountSid && !/^AC[0-9a-f]{32}$/i.test(s.accountSid)) throw new P.IntegrationError('A Twilio Account SID starts with AC and has 34 characters.');
    if (provider === 'twilio') for (const n of [s.from, ...(Array.isArray(s.to) ? s.to : String(s.to ?? '').split(','))].map((x) => String(x ?? '').trim()).filter(Boolean)) if (!/^\+[1-9]\d{6,14}$/.test(n)) throw new P.IntegrationError(`${n} is not a phone number in international form (+91…).`);
    if (provider === 'testrail' && s.projectId && !/^\d+$/.test(String(s.projectId))) throw new P.IntegrationError('The TestRail project ID is a number.');
  }

  async update(t: string, id: string, v: { name?: string; settings?: Record<string, any>; sync?: Partial<SyncOptions> }): Promise<{ before: IntegrationRow; after: IntegrationRow }> {
    const before = await this.get(t, id);
    const settings = v.settings ?? before.config;
    this.checkSettings(before.provider, settings);
    const sync = { ...before.sync, ...(v.sync ?? {}) };
    // Changing where it points means it has to be tested again before it acts.
    const moved = v.settings && ['baseUrl', 'url', 'repo', 'project', 'organization', 'projectKey', 'accountSid'].some((k) => (v.settings as any)[k] !== undefined && (v.settings as any)[k] !== before.config[k]);
    await this.db.query(`UPDATE integrations SET name = $3, config = $4, status = CASE WHEN $5 AND status = 'connected' THEN 'setup' ELSE status END WHERE tenant_id = $1 AND id = $2`,
      [t, id, v.name ?? before.name, JSON.stringify({ settings, sync }), Boolean(moved)]);
    return { before, after: await this.get(t, id) };
  }

  /** Replaces the token (rotation). The integration has to pass a test again before it acts. */
  async setSecret(t: string, id: string, secret: Record<string, string>): Promise<{ signingSecret?: string }> {
    const row = await this.get(t, id);
    let s = secret, signingSecret: string | undefined;
    if (row.provider === 'webhook') { signingSecret = 'whsec_' + randomBytes(24).toString('base64url'); s = { token: signingSecret }; }
    if (!s.token) throw new P.IntegrationError('Enter the new token.');
    await this.db.query(`UPDATE integrations SET secret_sealed = $3, secret_hint = $4, rotated_at = now(), status = 'setup', last_error = NULL WHERE tenant_id = $1 AND id = $2`, [t, id, this.seal(t, s), hintOf(s.token)]);
    return { signingSecret };
  }

  async disconnect(t: string, id: string): Promise<void> {
    // The secret is destroyed, not kept: reconnecting needs a token (or OAuth) again.
    await this.db.query(`UPDATE integrations SET status = 'disconnected', secret_sealed = NULL, secret_hint = '' WHERE tenant_id = $1 AND id = $2`, [t, id]);
  }
  async remove(t: string, id: string): Promise<void> { await this.db.query(`DELETE FROM integrations WHERE tenant_id = $1 AND id = $2`, [t, id]); }

  private ctx(t: string, id: string, actor: string): P.Ctx {
    return {
      fetch: this.o.fetch ?? fetch, blockPrivate: Boolean(this.o.blockPrivate),
      log: (action, ok, status, ms, detail) => void this.db.query(`INSERT INTO integration_logs (tenant_id, integration_id, action, ok, status, ms, detail, actor) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [t, id, action, ok, status, ms, P.redact(detail), actor]).catch(() => undefined),
    };
  }

  /** The connection with its secret opened, refreshing a Jira OAuth token first when it is about to expire. */
  private async conn(t: string, row: IntegrationRow): Promise<P.Conn> {
    const r = (await this.db.query(`SELECT secret_sealed FROM integrations WHERE tenant_id = $1 AND id = $2`, [t, row.id])).rows[0] as any;
    let secret = this.open(t, r?.secret_sealed ?? null);
    if (row.authMethod === 'oauth' && secret.refreshToken && Number(secret.expiresAt ?? 0) < Date.now() + 60_000) {
      let p = this.refreshing.get(row.id);
      if (!p) { p = this.refreshJira(t, row.id, secret).finally(() => this.refreshing.delete(row.id)); this.refreshing.set(row.id, p); }
      await p;
      secret = this.open(t, ((await this.db.query(`SELECT secret_sealed FROM integrations WHERE id = $1`, [row.id])).rows[0] as any)?.secret_sealed ?? null);
    }
    return { provider: row.provider, auth: row.authMethod, config: row.config, secret };
  }

  // ---------- Jira OAuth 2.0 (3LO) ----------
  /** The address to send the admin to. The state ties the answer to this workspace and integration. */
  jiraAuthorizeUrl(state: string): string {
    const a = this.o.jiraOAuth;
    if (!a) throw new P.IntegrationError('Jira OAuth is not set up on this server (QA_JIRA_CLIENT_ID and QA_JIRA_CLIENT_SECRET). Use an API token instead.');
    const q = new URLSearchParams({ audience: 'api.atlassian.com', client_id: a.clientId, scope: 'read:jira-work write:jira-work offline_access', redirect_uri: a.redirectUri, state, response_type: 'code', prompt: 'consent' });
    return `https://auth.atlassian.com/authorize?${q}`;
  }
  async jiraFinish(t: string, id: string, code: string, actor: string): Promise<string> {
    const a = this.o.jiraOAuth!;
    const ctx = this.ctx(t, id, actor);
    const tok = (await P.call(ctx, 'oauth.token', 'https://auth.atlassian.com/oauth/token', { method: 'POST', json: { grant_type: 'authorization_code', client_id: a.clientId, client_secret: a.clientSecret, code, redirect_uri: a.redirectUri } })).data;
    const sites = (await P.call(ctx, 'oauth.sites', 'https://api.atlassian.com/oauth/token/accessible-resources', { headers: { Authorization: 'Bearer ' + tok.access_token } })).data as any[];
    const row = await this.get(t, id);
    const want = String(row.config.baseUrl ?? '').replace(/\/+$/, '').toLowerCase();
    const site = (sites ?? []).find((s) => String(s.url).toLowerCase() === want) ?? (sites ?? [])[0];
    if (!site) throw new P.IntegrationError('The Jira account has no site this app may use.');
    const secret = { accessToken: tok.access_token, refreshToken: tok.refresh_token, expiresAt: Date.now() + Number(tok.expires_in ?? 3600) * 1000, cloudId: site.id, siteUrl: site.url, token: tok.access_token };
    await this.db.query(`UPDATE integrations SET secret_sealed = $3, secret_hint = 'OAuth', auth_method = 'oauth', rotated_at = now(), status = 'setup', config = jsonb_set(config, '{settings,baseUrl}', to_jsonb($4::text)) WHERE tenant_id = $1 AND id = $2`,
      [t, id, this.seal(t, secret), site.url]);
    return site.url;
  }
  private async refreshJira(t: string, id: string, secret: Record<string, any>): Promise<void> {
    const a = this.o.jiraOAuth;
    if (!a) throw new P.IntegrationError('Jira OAuth is no longer set up on this server.');
    const tok = (await P.call(this.ctx(t, id, 'system'), 'oauth.refresh', 'https://auth.atlassian.com/oauth/token', { method: 'POST', json: { grant_type: 'refresh_token', client_id: a.clientId, client_secret: a.clientSecret, refresh_token: secret.refreshToken } })).data;
    // Atlassian rotates refresh tokens: the new one replaces the old one at once.
    const next = { ...secret, accessToken: tok.access_token, token: tok.access_token, refreshToken: tok.refresh_token ?? secret.refreshToken, expiresAt: Date.now() + Number(tok.expires_in ?? 3600) * 1000 };
    await this.db.query(`UPDATE integrations SET secret_sealed = $3 WHERE tenant_id = $1 AND id = $2`, [t, id, this.seal(t, next)]);
  }

  // ---------- connection test ----------
  async test(t: string, id: string, actor: string): Promise<string> {
    const row = await this.get(t, id);
    if (!row.secretSet) throw new P.IntegrationError(row.authMethod === 'oauth' ? 'Connect with Jira (OAuth) first.' : 'Add the token first.');
    try {
      const msg = await P.testConnection(this.ctx(t, id, actor), await this.conn(t, row));
      await this.db.query(`UPDATE integrations SET status = 'connected', last_checked_at = now(), last_error = NULL, failures = 0, connected_at = COALESCE(connected_at, now()), connected_by = CASE WHEN connected_at IS NULL THEN $3 ELSE connected_by END WHERE tenant_id = $1 AND id = $2`, [t, id, actor]);
      return msg;
    } catch (e) {
      await this.db.query(`UPDATE integrations SET status = CASE WHEN status = 'connected' THEN 'error' ELSE status END, last_checked_at = now(), last_error = $3, failures = failures + 1 WHERE tenant_id = $1 AND id = $2`, [t, id, P.redact((e as Error).message)]);
      throw e;
    }
  }

  // ---------- work ----------
  private async active(t: string, can: string): Promise<IntegrationRow[]> {
    return (await this.list(t)).filter((r) => r.status === 'connected' && PROVIDER[r.provider]?.can.includes(can as never));
  }
  private async failed(t: string, id: string, e: unknown) {
    await this.db.query(`UPDATE integrations SET last_error = $3, failures = failures + 1, status = CASE WHEN failures >= 4 THEN 'error' ELSE status END WHERE tenant_id = $1 AND id = $2`, [t, id, P.redact(e instanceof Error ? e.message : String(e))]).catch(() => undefined);
  }
  private async synced(t: string, id: string) { await this.db.query(`UPDATE integrations SET last_sync_at = now(), failures = 0 WHERE tenant_id = $1 AND id = $2`, [t, id]).catch(() => undefined); }

  private link = (path: string) => (this.o.publicUrl ? `${this.o.publicUrl.replace(/\/$/, '')}${path}` : '');

  /** A defect was raised: open an issue in each tool that pushes defects, and send it to webhooks. */
  async onDefect(t: string, defectId: string, actor: string, manualIntegrationId?: string): Promise<{ integration: string; key?: string; url?: string; error?: string }[]> {
    const d = (await this.db.query(`SELECT d.*, a.name AS app, rr.message, s.title AS case_title, s.steps, s.expected, r.environment
      FROM defects d JOIN applications a ON a.id = d.application_id LEFT JOIN run_results rr ON rr.id = d.result_id LEFT JOIN runs r ON r.id = d.run_id
      LEFT JOIN scenarios s ON s.tenant_id = d.tenant_id AND s.application_id = d.application_id AND s.external_id = d.scenario_external_id
      WHERE d.tenant_id = $1 AND d.id = $2`, [t, defectId])).rows[0] as any;
    if (!d) return [];
    const out: { integration: string; key?: string; url?: string; error?: string }[] = [];
    const number = `DEF-${String(d.number).padStart(4, '0')}`;
    for (const row of await this.active(t, 'issues')) {
      if (manualIntegrationId ? row.id !== manualIntegrationId : !row.sync.pushDefects) continue;
      const already = (await this.db.query(`SELECT 1 FROM issue_links WHERE integration_id = $1 AND defect_id = $2`, [row.id, defectId])).rows.length;
      if (already) continue;
      try {
        const shot = row.sync.attachEvidence && d.result_id ? (await this.db.query(`SELECT data, mime FROM evidence WHERE tenant_id = $1 AND result_id = $2 AND kind = 'screenshot' AND data IS NOT NULL ORDER BY created_at DESC LIMIT 1`, [t, d.result_id])).rows[0] as any : null;
        const body = [
          `${number} raised in Deemona QA by ${d.created_by || actor} (severity ${d.severity}).`,
          d.description || '',
          `Application: ${d.app}${d.environment ? ` (${d.environment})` : ''}\nCase: ${d.scenario_external_id}${d.case_title ? ` — ${d.case_title}` : ''}`,
          d.message ? `What failed:\n${String(d.message).slice(0, 2000)}` : '',
          Array.isArray(d.steps) && d.steps.length ? `Steps:\n${d.steps.map((x: unknown, i: number) => `${i + 1}. ${typeof x === 'string' ? x : JSON.stringify(x)}`).join('\n').slice(0, 3000)}` : '',
          d.expected ? `Expected:\n${String(d.expected).slice(0, 1000)}` : '',
          d.run_id && this.o.publicUrl ? `Run report (sign in to Deemona QA): ${this.link('/#/run/' + d.run_id)}` : '',
        ].filter(Boolean).join('\n\n');
        const ref = await P.createIssue(this.ctx(t, row.id, actor), await this.conn(t, row), { title: `[${d.app}] ${d.title}`, body, labels: ['deemona-qa', d.severity.toLowerCase()], screenshot: shot ? { data: shot.data, mime: shot.mime || 'image/png', name: `${d.scenario_external_id}.png` } : null });
        await this.db.query(`INSERT INTO issue_links (tenant_id, integration_id, defect_id, application_id, scenario_external_id, external_key, external_url) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [t, row.id, defectId, d.application_id, d.scenario_external_id, ref.key, ref.url]);
        await this.synced(t, row.id);
        out.push({ integration: row.name, key: ref.key, url: ref.url });
      } catch (e) { await this.failed(t, row.id, e); out.push({ integration: row.name, error: P.redact((e as Error).message) }); }
    }
    if (!manualIntegrationId) await this.emit(t, 'defect.created', { defect: number, title: d.title, severity: d.severity, application: d.app, case: d.scenario_external_id }, actor);
    return out;
  }

  /** Signed events to each webhook that asked for this kind. */
  async emit(t: string, event: string, data: Record<string, unknown>, actor = 'system'): Promise<void> {
    for (const row of await this.active(t, 'events')) {
      if (row.provider !== 'webhook' || !row.sync.events.includes(event)) continue;
      try { await P.sendEvent(this.ctx(t, row.id, actor), await this.conn(t, row), { event, at: new Date().toISOString(), ...data }); await this.synced(t, row.id); }
      catch (e) { await this.failed(t, row.id, e); }
    }
  }

  /** After a run: issues for new failures (if asked), updates on issues whose case passes again, TestRail results, SMS, events. */
  async afterRun(t: string, run: { runId: string; applicationId: string; applicationName: string; name?: string }): Promise<void> {
    const rows = (await this.db.query(`SELECT rr.id, rr.scenario_external_id AS cid, rr.status, rr.message, s.title, s.tags FROM run_results rr
      LEFT JOIN scenarios s ON s.tenant_id = rr.tenant_id AND s.application_id = $3 AND s.external_id = rr.scenario_external_id
      WHERE rr.tenant_id = $1 AND rr.run_id = $2`, [t, run.runId, run.applicationId])).rows as any[];
    if (!rows.length) return;
    const fails = rows.filter((r) => r.status === 'fail'), passes = rows.filter((r) => r.status === 'pass');
    const report = this.link('/#/run/' + run.runId);
    for (const row of await this.active(t, 'issues')) {
      try {
        const ctx = this.ctx(t, row.id, 'system');
        const conn = await this.conn(t, row);
        if (row.sync.autoIssueOnFailure) {
          for (const f of fails.slice(0, 20)) {
            const open = (await this.db.query(`SELECT 1 FROM issue_links WHERE integration_id = $1 AND application_id = $2 AND scenario_external_id = $3 AND NOT done`, [row.id, run.applicationId, f.cid])).rows.length;
            if (open) continue;
            const ref = await P.createIssue(ctx, conn, { title: `[${run.applicationName}] ${f.cid} ${f.title ?? ''} fails`.trim(), body: [`Case ${f.cid} failed in a Deemona QA run.`, f.message ? `What failed:\n${String(f.message).slice(0, 2000)}` : '', report ? `Run report (sign in first): ${report}` : ''].filter(Boolean).join('\n\n'), labels: ['deemona-qa'] });
            await this.db.query(`INSERT INTO issue_links (tenant_id, integration_id, application_id, scenario_external_id, external_key, external_url) VALUES ($1,$2,$3,$4,$5,$6)`, [t, row.id, run.applicationId, f.cid, ref.key, ref.url]);
          }
        }
        if (row.sync.updateOnPass) {
          for (const p of passes) {
            const links = (await this.db.query(`SELECT id, external_key FROM issue_links WHERE integration_id = $1 AND application_id = $2 AND scenario_external_id = $3 AND NOT done`, [row.id, run.applicationId, p.cid])).rows as any[];
            for (const l of links) {
              await P.comment(ctx, conn, l.external_key, `Case ${p.cid} passed again in Deemona QA${report ? ` (${report})` : ''}. Please verify and close if fixed.`);
              if (row.config.doneTransition) await P.transition(ctx, conn, l.external_key, row.config.doneTransition).catch(() => false);
            }
          }
        }
        await this.synced(t, row.id);
      } catch (e) { await this.failed(t, row.id, e); }
    }
    for (const row of await this.active(t, 'results')) {
      if (!row.sync.results) continue;
      const mapped = rows.flatMap((r) => { const tag = (r.tags ?? []).find((x: string) => /^c\d+$/i.test(x)); return tag && ['pass', 'fail', 'blocked'].includes(r.status) ? [{ caseId: Number(tag.slice(1)), ok: r.status === 'pass', blocked: r.status === 'blocked', comment: `${r.cid}: ${r.status}${r.message ? ' — ' + r.message : ''}${report ? `\n${report}` : ''}` }] : []; });
      if (!mapped.length) continue;
      try { await P.pushTestRail(this.ctx(t, row.id, 'system'), await this.conn(t, row), run.name || `${run.applicationName} – Deemona QA`, mapped); await this.synced(t, row.id); }
      catch (e) { await this.failed(t, row.id, e); }
    }
    if (fails.length) {
      for (const row of await this.active(t, 'sms')) {
        try { await P.sendSms(this.ctx(t, row.id, 'system'), await this.conn(t, row), `Deemona QA: ${fails.length} case${fails.length === 1 ? '' : 's'} failed in ${run.applicationName}. ${report}`.trim()); await this.synced(t, row.id); }
        catch (e) { await this.failed(t, row.id, e); }
      }
    }
    await this.emit(t, fails.length ? 'run.failed' : 'run.passed', { run: run.runId, application: run.applicationName, passed: passes.length, failed: fails.length, total: rows.length, report });
  }

  /** Whether any SMS tool (Twilio) is connected. */
  async smsConnected(t: string): Promise<boolean> { return (await this.active(t, 'sms')).length > 0; }

  /** Sends a text message through every connected SMS tool. configured is false when none is connected. */
  async sms(t: string, text: string): Promise<{ configured: boolean; ok: boolean; error: string; count: number }> {
    const rows = await this.active(t, 'sms');
    if (!rows.length) return { configured: false, ok: false, error: '', count: 0 };
    let count = 0;
    const errors: string[] = [];
    for (const row of rows) {
      try { count += await P.sendSms(this.ctx(t, row.id, 'system'), await this.conn(t, row), text); await this.synced(t, row.id); }
      catch (e) { await this.failed(t, row.id, e); errors.push(P.redact(e instanceof Error ? e.message : String(e))); }
    }
    return { configured: true, ok: count > 0 && !errors.length, error: errors.join(' ').slice(0, 300), count };
  }

  /** Reads the status of linked issues back; a done issue closes its open defect. */
  async syncStatuses(t?: string): Promise<number> {
    const tenants = t ? [t] : ((await this.db.query(`SELECT DISTINCT tenant_id FROM integrations WHERE status = 'connected'`)).rows as any[]).map((r) => r.tenant_id as string);
    let n = 0;
    for (const tt of tenants) {
      for (const row of await this.active(tt, 'pull_status')) {
        if (!row.sync.pullStatus) continue;
        try {
          const conn = await this.conn(tt, row);
          const links = (await this.db.query(`SELECT id, external_key, defect_id FROM issue_links WHERE integration_id = $1 AND NOT done ORDER BY synced_at NULLS FIRST LIMIT 50`, [row.id])).rows as any[];
          for (const l of links) {
            const st = await P.issueStatus(this.ctx(tt, row.id, 'system'), conn, l.external_key);
            await this.db.query(`UPDATE issue_links SET external_status = $2, done = $3, synced_at = now() WHERE id = $1`, [l.id, st.status, st.done]);
            if (st.done && l.defect_id) {
              const r = await this.db.query(`UPDATE defects SET status = 'closed', updated_at = now() WHERE id = $1 AND status IN ('open','in_progress','fixed') RETURNING number`, [l.defect_id]);
              if (r.rows.length) await audit(this.db, tt, 'system', 'defect.closed_by_sync', `DEF-${String((r.rows[0] as any).number).padStart(4, '0')}`, { issue: l.external_key, status: st.status });
            }
            n++;
          }
          await this.synced(tt, row.id);
        } catch (e) { await this.failed(tt, row.id, e); }
      }
    }
    return n;
  }

  async stories(t: string, id: string, actor: string) {
    const row = await this.get(t, id);
    if (row.status !== 'connected') throw new P.IntegrationError('Connect and test the integration first.');
    return P.pullStories(this.ctx(t, id, actor), await this.conn(t, row));
  }

  startTimer(everyMs = 30 * 60_000): () => void {
    const go = () => void this.syncStatuses().catch((e) => console.error('Integration sync failed:', P.redact(e instanceof Error ? e.message : String(e))));
    const h = setInterval(go, everyMs); h.unref?.();
    return () => clearInterval(h);
  }
}
