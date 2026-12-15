import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDashboard, type StartRun } from '../src/api/dashboard.js';
import { AuthService } from '../src/auth/service.js';
import { MemoryMailer } from '../src/auth/mailer.js';
import { ScriptedLlm, type LlmRequest } from '../src/compiler/llm.js';
import { CompiledTestStore } from '../src/compiler/store.js';
import type { Db } from '../src/db/index.js';
import { MissingInbox } from '../src/inbox/resendInbox.js';
import { RunStore } from '../src/orchestrator/runStore.js';
import { TenantRegistry, type Role } from '../src/registry/service.js';
import type { Engine } from '../src/run/jobs.js';
import { Alerter } from '../src/run/alerts.js';
import { ScenarioStore } from '../src/scenarios/store.js';
import { applyRetention } from '../src/settings/retention.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

const HOST = '127.0.0.1:4200';
const PW = 'correct horse battery';
const ANSWER = JSON.stringify({
  requirements: [{ id: 'R1', text: 'Sign in' }],
  cases: Array.from({ length: 6 }, (_, i) => ({ title: `Generated case ${i + 1}`, module: 'Auth', type: 'functional', priority: 'high', steps: [{ action: 'Open the page', data: '', expected: '' }], expected: 'It opens', covers: ['R1'] })),
});
let db: Db;
let dash: ReturnType<typeof createDashboard>;
let tenantId = '';
let appId = '';
const cookies: Record<string, string> = {};
const emails: Record<string, string> = {};
let other = '';
const started: any[] = [];
const llmRequests: LlmRequest[] = [];
const modelsAsked: (string | undefined)[] = [];
const posted: { url: string; body: any }[] = [];
const n = Math.random().toString(36).slice(2, 8);

const get = (url: string, as = cookies.owner!) => request(dash).get(url).set('Host', HOST).set('Cookie', as);
const send = (m: 'post' | 'put' | 'patch' | 'delete', url: string, body: unknown = {}, as = cookies.owner!) =>
  request(dash)[m](url).set('Host', HOST).set('Cookie', as).set('X-QA-Dashboard', '1').send(body as object);
const settings = async () => (await get('/api/settings').expect(200)).body;
const putSec = (section: string, patch: Record<string, unknown>, as = cookies.owner!) => ({
  expect: async (code: number) => {
    const cur = (await settings()).sections[section];
    return send('put', '/api/settings/' + section, { ...cur, ...patch }, as).expect(code);
  },
});
const settle = async () => {
  for (let i = 0; i < 100; i++) {
    const a = (await get('/api/active')).body.active;
    if (!a || (a.state !== 'running' && !(a.queued ?? []).length)) return;
    await new Promise((r) => setTimeout(r, 30));
  }
};

