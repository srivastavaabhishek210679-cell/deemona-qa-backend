import { createHmac } from 'node:crypto';
import { isPrivateTarget } from '../api/targets.js';

/**
 * Talking to outside tools. Every request: https only on a hosted copy, no private addresses, no
 * redirects followed, a time limit, and nothing secret in what is kept or shown.
 */
export interface Ctx { fetch: typeof fetch; blockPrivate: boolean; log: (action: string, ok: boolean, status: number | null, ms: number, detail: string) => void }
export class IntegrationError extends Error { constructor(message: string, readonly status: number | null = null) { super(message); } }

/** Removes anything that looks like a credential from text that will be kept or shown. */
export function redact(s: string): string {
  return String(s)
    .replace(/\b(Authorization|PRIVATE-TOKEN)["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic|token)\s+)?[^\s"',;]+/gi, '$1 [hidden]')
    .replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, '$1 [hidden]')
    .replace(/\b(token|secret|api[_-]?key)\s*[:=]\s*[^\s"',;]+/gi, '$1=[hidden]')
    .replace(/(access_token|refresh_token|client_secret|api[_-]?key|password|secret)["']?\s*[:=]\s*["']?[^\s"',;&]+/gi, '$1=[hidden]')
    .replace(/\b(ghp|gho|ghu|ghs|github_pat|glpat|xox[abpr])[_-][A-Za-z0-9_-]{8,}/g, '[hidden]')
    .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, '[hidden]')
    .slice(0, 400);
}

export function checkUrl(raw: string, blockPrivate: boolean): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw new IntegrationError('Enter a full address starting with https://'); }
  if (u.username || u.password) throw new IntegrationError('Do not put a user name or password in the address.');
  if (u.protocol !== 'https:' && (blockPrivate || u.protocol !== 'http:')) throw new IntegrationError('Use an https:// address.');
  if (blockPrivate && isPrivateTarget(raw)) throw new IntegrationError('A hosted QA server cannot reach local or private network addresses.');
  return u;
}