beforeAll(async () => {
  db = await freshDb();
  const vault = testVault();
  const t = await twoTenants(db);
  tenantId = t.a.tenantId;
  const reg = new TenantRegistry(db, vault, tenantId);
  appId = (await reg.createApplication({ name: 'Finance OS', baseUrl: 'https://staging.finance.example.com', environment: 'staging' })).id;
  const store = new ScenarioStore(db, tenantId);
  await store.create(appId, 'TC-001', { title: 'Sign in', section: 'Auth', steps: 'Open the page', expected: 'Works' }, 'seed');
  const c = await store.get(appId, 'TC-001');
  const compiled = new CompiledTestStore(db, tenantId);
  await compiled.save(appId, { scenarioId: 'TC-001', sourceHash: c!.sourceHash, code: 'await page.goto("/")', model: 'm', attempts: 1 });
  await compiled.setStatus(appId, ['TC-001'], 'approved', 'seed');
  const engine: Engine = {
    model: 'claude-haiku-4-5', allowedModels: ['claude-haiku-4-5', 'claude-sonnet-4-5'], aiConfigured: true, canUseBrowser: false,
    makeLlm: (model?: string) => { modelsAsked.push(model); const l = new ScriptedLlm([ANSWER]); const orig = l.complete.bind(l); return { model: model ?? 'claude-haiku-4-5', complete: async (q: LlmRequest) => { llmRequests.push(q); return orig(q); } }; },
    makeTrial: (async () => { throw new Error('no'); }) as unknown as Engine['makeTrial'], explore: async () => null, record: async () => '',
    inbox: () => new MissingInbox(), workDir: '/tmp/s', debugDir: '/tmp/s', browserOpts: () => ({ noSandbox: true }),
  };
  const startRun: StartRun = async (req) => {
    started.push(req);
    const rs = new RunStore(db, req.tenantId);
    const runId = await rs.createRun(req.applicationId, req.trigger ?? 'dashboard', req.meta);
    await rs.markFinished(runId, 'completed');
    return { runId, summary: { counts: {} } as any, seedLog: [], ignoredDependencies: [], parallel: { workers: 1, alone: [] } };
  };
  const fetchImpl = (async (url: string, init: any) => { posted.push({ url, body: JSON.parse(init.body) }); return new Response('ok'); }) as unknown as typeof fetch;
  const auth = new AuthService(db, new MemoryMailer(), { publicUrl: `http://${HOST}`, allowRegistration: false });
  dash = createDashboard({ db, vault, auth, startRun, engine, allowedHosts: [HOST], rateLimitScale: 100, alerter: new Alerter({ db, mailer: new MemoryMailer(), vault, publicUrl: 'https://qa.example.com', fetchImpl }) });
  for (const role of ['owner', 'admin', 'qa_manager', 'qa_lead', 'qa_engineer', 'tester', 'viewer'] as Role[]) {
    const email = `set-${role}-${n}@a.test`;
    await t.admin.addUser(tenantId, email, role);
    await auth.setPasswordByEmail(email, PW);
    const r = await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email, password: PW }).expect(200);
    cookies[role] = String(r.headers['set-cookie']![0]).split(';')[0]!;
    emails[role] = email;
  }
  const oe = `set-other-${n}@b.test`;
  await t.admin.addUser(t.b.tenantId, oe, 'owner');
  await auth.setPasswordByEmail(oe, PW);
  other = String((await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email: oe, password: PW })).headers['set-cookie']![0]).split(';')[0]!;
});
afterAll(async () => { await db.close(); });

describe('who may change what', () => {
  it('lets everyone read, and only the right roles change each section', async () => {
    const v = (await get('/api/settings', cookies.viewer).expect(200)).body;
    expect(v.can).toMatchObject({ organization: false, ai: false, execution: false });
    const m = (await get('/api/settings', cookies.qa_manager).expect(200)).body;
    expect(m.can).toMatchObject({ organization: false, ai: false, environments: false, execution: true, notifications: true, customFields: true, project: true });
    await putSec('ai', { model: 'claude-sonnet-4-5' }, cookies.qa_engineer).expect(403);
    await putSec('ai', { model: 'claude-sonnet-4-5' }, cookies.qa_manager).expect(403);
    await putSec('retention', { evidenceDays: 30 }, cookies.qa_lead).expect(403);
    await putSec('execution', { timeoutSeconds: 90 }, cookies.qa_manager).expect(200);
    await putSec('execution', { timeoutSeconds: 90 }, cookies.qa_engineer).expect(403);
    await send('post', '/api/settings/environments', { applicationId: appId, name: 'UAT', kind: 'uat', baseUrl: 'https://uat.example.com' }, cookies.qa_manager).expect(403);
  });

  it('saves the organization and renames the workspace, and audits it', async () => {
    const r = await send('put', '/api/settings/organization', { ...(await settings()).sections.organization, workspaceName: 'Deemona Digital', legalName: 'Deemona Global Solutions', timezone: 'Asia/Kolkata', numberFormat: 'international' }).expect(200);
    expect(r.body.changed).toEqual(expect.arrayContaining(['workspaceName', 'legalName', 'numberFormat']));
    const s = await settings();
    expect(s.workspace.name).toBe('Deemona Digital');
    expect(s.workspace.code).toMatch(/^DQA-[0-9A-F]{8}$/);
    await putSec('organization', { timezone: 'Mars/Olympus' }).expect(400);
    await putSec('organization', { unknownKey: true }).expect(400);
    const ev = (await get('/api/access/audit?q=Organization').expect(200)).body.events;
    expect(ev[0]).toMatchObject({ action: 'setting.changed', target: 'Organization Settings' });
    expect(ev[0].detail.legalName.to).toBe('Deemona Global Solutions');
  });
});

describe('AI & Test Generation', () => {
  const gen = { text: 'Users sign in with email and password and see the dashboard.', types: ['functional'], coverage: 'comprehensive', confirm: true };
  it('uses only allowed models, the organization prompt, the case limit, and logs each call', async () => {
    await putSec('ai', { model: 'claude-opus-9' }).expect(409);
    await putSec('ai', { model: 'claude-sonnet-4-5', useOrgPrompt: true, orgPrompt: 'Always use data-testid locators. Never use real customer names.', maxCasesPerRequest: 3 }).expect(200);
    const g = (await send('post', `/api/apps/${appId}/generate`, gen).expect(200)).body;
    expect(modelsAsked.at(-1)).toBe('claude-sonnet-4-5');
    expect(g.cases).toHaveLength(3);
    const prompt = llmRequests.at(-1)!.messages[0]!.content as string;
    expect(prompt).toContain('Standing instructions from the organization');
    expect(prompt).toContain('data-testid');
    expect(prompt).toMatch(/between \d+ and 3 cases/);
    const log = (await get('/api/settings/ai-activity').expect(200)).body;
    expect(log.rows[0]).toMatchObject({ feature: 'generation', model: 'claude-sonnet-4-5', input_tokens: 100, output_tokens: 50, actor: emails.owner, app: 'Finance OS' });
    await get('/api/settings/ai-activity', cookies.qa_manager).expect(403);
  });

  it('turns features off, and stops logging when asked', async () => {
    await putSec('ai', { generation: false }).expect(200);
    const r = await send('post', `/api/apps/${appId}/generate`, gen).expect(409);
    expect(r.body.error).toMatch(/turned off/);
    await putSec('ai', { generation: true, activityLog: false }).expect(200);
    const before = (await get('/api/settings/ai-activity')).body.total;
    await send('post', `/api/apps/${appId}/generate`, gen).expect(200);
    expect((await get('/api/settings/ai-activity')).body.total).toBe(before);
    await putSec('ai', { activityLog: true, model: '' }).expect(200);
  });
});