export async function call(ctx: Ctx, action: string, url: string, init: RequestInit & { json?: unknown } = {}): Promise<{ status: number; data: any }> {
  checkUrl(url, ctx.blockPrivate);
  const t0 = Date.now();
  const { json, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (json !== undefined && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  headers.set('Accept', headers.get('Accept') ?? 'application/json');
  headers.set('User-Agent', 'DeemonaQA/1.0');
  let res: Response;
  try {
    res = await ctx.fetch(url, { ...rest, headers, body: json !== undefined ? JSON.stringify(json) : rest.body, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    const msg = e instanceof Error ? (e.name === 'TimeoutError' ? 'No answer within 15 seconds' : String((e as any).cause?.code ?? e.message)) : String(e);
    ctx.log(action, false, null, Date.now() - t0, redact(msg));
    throw new IntegrationError(`Could not reach the service: ${redact(msg)}`);
  }
  const ms = Date.now() - t0;
  const text = await res.text().catch(() => '');
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (res.status >= 300 && res.status < 400) {
    ctx.log(action, false, res.status, ms, 'Redirected; redirects are not followed');
    throw new IntegrationError('The service redirected to another address. Check the URL (redirects are not followed, for safety).', res.status);
  }
  if (!res.ok) {
    const why = res.status === 401 ? 'The token was refused (401). It may be wrong, expired or revoked.'
      : res.status === 403 ? 'The token is valid but not allowed to do this (403). Check its permissions.'
      : res.status === 404 ? 'Not found (404). Check the URL, project or repository.'
      : res.status === 429 ? 'The service is rate-limiting requests (429). It will be retried later.'
      : `The service answered HTTP ${res.status}.`;
    const extra = typeof data === 'object' && data ? (data.errorMessages?.join(' ') || data.message || data.error || (data.errors && JSON.stringify(data.errors)) || '') : '';
    ctx.log(action, false, res.status, ms, redact(`${why} ${extra}`));
    throw new IntegrationError(`${why}${extra ? ' ' + redact(String(extra)).slice(0, 200) : ''}`, res.status);
  }
  ctx.log(action, true, res.status, ms, '');
  return { status: res.status, data };
}

const basic = (user: string, pass: string) => 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
const trim = (u: string) => u.replace(/\/+$/, '');

export interface Conn { provider: string; auth: 'token' | 'oauth'; config: Record<string, any>; secret: Record<string, any> }
export interface IssueInput { title: string; body: string; labels?: string[]; screenshot?: { data: Buffer; mime: string; name: string } | null }
export interface IssueRef { key: string; url: string; status?: string; done?: boolean }

// ---------- Jira ----------
function jiraBase(c: Conn): { base: string; auth: string; site: string } {
  if (c.auth === 'oauth') {
    if (!c.secret.cloudId || !c.secret.accessToken) throw new IntegrationError('Jira is not connected through OAuth yet.');
    return { base: `https://api.atlassian.com/ex/jira/${c.secret.cloudId}`, auth: 'Bearer ' + c.secret.accessToken, site: trim(c.config.baseUrl || c.secret.siteUrl || '') };
  }
  if (!c.config.email || !c.secret.token) throw new IntegrationError('Add the account email and API token.');
  return { base: trim(c.config.baseUrl), auth: basic(c.config.email, c.secret.token), site: trim(c.config.baseUrl) };
}
/** Jira's rich text: plain paragraphs, keeping it simple and safe. */
const adf = (text: string) => ({ type: 'doc', version: 1, content: text.split(/\n{2,}/).slice(0, 60).map((p) => ({ type: 'paragraph', content: p.trim() ? [{ type: 'text', text: p.slice(0, 4000) }] : [] })) });

// ---------- the operations each tool supports ----------
export async function testConnection(ctx: Ctx, c: Conn): Promise<string> {
  switch (c.provider) {
    case 'jira': {
      const j = jiraBase(c);
      const me = (await call(ctx, 'test', `${j.base}/rest/api/3/myself`, { headers: { Authorization: j.auth } })).data;
      if (c.config.projectKey) await call(ctx, 'test', `${j.base}/rest/api/3/project/${encodeURIComponent(c.config.projectKey)}`, { headers: { Authorization: j.auth } });
      return `Signed in to Jira as ${me?.displayName ?? me?.emailAddress ?? 'the QA account'}${c.config.projectKey ? `; project ${c.config.projectKey} found` : ''}.`;
    }
    case 'github': {
      const base = trim(c.config.baseUrl || 'https://api.github.com');
      const r = (await call(ctx, 'test', `${base}/repos/${c.config.repo}`, { headers: ghHeaders(c) })).data;
      if (r?.has_issues === false) throw new IntegrationError(`Issues are turned off in ${c.config.repo}.`);
      return `Reached ${r?.full_name ?? c.config.repo}${r?.private ? ' (private)' : ''}.`;
    }
    case 'gitlab': {
      const r = (await call(ctx, 'test', `${glBase(c)}/projects/${encodeURIComponent(c.config.project)}`, { headers: { 'PRIVATE-TOKEN': c.secret.token } })).data;
      return `Reached ${r?.path_with_namespace ?? c.config.project}.`;
    }
    case 'azure': {
      const r = (await call(ctx, 'test', `https://dev.azure.com/${encodeURIComponent(c.config.organization)}/_apis/projects/${encodeURIComponent(c.config.project)}?api-version=7.1`, { headers: { Authorization: basic('', c.secret.token) } })).data;
      return `Reached project ${r?.name ?? c.config.project}.`;
    }
    case 'jenkins': {
      const r = (await call(ctx, 'test', `${trim(c.config.baseUrl)}/me/api/json`, { headers: { Authorization: basic(c.config.username, c.secret.token) } })).data;
      return `Signed in to Jenkins as ${r?.fullName ?? c.config.username}.`;
    }
    case 'testrail': {
      const r = (await call(ctx, 'test', `${trim(c.config.baseUrl)}/index.php?/api/v2/get_project/${encodeURIComponent(c.config.projectId)}`, { headers: { Authorization: basic(c.config.username, c.secret.token) } })).data;
      return `Reached TestRail project ${r?.name ?? c.config.projectId}.`;
    }
    case 'twilio': {
      const r = (await call(ctx, 'test', `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(c.config.accountSid)}.json`, { headers: { Authorization: basic(c.secret.keySid || c.config.accountSid, c.secret.token) } })).data;
      return `Reached Twilio account ${r?.friendly_name ?? ''}`.trim() + '.';
    }
    case 'webhook': {
      await sendEvent(ctx, c, { event: 'test', message: 'Test event from Deemona QA', at: new Date().toISOString() });
      return 'The endpoint accepted a signed test event.';
    }
    default: throw new IntegrationError('This tool has no connection test.');
  }
}

const ghHeaders = (c: Conn) => ({ Authorization: 'Bearer ' + c.secret.token, 'X-GitHub-Api-Version': '2022-11-28', Accept: 'application/vnd.github+json' });
const glBase = (c: Conn) => trim(c.config.baseUrl || 'https://gitlab.com') + '/api/v4';
const listOf = (v: unknown) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);

export async function createIssue(ctx: Ctx, c: Conn, i: IssueInput): Promise<IssueRef> {
  switch (c.provider) {
    case 'jira': {
      const j = jiraBase(c);
      const r = (await call(ctx, 'issue.create', `${j.base}/rest/api/3/issue`, { method: 'POST', headers: { Authorization: j.auth }, json: {
        fields: { project: { key: c.config.projectKey }, issuetype: { name: c.config.issueType || 'Bug' }, summary: i.title.slice(0, 250), description: adf(i.body), labels: (i.labels ?? []).map((l) => l.replace(/\s+/g, '-')) },
      } })).data;
      if (i.screenshot) {
        const fd = new FormData();
        fd.append('file', new Blob([new Uint8Array(i.screenshot.data)], { type: i.screenshot.mime }), i.screenshot.name);
        await call(ctx, 'issue.attach', `${j.base}/rest/api/3/issue/${r.key}/attachments`, { method: 'POST', headers: { Authorization: j.auth, 'X-Atlassian-Token': 'no-check' }, body: fd }).catch(() => undefined);
      }
      return { key: r.key, url: `${j.site}/browse/${r.key}` };
    }
    case 'github': {
      const base = trim(c.config.baseUrl || 'https://api.github.com');
      const r = (await call(ctx, 'issue.create', `${base}/repos/${c.config.repo}/issues`, { method: 'POST', headers: ghHeaders(c), json: { title: i.title.slice(0, 250), body: i.body.slice(0, 60000), labels: [...listOf(c.config.labels), ...(i.labels ?? [])] } })).data;
      return { key: `#${r.number}`, url: r.html_url };
    }
    case 'gitlab': {
      const r = (await call(ctx, 'issue.create', `${glBase(c)}/projects/${encodeURIComponent(c.config.project)}/issues`, { method: 'POST', headers: { 'PRIVATE-TOKEN': c.secret.token }, json: { title: i.title.slice(0, 250), description: i.body.slice(0, 60000), labels: [...listOf(c.config.labels), ...(i.labels ?? [])].join(',') } })).data;
      return { key: `#${r.iid}`, url: r.web_url };
    }
    case 'azure': {
      const type = encodeURIComponent(c.config.workItemType || 'Bug');
      const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const html = i.body.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
      const r = (await call(ctx, 'issue.create', `https://dev.azure.com/${encodeURIComponent(c.config.organization)}/${encodeURIComponent(c.config.project)}/_apis/wit/workitems/$${type}?api-version=7.1`, {
        method: 'POST', headers: { Authorization: basic('', c.secret.token), 'Content-Type': 'application/json-patch+json' },
        json: [{ op: 'add', path: '/fields/System.Title', value: i.title.slice(0, 250) }, { op: 'add', path: '/fields/Microsoft.VSTS.TCM.ReproSteps', value: html }, { op: 'add', path: '/fields/System.Tags', value: ['deemona-qa', ...(i.labels ?? [])].join('; ') }],
      })).data;
      return { key: String(r.id), url: r._links?.html?.href ?? `https://dev.azure.com/${c.config.organization}/${encodeURIComponent(c.config.project)}/_workitems/edit/${r.id}` };
    }
    default: throw new IntegrationError('This tool does not create issues.');
  }
}

export async function comment(ctx: Ctx, c: Conn, key: string, text: string): Promise<void> {
  switch (c.provider) {
    case 'jira': { const j = jiraBase(c); await call(ctx, 'issue.comment', `${j.base}/rest/api/3/issue/${encodeURIComponent(key)}/comment`, { method: 'POST', headers: { Authorization: j.auth }, json: { body: adf(text) } }); return; }
    case 'github': await call(ctx, 'issue.comment', `${trim(c.config.baseUrl || 'https://api.github.com')}/repos/${c.config.repo}/issues/${key.replace('#', '')}/comments`, { method: 'POST', headers: ghHeaders(c), json: { body: text } }); return;
    case 'gitlab': await call(ctx, 'issue.comment', `${glBase(c)}/projects/${encodeURIComponent(c.config.project)}/issues/${key.replace('#', '')}/notes`, { method: 'POST', headers: { 'PRIVATE-TOKEN': c.secret.token }, json: { body: text } }); return;
    case 'azure': await call(ctx, 'issue.comment', `https://dev.azure.com/${encodeURIComponent(c.config.organization)}/${encodeURIComponent(c.config.project)}/_apis/wit/workItems/${encodeURIComponent(key)}/comments?api-version=7.1-preview.4`, { method: 'POST', headers: { Authorization: basic('', c.secret.token) }, json: { text } }); return;
    default: throw new IntegrationError('This tool does not take comments.');
  }
}

/** Moves a Jira issue to the status named in the settings, if that move is available. */
export async function transition(ctx: Ctx, c: Conn, key: string, toName: string): Promise<boolean> {
  if (c.provider !== 'jira' || !toName) return false;
  const j = jiraBase(c);
  const t = (await call(ctx, 'issue.transitions', `${j.base}/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, { headers: { Authorization: j.auth } })).data;
  const hit = (t?.transitions ?? []).find((x: any) => String(x.name).toLowerCase() === toName.toLowerCase() || String(x.to?.name).toLowerCase() === toName.toLowerCase());
  if (!hit) return false;
  await call(ctx, 'issue.transition', `${j.base}/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, { method: 'POST', headers: { Authorization: j.auth }, json: { transition: { id: hit.id } } });
  return true;
}

/** The issue's current status, and whether the tool considers it done. */
export async function issueStatus(ctx: Ctx, c: Conn, key: string): Promise<{ status: string; done: boolean }> {
  switch (c.provider) {
    case 'jira': {
      const j = jiraBase(c);
      const r = (await call(ctx, 'issue.status', `${j.base}/rest/api/3/issue/${encodeURIComponent(key)}?fields=status`, { headers: { Authorization: j.auth } })).data;
      return { status: r?.fields?.status?.name ?? '', done: r?.fields?.status?.statusCategory?.key === 'done' };
    }
    case 'github': {
      const r = (await call(ctx, 'issue.status', `${trim(c.config.baseUrl || 'https://api.github.com')}/repos/${c.config.repo}/issues/${key.replace('#', '')}`, { headers: ghHeaders(c) })).data;
      return { status: r?.state ?? '', done: r?.state === 'closed' };
    }
    case 'gitlab': {
      const r = (await call(ctx, 'issue.status', `${glBase(c)}/projects/${encodeURIComponent(c.config.project)}/issues/${key.replace('#', '')}`, { headers: { 'PRIVATE-TOKEN': c.secret.token } })).data;
      return { status: r?.state ?? '', done: r?.state === 'closed' };
    }
    case 'azure': {
      const r = (await call(ctx, 'issue.status', `https://dev.azure.com/${encodeURIComponent(c.config.organization)}/${encodeURIComponent(c.config.project)}/_apis/wit/workitems/${encodeURIComponent(key)}?fields=System.State&api-version=7.1`, { headers: { Authorization: basic('', c.secret.token) } })).data;
      const st = r?.fields?.['System.State'] ?? '';
      return { status: st, done: ['closed', 'done', 'resolved', 'removed'].includes(String(st).toLowerCase()) };
    }
    default: throw new IntegrationError('This tool has no issues.');
  }
}

/** User stories from Jira, as requirement text for test generation. */
export async function pullStories(ctx: Ctx, c: Conn, max = 25): Promise<{ key: string; title: string; text: string; url: string }[]> {
  if (c.provider !== 'jira') throw new IntegrationError('Only Jira provides user stories here.');
  const j = jiraBase(c);
  const jql = c.config.storiesJql || `project = "${c.config.projectKey}" AND issuetype = Story AND statusCategory != Done ORDER BY updated DESC`;
  const r = (await call(ctx, 'stories.pull', `${j.base}/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&maxResults=${max}&fields=summary,description`, { headers: { Authorization: j.auth } })).data;
  const plain = (n: any): string => (!n ? '' : typeof n === 'string' ? n : n.text ? n.text : Array.isArray(n.content) ? n.content.map(plain).join(n.type === 'paragraph' ? '' : '\n') : '');
  return (r?.issues ?? []).map((x: any) => ({ key: x.key, title: x.fields?.summary ?? '', text: plain(x.fields?.description).trim().slice(0, 6000), url: `${j.site}/browse/${x.key}` }));
}

/** Results of one Deemona run as a new TestRail run. Cases are matched by a tag like C1234. */
export async function pushTestRail(ctx: Ctx, c: Conn, runName: string, results: { caseId: number; ok: boolean; blocked?: boolean; comment: string }[]): Promise<{ runId: number; count: number }> {
  if (!results.length) return { runId: 0, count: 0 };
  const base = `${trim(c.config.baseUrl)}/index.php?/api/v2`;
  const auth = { Authorization: basic(c.config.username, c.secret.token) };
  const run = (await call(ctx, 'results.run', `${base}/add_run/${encodeURIComponent(c.config.projectId)}`, { method: 'POST', headers: auth, json: {
    name: runName.slice(0, 250), include_all: false, case_ids: [...new Set(results.map((r) => r.caseId))], ...(c.config.suiteId ? { suite_id: Number(c.config.suiteId) } : {}),
  } })).data;
  await call(ctx, 'results.push', `${base}/add_results_for_cases/${run.id}`, { method: 'POST', headers: auth, json: {
    results: results.map((r) => ({ case_id: r.caseId, status_id: r.ok ? 1 : r.blocked ? 2 : 5, comment: r.comment.slice(0, 4000) })),
  } });
  return { runId: run.id, count: results.length };
}

export async function sendSms(ctx: Ctx, c: Conn, text: string): Promise<number> {
  let n = 0;
  for (const to of listOf(c.config.to).slice(0, 10)) {
    const body = new URLSearchParams({ To: to, From: c.config.from, Body: text.slice(0, 600) });
    await call(ctx, 'sms.send', `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(c.config.accountSid)}/Messages.json`, {
      method: 'POST', headers: { Authorization: basic(c.secret.keySid || c.config.accountSid, c.secret.token), 'Content-Type': 'application/x-www-form-urlencoded' }, body,
    });
    n++;
  }
  return n;
}

/** Posts an event signed with HMAC-SHA256 over "timestamp.body", so the receiver can check it. */
export async function sendEvent(ctx: Ctx, c: Conn, payload: Record<string, unknown>): Promise<void> {
  const body = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = createHmac('sha256', String(c.secret.token)).update(`${ts}.${body}`).digest('hex');
  await call(ctx, 'event.' + String(payload.event ?? 'send'), c.config.url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Deemona-Timestamp': ts, 'X-Deemona-Signature': `sha256=${sig}` }, body });
}