describe('environments', () => {
  let uat = '', prod = '';
  it('lists the primary environment, adds others, checks addresses, keeps the primary in step', async () => {
    const s = await settings();
    const primary = s.environments.find((e: any) => e.applicationId === appId && e.primary);
    expect(primary).toMatchObject({ name: 'Staging', kind: 'staging', baseUrl: 'https://staging.finance.example.com' });
    await send('post', '/api/settings/environments', { applicationId: appId, name: 'UAT', kind: 'uat', baseUrl: 'javascript:alert(1)' }).expect(400);
    uat = (await send('post', '/api/settings/environments', { applicationId: appId, name: 'UAT', kind: 'uat', baseUrl: 'https://uat.finance.example.com/' }).expect(201)).body.environment.id;
    prod = (await send('post', '/api/settings/environments', { applicationId: appId, name: 'Production', kind: 'production', baseUrl: 'https://finance.example.com' }, cookies.admin).expect(201)).body.environment.id;
    await send('post', '/api/settings/environments', { applicationId: appId, name: 'UAT', kind: 'uat', baseUrl: 'https://x.example.com' }).expect(409);
    // Changing the primary changes the application, and the other way round.
    await send('put', `/api/settings/environments/${primary.id}`, { baseUrl: 'https://stage2.finance.example.com' }).expect(200);
    expect((await get('/api/apps')).body.apps.find((a: any) => a.id === appId).baseUrl).toBe('https://stage2.finance.example.com');
    await send('put', `/api/settings/environments/${primary.id}`, { status: 'inactive' }).expect(409);
    await send('delete', `/api/settings/environments/${primary.id}`).expect(409);
    // Another workspace cannot touch them.
    await send('put', `/api/settings/environments/${uat}`, { name: 'Hacked' }, other).expect(404);
    expect((await get('/api/settings', other)).body.environments.some((e: any) => e.id === uat)).toBe(false);
  });

  it('runs in a chosen environment, with its permission check, and refuses inactive ones', async () => {
    const p = (await send('post', `/api/apps/${appId}/runs/preview`, {}).expect(200)).body;
    expect(p.environments.map((e: any) => e.name)).toEqual(['Staging', 'Production', 'UAT']);
    expect(p.environments.find((e: any) => e.name === 'Production').canRun).toBe(true);
    await send('post', `/api/apps/${appId}/runs`, { suite: 'all', environmentId: uat }).expect(202);
    await settle();
    expect(started.at(-1).meta.plan.environmentId).toBe(uat);
    expect(started.at(-1).meta.environment).toBe('uat');
    expect(started.at(-1).meta.name).toContain('(UAT)');
    // Testers may not run production by default; owners must type the name.
    await send('post', `/api/apps/${appId}/runs`, { suite: 'all', environmentId: prod, confirmProduction: 'Finance OS' }, cookies.tester).expect(403);
    await send('post', `/api/apps/${appId}/runs`, { suite: 'all', environmentId: prod }).expect(428);
    await send('post', `/api/apps/${appId}/runs`, { suite: 'all', environmentId: prod, confirmProduction: 'Finance OS' }).expect(202);
    await settle();
    await send('put', `/api/settings/environments/${uat}`, { status: 'inactive' }).expect(200);
    await send('post', `/api/apps/${appId}/runs`, { suite: 'all', environmentId: uat }).expect(409);
    const ev = (await get('/api/access/audit?q=UAT').expect(200)).body.events.map((e: any) => e.action);
    expect(ev).toEqual(expect.arrayContaining(['environment.added', 'environment.changed']));
  });
});

describe('test execution', () => {
  it('allows only the browsers and devices set, and refuses impossible pairs', async () => {
    await putSec('execution', { browsers: ['chromium'], defaultBrowser: 'firefox' }).expect(400);
    await putSec('execution', { browsers: ['chromium', 'firefox'], devices: ['desktop', 'android'], defaultBrowser: 'chromium' }).expect(200);
    await send('post', `/api/apps/${appId}/runs`, { suite: 'all', browser: 'webkit' }).expect(409);
    await send('post', `/api/apps/${appId}/runs`, { suite: 'all', browser: 'firefox', device: 'android' }).expect(409);
    await send('post', `/api/apps/${appId}/runs`, { suite: 'all', browser: 'chromium', device: 'android' }).expect(202);
    await settle();
    expect(started.at(-1).meta.plan).toMatchObject({ browser: 'chromium', device: 'android' });
    const p = (await send('post', `/api/apps/${appId}/runs/preview`, {})).body;
    expect(p.execution).toMatchObject({ browsers: ['chromium', 'firefox'], devices: ['desktop', 'android'] });
  });
});

describe('notifications', () => {
  it('keeps Slack and Teams addresses secret and sends each event only where it is switched on', async () => {
    const base = { emails: ['qa@a.test'], onFailure: true, onRecovery: true, scheduledOnly: false };
    await send('put', '/api/alerts', { ...base, slackUrl: 'https://evil.example.com/hook' }).expect(400);
    await send('put', '/api/alerts', { ...base, teamsUrl: 'https://hooks.slack.com/services/x' }).expect(400);
    await send('put', '/api/alerts', { ...base, slackUrl: 'https://hooks.slack.com/services/T0/B0/secret1234' }, cookies.qa_engineer).expect(403);
    const r = await send('put', '/api/alerts', { ...base, slackUrl: 'https://hooks.slack.com/services/T0/B0/secret1234', teamsUrl: 'https://acme.webhook.office.com/webhookb2/abcd' }, cookies.qa_manager).expect(200);
    expect(r.body.alerts).toMatchObject({ slackSet: true, slackHint: '…1234', teamsSet: true });
    expect(JSON.stringify(r.body)).not.toContain('secret1234');
    expect(JSON.stringify((await settings()).notifications)).not.toContain('secret1234');
    const audit = (await get('/api/access/audit?q=Notifications')).body.events[0];
    expect(audit.detail.changed).toEqual(expect.arrayContaining(['slackUrl', 'teamsUrl']));
    expect(JSON.stringify(audit)).not.toContain('secret1234');
    // A defect goes to Slack and Teams by default; switch Teams off for defects.
    const s0 = (await get('/api/alerts')).body.alerts;
    await send('put', '/api/alerts', { ...base, events: { ...s0.events, defect: { ...s0.events.defect, teams: false } } }).expect(200);
    const runId = (await db.query(`SELECT id FROM runs WHERE tenant_id = $1 LIMIT 1`, [tenantId])).rows[0] as any;
    const rr = (await db.query(`INSERT INTO run_results (tenant_id, run_id, scenario_external_id, status, message) VALUES ($1,$2,'TC-001','fail','Totals differ') RETURNING id`, [tenantId, runId.id])).rows[0] as any;
    posted.length = 0;
    await send('post', `/api/run-results/${rr.id}/defects`, { title: 'Totals are wrong', severity: 'S2' }).expect(201);
    await new Promise((r2) => setTimeout(r2, 80));
    expect(posted.map((p) => new URL(p.url).hostname)).toEqual(['hooks.slack.com']);
    expect(posted[0]!.body.text).toContain('Totals are wrong');
    // Saving without the address keeps it; null removes it.
    await send('put', '/api/alerts', base).expect(200);
    expect((await get('/api/alerts')).body.alerts.slackSet).toBe(true);
    await send('put', '/api/alerts', { ...base, slackUrl: null }).expect(200);
    expect((await get('/api/alerts')).body.alerts.slackSet).toBe(false);
  });
});

describe('workflow, project defaults and custom fields', () => {
  it('stops the author approving their own case when four-eyes is on', async () => {
    const c = { title: 'Export the ledger', section: 'Reports', steps: 'Open reports and export', expected: 'A file downloads' };
    await send('post', `/api/apps/${appId}/cases`, { ...c, id: 'TC-010' }, cookies.qa_lead).expect(201);
    const sc = await new ScenarioStore(db, tenantId).get(appId, 'TC-010');
    await new CompiledTestStore(db, tenantId).save(appId, { scenarioId: 'TC-010', sourceHash: sc!.sourceHash, code: 'await page.goto("/")', model: 'm', attempts: 1 });
    await putSec('workflow', { fourEyes: true }, cookies.qa_manager).expect(403);
    await putSec('workflow', { fourEyes: true }).expect(200);
    await send('post', `/api/apps/${appId}/cases/status`, { ids: ['TC-010'], status: 'approved' }, cookies.qa_lead).expect(403);
    const ok = (await send('post', `/api/apps/${appId}/cases/status`, { ids: ['TC-010'], status: 'approved' }, cookies.qa_manager).expect(200)).body;
    expect(ok.changed).toBe(1);
    const row = (await db.query(`SELECT approved_by FROM compiled_tests WHERE tenant_id = $1 AND scenario_external_id = 'TC-010'`, [tenantId])).rows[0] as any;
    expect(row.approved_by).toBe(emails.qa_manager);
    await putSec('workflow', { fourEyes: false }).expect(200);
  });

  it('applies project defaults to new cases', async () => {
    await putSec('project', { defaultPriority: 'high', defaultType: 'regression', casePrefix: 'fin' }, cookies.qa_manager).expect(200);
    expect((await settings()).sections.project.casePrefix).toBe('FIN');
    await send('post', `/api/apps/${appId}/cases`, { id: 'TC-011', title: 'Default case', steps: 'Open the page', expected: 'Works' }, cookies.qa_engineer).expect(201);
    const c = await new ScenarioStore(db, tenantId).get(appId, 'TC-011');
    expect([c!.priority, c!.testType]).toEqual(['high', 'regression']);
  });

  it('defines custom fields and checks their values on cases', async () => {
    await putSec('customFields', { fields: [{ key: 'module_owner', label: 'Module owner', type: 'text' }, { key: 'risk', label: 'Risk', type: 'select', options: ['Low'] }] }, cookies.qa_manager).expect(400);
    await putSec('customFields', { fields: [{ key: 'module_owner', label: 'Module owner', type: 'text', required: true }, { key: 'risk', label: 'Risk', type: 'select', options: ['Low', 'High'] }, { key: 'release', label: 'Release', type: 'date' }] }, cookies.qa_manager).expect(200);
    const c = { title: 'Custom case', section: 'Auth', steps: 'Open the page', expected: 'Works' };
    await send('post', `/api/apps/${appId}/cases`, { ...c, id: 'TC-012' }).expect(400); // required field missing
    await send('post', `/api/apps/${appId}/cases`, { ...c, id: 'TC-012', custom: { module_owner: 'Priya', risk: 'Medium' } }).expect(400);
    await send('post', `/api/apps/${appId}/cases`, { ...c, id: 'TC-012', custom: { module_owner: 'Priya', risk: 'High', ignored: 'x' } }).expect(201);
    await send('patch', `/api/apps/${appId}/cases/TC-012`, { custom: { release: '2026-12-31' } }).expect(200);
    const d = (await get(`/api/apps/${appId}/cases/TC-012`).expect(200)).body;
    expect(d.custom).toEqual({ module_owner: 'Priya', risk: 'High', release: '2026-12-31' });
    expect(d.customFields.map((f: any) => f.key)).toEqual(['module_owner', 'risk', 'release']);
    await send('patch', `/api/apps/${appId}/cases/TC-012`, { custom: { release: 'next week' } }).expect(400);
    await putSec('customFields', { fields: [] }, cookies.qa_manager).expect(200);
  });
});

describe('data retention', () => {
  it('removes old evidence and old runs, keeps the audit log, and records the clean-up', async () => {
    const rs = new RunStore(db, tenantId);
    const old = await rs.createRun(appId, 'dashboard', {});
    await rs.markFinished(old, 'completed');
    await db.query(`UPDATE runs SET created_at = now() - interval '400 days' WHERE id = $1`, [old]);
    const recent = await rs.createRun(appId, 'dashboard', {});
    await rs.markFinished(recent, 'completed');
    const res1 = (await db.query(`INSERT INTO run_results (tenant_id, run_id, scenario_external_id, status, message) VALUES ($1,$2,'TC-001','fail','x') RETURNING id`, [tenantId, recent])).rows[0] as any;
    await db.query(`INSERT INTO evidence (tenant_id, result_id, kind, detail, data, mime, size, created_at) VALUES ($1,$2,'screenshot','shot', '\\x89504e47'::bytea, 'image/png', 4, now() - interval '40 days')`, [tenantId, res1.id]);
    await putSec('retention', { evidenceDays: 3 }).expect(400);
    await putSec('retention', { evidenceDays: 30, runDays: 365 }).expect(200);
    expect((await get('/api/settings/retention/preview')).body).toEqual({ evidence: 1, runs: 1 });
    await send('post', '/api/settings/retention/apply', {}, cookies.qa_manager).expect(403);
    const r = (await send('post', '/api/settings/retention/apply').expect(200)).body;
    expect(r).toMatchObject({ evidence: 1, runs: 1 });
    expect((await db.query(`SELECT id FROM runs WHERE id = $1`, [old])).rows).toHaveLength(0);
    expect(((await db.query(`SELECT data FROM evidence WHERE result_id = $1`, [res1.id])).rows[0] as any).data).toBeNull();
    const ev = (await get('/api/access/audit?q=retention')).body.events;
    expect(ev.some((e: any) => e.action === 'retention.cleaned' && e.actor === 'system')).toBe(true);
    // Nothing else to do on a second pass.
    expect((await applyRetention(db, new Date(), tenantId))[0]).toMatchObject({ evidence: 0, runs: 0 });
  });
});
