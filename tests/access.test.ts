import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDashboard, type StartRun } from '../src/api/dashboard.js';
import { AuthService } from '../src/auth/service.js';
import { MemoryMailer } from '../src/auth/mailer.js';
import type { Db } from '../src/db/index.js';
import { RunStore } from '../src/orchestrator/runStore.js';
import { TenantRegistry, type Role } from '../src/registry/service.js';
import { ScenarioStore } from '../src/scenarios/store.js';
import { loadPolicy } from '../src/access/policy.js';
import { base32Decode, base32Encode, totpAt, verifyTotp } from '../src/auth/totp.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

const HOST = '127.0.0.1:4200';
const PW = 'correct horse battery';
let db: Db;
let dash: ReturnType<typeof createDashboard>;
let auth: AuthService;
let tenantId = '';
let otherTenant = '';
let appA = '';
let appB = '';
let prodApp = '';
const users: Record<string, { id: string; email: string; cookie: string }> = {};
let otherOwner = '';
const n = Math.random().toString(36).slice(2, 8);

const login = (email: string, password = PW) => request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email, password });
const cookieOf = (res: request.Response) => String(res.headers['set-cookie']![0]).split(';')[0]!;
const get = (url: string, as: string) => request(dash).get(url).set('Host', HOST).set('Cookie', as);
const send = (method: 'post' | 'put' | 'patch' | 'delete', url: string, body: unknown, as: string) =>
  request(dash)[method](url).set('Host', HOST).set('Cookie', as).set('X-QA-Dashboard', '1').send(body as object);
const post = (url: string, body: unknown, as: string) => send('post', url, body, as);
const putPolicy = (patch: Record<string, unknown>, as?: string) => ({
  expect: async (code: number) => {
    const asOwner = as === otherOwner ? otherOwner : users.owner!.cookie;
    const cur = (await get('/api/access/policy', asOwner).expect(200)).body.policy;
    return send('put', '/api/access/policy', { ...cur, ...patch }, as ?? users.owner!.cookie).expect(code);
  },
});

beforeAll(async () => {
  db = await freshDb();
  const vault = testVault();
  const { a, b, admin } = await twoTenants(db);
  tenantId = a.tenantId;
  otherTenant = b.tenantId;
  const reg = new TenantRegistry(db, vault, tenantId);
  appA = (await reg.createApplication({ name: 'Finance OS', baseUrl: 'https://finance.example.com', environment: 'staging' })).id;
  appB = (await reg.createApplication({ name: 'Nexus', baseUrl: 'https://nexus.example.com', environment: 'uat' })).id;
  prodApp = (await reg.createApplication({ name: 'Finance Live', baseUrl: 'https://live.example.com', environment: 'production' })).id;
  const store = new ScenarioStore(db, tenantId);
  for (const id of [appA, appB, prodApp]) await store.create(id, 'TC-001', { title: 'Sign in', section: 'Auth', steps: 'Do it', expected: 'Works' }, 'seed');
  const startRun: StartRun = async (req) => {
    const rs = new RunStore(db, req.tenantId);
    const runId = await rs.createRun(req.applicationId, req.trigger ?? 'dashboard', req.meta);
    await rs.markStarted(runId);
    await rs.markFinished(runId, 'completed');
    return { runId, summary: { counts: {} } as any, seedLog: [], ignoredDependencies: [], parallel: { workers: 1, alone: [] } };
  };
  auth = new AuthService(db, new MemoryMailer(), {
    publicUrl: `http://${HOST}`, allowRegistration: false, vault,
    rules: async (t) => { const p = await loadPolicy(db, t); return { sessionDays: p.sessionDays, idleMinutes: p.idleMinutes }; },
  });
  dash = createDashboard({ db, vault, auth, startRun, allowedHosts: [HOST], rateLimitScale: 50 });
  for (const role of ['owner', 'admin', 'qa_manager', 'qa_lead', 'qa_engineer', 'tester', 'viewer'] as Role[]) {
    const email = `acc-${role}-${n}@a.test`;
    const { userId } = await admin.addUser(tenantId, email, role);
    await auth.setPasswordByEmail(email, PW);
    users[role] = { id: userId, email, cookie: cookieOf(await login(email).expect(200)) };
  }
  const oe = `acc-owner-${n}@b.test`;
  await admin.addUser(otherTenant, oe, 'owner');
  await auth.setPasswordByEmail(oe, PW);
  otherOwner = cookieOf(await login(oe).expect(200));
  // A run on each application, for the scoping checks.
  for (const id of [appA, appB]) {
    const rs = new RunStore(db, tenantId);
    const r = await rs.createRun(id, 'dashboard', {});
    await rs.markFinished(r, 'completed');
  }
});
afterAll(async () => { await db.close(); });

describe('roles', () => {
  it('lets each role do only its own work', async () => {
    const c = { title: 'New case', section: 'Auth', steps: 'Open the page', expected: 'Done' };
    // QA engineers write cases but cannot approve them; testers and viewers cannot write.
    await post(`/api/apps/${appA}/cases`, { ...c, id: 'TC-901' }, users.qa_engineer!.cookie).expect(201);
    await post(`/api/apps/${appA}/cases/status`, { ids: ['TC-901'], status: 'approved' }, users.qa_engineer!.cookie).expect(403);
    await post(`/api/apps/${appA}/cases`, { ...c, id: 'TC-902' }, users.tester!.cookie).expect(403);
    await post(`/api/apps/${appA}/cases`, { ...c, id: 'TC-903' }, users.viewer!.cookie).expect(403);
    // QA managers approve.
    await post(`/api/apps/${appA}/cases/status`, { ids: ['TC-901'], status: 'approved' }, users.qa_manager!.cookie).expect(200);
    // Everyone can look.
    for (const r of Object.values(users)) await get('/api/access', r.cookie).expect(200);
    const me = (await get('/auth/me', users.qa_engineer!.cookie)).body.user;
    expect(me).toMatchObject({ role: 'qa_engineer', canAuthor: true, canApprove: false, canRun: true, canManage: false });
  });

  it('shows the roles and permission matrix, and hides policies from non-admins', async () => {
    const o = (await get('/api/access', users.owner!.cookie)).body;
    expect(o.roles.map((r: any) => r.label)).toEqual(['Owner', 'Admin', 'QA Manager', 'Test Lead', 'QA Engineer', 'Tester', 'Viewer']);
    expect(o.kpi.users).toBeGreaterThanOrEqual(7);
    expect(o.policy.envRun.production).toContain('qa_lead');
    expect(o.sso.configured).toBe(false);
    const v = (await get('/api/access', users.viewer!.cookie)).body;
    expect(v.policy.envRun).toBeUndefined();
    expect(v.applications).toEqual([]);
    expect(v.activity).toEqual([]);
    await get('/api/access/audit', users.qa_manager!.cookie).expect(403);
    await get('/api/access/policy', users.viewer!.cookie).expect(403);
  });
});

describe('people', () => {
  it('invites with the new roles, and only owners make admins', async () => {
    await post('/api/access/invite', { email: `inv-eng-${n}@a.test`, role: 'qa_engineer', fullName: 'Ravi Kumar' }, users.admin!.cookie).expect(200);
    await post('/api/access/invite', { email: `inv-adm-${n}@a.test`, role: 'admin' }, users.admin!.cookie).expect(403);
    await post('/api/access/invite', { email: `inv-adm-${n}@a.test`, role: 'admin' }, users.owner!.cookie).expect(200);
    await post('/api/access/invite', { email: `inv-x-${n}@a.test`, role: 'owner' }, users.owner!.cookie).expect(400);
    await post('/api/access/invite', { email: `inv-x-${n}@a.test`, role: 'tester' }, users.qa_manager!.cookie).expect(403);
    const list = (await get('/api/access', users.owner!.cookie)).body.users;
    expect(list.find((u: any) => u.email === `inv-eng-${n}@a.test`)).toMatchObject({ status: 'invited', role: 'qa_engineer', fullName: 'Ravi Kumar' });
  });

  it('changes roles within limits and protects the last owner', async () => {
    const t = users.tester!;
    await send('patch', `/api/access/users/${t.id}`, { role: 'qa_engineer' }, users.admin!.cookie).expect(200);
    // The old sign-in ends, so the new rights apply from the next one.
    await get('/api/access', t.cookie).expect(401);
    t.cookie = cookieOf(await login(t.email).expect(200));
    expect((await get('/auth/me', t.cookie)).body.user.role).toBe('qa_engineer');
    await send('patch', `/api/access/users/${t.id}`, { role: 'tester' }, users.admin!.cookie).expect(200);
    t.cookie = cookieOf(await login(t.email).expect(200));
    // Admins cannot touch owners or other admins, or promote to admin.
    await send('patch', `/api/access/users/${users.owner!.id}`, { role: 'viewer' }, users.admin!.cookie).expect(403);
    await send('patch', `/api/access/users/${t.id}`, { role: 'admin' }, users.admin!.cookie).expect(403);
    // Nobody changes their own role, and the only owner stays an owner.
    await send('patch', `/api/access/users/${users.owner!.id}`, { role: 'admin' }, users.owner!.cookie).expect(409);
    // Non-managers cannot change roles at all.
    await send('patch', `/api/access/users/${t.id}`, { role: 'viewer' }, users.qa_manager!.cookie).expect(403);
  });

  it('deactivates (ending sign-ins) and reactivates', async () => {
    const v = users.viewer!;
    await post(`/api/access/users/${v.id}/deactivate`, {}, users.admin!.cookie).expect(200);
    await get('/api/access', v.cookie).expect(401);
    await login(v.email).expect(401);
    await post(`/api/access/users/${v.id}/reactivate`, {}, users.admin!.cookie).expect(200);
    v.cookie = cookieOf(await login(v.email).expect(200));
    await post(`/api/access/users/${users.admin!.id}/deactivate`, {}, users.admin!.cookie).expect(409);
    const last = (await get(`/api/access/users/${v.id}/activity`, users.owner!.cookie).expect(200)).body;
    expect(last.events.map((e: any) => e.action)).toEqual(expect.arrayContaining(['user.deactivated', 'user.reactivated', 'auth.login']));
  });

  it('records last sign-in, and failed sign-ins in the audit log', async () => {
    await login(users.viewer!.email, 'wrong password 1').expect(401);
    const u = (await get('/api/access', users.owner!.cookie)).body.users.find((x: any) => x.id === users.viewer!.id);
    expect(u.lastLoginAt).toBeTruthy();
    const a = (await get('/api/access/audit?group=signin', users.owner!.cookie)).body.events;
    expect(a.some((e: any) => e.action === 'auth.login_failed' && e.target === users.viewer!.email)).toBe(true);
  });
});

describe('teams', () => {
  let teamId = '';
  it('creates, edits and deletes teams; only admins grant applications to a team', async () => {
    const r = await post('/api/access/teams', { name: 'Functional QA', description: 'Manual testing', leadId: users.qa_lead!.id, memberIds: [users.tester!.id] }, users.qa_manager!.cookie).expect(200);
    teamId = r.body.id;
    await post('/api/access/teams', { name: 'Functional QA' }, users.qa_manager!.cookie).expect(409);
    await send('put', `/api/access/teams/${teamId}`, { name: 'Functional QA', memberIds: [users.tester!.id], appIds: [appA] }, users.qa_manager!.cookie).expect(403);
    await send('put', `/api/access/teams/${teamId}`, { name: 'Functional QA', leadId: users.qa_lead!.id, memberIds: [users.tester!.id], appIds: [appA] }, users.admin!.cookie).expect(200);
    await post('/api/access/teams', { name: 'API Testing' }, users.tester!.cookie).expect(403);
    const t = (await get('/api/access', users.owner!.cookie)).body.teams.find((x: any) => x.id === teamId);
    expect(t.members.sort()).toEqual([users.qa_lead!.id, users.tester!.id].sort());
    expect(t.apps).toEqual([appA]);
    // Other workspaces' people cannot be added.
    await post('/api/access/teams', { name: 'Bad', memberIds: [users.tester!.id] }, otherOwner).expect(404);
  });

  it('scopes applications when application-level access is on', async () => {
    await putPolicy({ appScoped: true }).expect(200);
    const tester = users.tester!.cookie; // in Functional QA, which has Finance OS
    const apps = (await get('/api/apps', tester).expect(200)).body.apps ?? (await get('/api/apps', tester)).body;
    const names = (Array.isArray(apps) ? apps : apps.apps).map((a: any) => a.name);
    expect(names).toEqual(['Finance OS']);
    await get(`/api/apps/${appB}/suites`, tester).expect(404);
    await get(`/api/apps/${appB}/cases`, tester).expect(404);
    await get(`/api/apps/${appA}/cases`, tester).expect(200);
    const runs = (await get('/api/test-runs?days=30', tester).expect(200)).body.rows;
    expect(runs.every((r: any) => r.appId === appA)).toBe(true);
    const otherRun = (await db.query(`SELECT id FROM runs WHERE application_id = $1 LIMIT 1`, [appB])).rows[0]!.id;
    await get(`/api/test-runs/${otherRun}/detail`, tester).expect(404);
    await get(`/report/${otherRun}`, tester).expect(404);
    expect((await get('/api/runs', tester)).body.runs.every((r: any) => r.applicationId === appA)).toBe(true);
    expect((await get('/api/reports?days=30', tester).expect(200)).body.report.kpi.runs).toBe(1);
    // A personal grant adds an application; owners and admins always see everything.
    await send('put', `/api/access/users/${users.tester!.id}/apps`, { appIds: [appB] }, users.admin!.cookie).expect(200);
    await get(`/api/apps/${appB}/suites`, tester).expect(200);
    expect((await get('/api/test-runs?days=30', users.admin!.cookie)).body.rows.length).toBeGreaterThanOrEqual(2);
    // Someone with no grants sees nothing.
    expect(((await get('/api/apps', users.viewer!.cookie)).body.apps ?? []).length).toBe(0);
    await putPolicy({ appScoped: false }).expect(200);
    await get(`/api/apps/${prodApp}/suites`, tester).expect(200);
  });
});

describe('environment access', () => {
  it('follows the policy for each environment', async () => {
    // Defaults: testers may not run in production.
    await post(`/api/apps/${prodApp}/runs`, { suite: 'all', confirmProduction: 'Finance Live' }, users.tester!.cookie).expect(403);
    await putPolicy({ envRun: { production: ['owner', 'admin'], uat: ['owner', 'admin', 'qa_lead'], staging: ['owner', 'admin', 'qa_manager', 'qa_lead', 'qa_engineer', 'tester'], development: ['owner'], other: ['owner'] } }).expect(200);
    await post(`/api/apps/${appB}/runs`, { suite: 'all' }, users.tester!.cookie).expect(403); // uat
    await post(`/api/apps/${prodApp}/runs`, { suite: 'all', confirmProduction: 'Finance Live' }, users.qa_lead!.cookie).expect(403);
    const p = (await post(`/api/apps/${appB}/runs/preview`, {}, users.tester!.cookie).expect(200)).body;
    expect(p.canRunHere).toBe(false);
    // Owners can always run, even if a saved policy leaves them out.
    const saved = (await get('/api/access/policy', users.owner!.cookie)).body.policy;
    expect(saved.envRun.development).toEqual(['owner']);
    await putPolicy({ envRun: { ...saved.envRun, uat: ['admin'] } }).expect(200);
    expect((await get('/api/access/policy', users.owner!.cookie)).body.policy.envRun.uat).toEqual(['owner', 'admin']);
    await putPolicy({ envRun: { production: ['owner', 'admin', 'qa_manager', 'qa_lead'], uat: ['owner', 'admin', 'qa_manager', 'qa_lead', 'qa_engineer', 'tester'], staging: ['owner', 'admin', 'qa_manager', 'qa_lead', 'qa_engineer', 'tester'], development: ['owner', 'admin', 'qa_manager', 'qa_lead', 'qa_engineer', 'tester'], other: ['owner', 'admin', 'qa_manager', 'qa_lead', 'qa_engineer', 'tester'] } }).expect(200);
  });

  it('only owners and admins change policies, and changes are audited', async () => {
    await putPolicy({ sessionDays: 7 }, users.qa_manager!.cookie).expect(403);
    await putPolicy({ sessionDays: 7 }).expect(200);
    const ev = (await get('/api/access/audit?group=access', users.owner!.cookie)).body.events;
    const ch = ev.find((e: any) => e.action === 'policy.changed');
    expect(ch.detail.after.sessionDays).toBe(7);
    // Nothing can be written that is not in the policy shape.
    await send('put', '/api/access/policy', { appScoped: true, superUser: true }, users.owner!.cookie).expect(400);
  });
});

describe('approval for critical actions', () => {
  it('needs two owners or admins, then sends critical changes for a second person', async () => {
    await putPolicy({ criticalApproval: true }, users.admin!.cookie).expect(200); // owner + admin are active: allowed
    const v = users.viewer!;
    const r = await send('patch', `/api/access/users/${v.id}`, { role: 'tester' }, users.admin!.cookie).expect(202);
    expect(r.body.pending).toBe(true);
    expect((await get('/auth/me', v.cookie)).body.user.role).toBe('viewer'); // nothing changed yet
    await post(`/api/access/users/${v.id}/deactivate`, {}, users.admin!.cookie).expect(202);
    // The same change twice is refused.
    await send('patch', `/api/access/users/${v.id}`, { role: 'tester' }, users.admin!.cookie).expect(409);
    const list = (await get('/api/access/approvals', users.owner!.cookie)).body.approvals;
    expect(list).toHaveLength(2);
    const roleReq = list.find((a: any) => a.action === 'user.role');
    const deReq = list.find((a: any) => a.action === 'user.deactivate');
    // The requester cannot approve their own; a QA manager cannot approve at all.
    await post(`/api/access/approvals/${roleReq.id}/approve`, {}, users.admin!.cookie).expect(403);
    await post(`/api/access/approvals/${roleReq.id}/approve`, {}, users.qa_manager!.cookie).expect(403);
    await post(`/api/access/approvals/${roleReq.id}/approve`, { note: 'ok' }, users.owner!.cookie).expect(200);
    await post(`/api/access/approvals/${roleReq.id}/approve`, {}, users.owner!.cookie).expect(409);
    v.cookie = cookieOf(await login(v.email).expect(200));
    expect((await get('/auth/me', v.cookie)).body.user.role).toBe('tester');
    await post(`/api/access/approvals/${deReq.id}/reject`, { note: 'no' }, users.owner!.cookie).expect(200);
    await get('/api/access', v.cookie).expect(200);
    // Policy changes now need approval too, and the requester can cancel.
    const pc = await putPolicy({ criticalApproval: false }).expect(202);
    await post(`/api/access/approvals/${pc.body.approvalId}/cancel`, {}, users.admin!.cookie).expect(403);
    await post(`/api/access/approvals/${pc.body.approvalId}/cancel`, {}, users.owner!.cookie).expect(200);
    const pc2 = await putPolicy({ criticalApproval: false }).expect(202);
    await post(`/api/access/approvals/${pc2.body.approvalId}/approve`, {}, users.admin!.cookie).expect(200);
    expect((await get('/api/access/policy', users.owner!.cookie)).body.policy.criticalApproval).toBe(false);
    const ev = (await get('/api/access/audit?group=approvals', users.owner!.cookie)).body.events.map((e: any) => e.action);
    expect(ev).toEqual(expect.arrayContaining(['approval.requested', 'approval.approved', 'approval.rejected', 'approval.cancelled']));
  });

  it('refuses approval-required mode with a single admin', async () => {
    await putPolicy({ criticalApproval: true }, otherOwner).expect(409);
  });
});

describe('two-step sign-in', () => {
  it('computes RFC 6238 codes', () => {
    // RFC 6238 test vector (SHA-1, secret "12345678901234567890", T = 59s → 94287082, last 6 digits).
    const secret = base32Encode(Buffer.from('12345678901234567890'));
    expect(base32Decode(secret).toString()).toBe('12345678901234567890');
    expect(totpAt(secret, 1)).toBe('287082');
    expect(verifyTotp(secret, '287082', 0, 59_000)).toBe(1);
    expect(verifyTotp(secret, '287082', 1, 59_000)).toBeNull(); // the same code twice
    expect(verifyTotp(secret, '000000', 0, 59_000)).toBeNull();
  });

  it('sets up, signs in with a code or a recovery code, and is required by policy', async () => {
    const q = users.qa_lead!;
    const s = (await post('/api/me/mfa/setup', {}, q.cookie).expect(200)).body;
    expect(s.uri).toMatch(/^otpauth:\/\/totp\/Deemona%20QA:/);
    await post('/api/me/mfa/enable', { code: '000000' }, q.cookie).expect(400);
    const step = Math.floor(Date.now() / 30_000);
    const codes = (await post('/api/me/mfa/enable', { code: totpAt(s.secret, step) }, q.cookie).expect(200)).body.recoveryCodes;
    expect(codes).toHaveLength(10);
    // The secret is not stored in plain text.
    const row = (await db.query(`SELECT mfa_secret FROM users WHERE id = $1`, [q.id])).rows[0]!;
    expect(row.mfa_secret).not.toContain(s.secret);
    // Password alone is not enough now.
    const first = (await login(q.email).expect(200)).body;
    expect(first.mfaRequired).toBe(true);
    expect(first.user).toBeUndefined();
    const ticketFail = await request(dash).post('/auth/login/mfa').set('Host', HOST).set('X-QA-Dashboard', '1').send({ ticket: first.ticket, code: '123456' });
    expect(ticketFail.status).toBe(401);
    const ok = await request(dash).post('/auth/login/mfa').set('Host', HOST).set('X-QA-Dashboard', '1').send({ ticket: first.ticket, code: totpAt(s.secret, step + 1) }).expect(200);
    q.cookie = cookieOf(ok);
    // A ticket works once.
    await request(dash).post('/auth/login/mfa').set('Host', HOST).set('X-QA-Dashboard', '1').send({ ticket: first.ticket, code: codes[0] }).expect(401);
    // Recovery codes work once each.
    const t2 = (await login(q.email).expect(200)).body.ticket;
    const rec = await request(dash).post('/auth/login/mfa').set('Host', HOST).set('X-QA-Dashboard', '1').send({ ticket: t2, code: codes[0] }).expect(200);
    expect(rec.body.usedRecovery).toBe(true);
    const t3 = (await login(q.email).expect(200)).body.ticket;
    await request(dash).post('/auth/login/mfa').set('Host', HOST).set('X-QA-Dashboard', '1').send({ ticket: t3, code: codes[0] }).expect(401);

    // Requiring it for everyone: the owner must have it first.
    await putPolicy({ mfaRequired: 'all' }).expect(409);
    const os = (await post('/api/me/mfa/setup', {}, users.owner!.cookie).expect(200)).body;
    await post('/api/me/mfa/enable', { code: totpAt(os.secret, Math.floor(Date.now() / 30_000)) }, users.owner!.cookie).expect(200);
    await putPolicy({ mfaRequired: 'all' }).expect(200);
    // Others can only reach the setup until they finish it.
    const blocked = await get('/api/apps', users.viewer!.cookie).expect(403);
    expect(blocked.body.mfaSetupRequired).toBe(true);
    await get('/api/me/security', users.viewer!.cookie).expect(200);
    expect((await get('/auth/me', users.viewer!.cookie)).body.user.mfaSetupRequired).toBe(true);
    await get('/api/apps', q.cookie).expect(200);
    // It cannot be turned off while required. An admin resets a lost phone.
    await post('/api/me/mfa/disable', { password: PW, code: '000000' }, q.cookie).expect(409);
    await putPolicy({ mfaRequired: 'off' }).expect(200);
    await post(`/api/access/users/${q.id}/reset-mfa`, {}, users.admin!.cookie).expect(200);
    await get('/api/access', q.cookie).expect(401); // sign-ins ended
    const again = (await login(q.email).expect(200)).body;
    expect(again.mfaRequired).toBeUndefined();
    q.cookie = cookieOf(await login(q.email));
  });
});

describe('sessions', () => {
  it('lists, ends one or all others, and enforces the idle limit', async () => {
    const e = users.qa_engineer!;
    const second = cookieOf(await login(e.email).expect(200));
    const s = (await get('/api/me/security', e.cookie).expect(200)).body.sessions;
    expect(s.length).toBeGreaterThanOrEqual(2);
    expect(s.filter((x: any) => x.current)).toHaveLength(1);
    const other = s.find((x: any) => !x.current);
    await send('delete', `/api/me/sessions/${other.id}`, {}, e.cookie).expect(200);
    const third = cookieOf(await login(e.email).expect(200));
    await post('/api/me/sessions/revoke-others', {}, e.cookie).expect(200);
    await get('/api/access', third).expect(401);
    await get('/api/access', second).expect(401);
    await get('/api/access', e.cookie).expect(200);
    // Idle sign-ins end.
    await putPolicy({ idleMinutes: 5 }).expect(200);
    await db.query(`UPDATE sessions SET last_seen_at = now() - interval '10 minutes' WHERE user_id = $1`, [e.id]);
    await get('/api/access', e.cookie).expect(401);
    await putPolicy({ idleMinutes: 0 }).expect(200);
    e.cookie = cookieOf(await login(e.email).expect(200));
    // Admins can end someone's sign-ins.
    await post(`/api/access/users/${e.id}/signout`, {}, users.admin!.cookie).expect(200);
    await get('/api/access', e.cookie).expect(401);
    e.cookie = cookieOf(await login(e.email).expect(200));
  });
});

describe('audit log and isolation', () => {
  it('filters, exports CSV safely, and never shows another workspace', async () => {
    const all = (await get('/api/access/audit?size=200', users.owner!.cookie).expect(200)).body;
    expect(all.total).toBeGreaterThan(10);
    const q = (await get(`/api/access/audit?q=${encodeURIComponent(users.viewer!.email)}`, users.owner!.cookie)).body.events;
    expect(q.every((e: any) => e.actor === users.viewer!.email || e.target === users.viewer!.email || e.target.includes(users.viewer!.email))).toBe(true);
    const csv = await get('/api/access/audit.csv', users.owner!.cookie).expect(200);
    expect(csv.headers['content-disposition']).toMatch(/attachment/);
    expect(csv.text.split('\r\n')[0]).toBe('When,Who,Action,Target,Details,Address');
    const other = (await get('/api/access', otherOwner)).body;
    expect(other.users.some((u: any) => u.email.endsWith('@a.test'))).toBe(false);
    expect((await get('/api/access/audit', otherOwner)).body.events.some((e: any) => String(e.actor).endsWith('@a.test'))).toBe(false);
    await send('patch', `/api/access/users/${users.viewer!.id}`, { role: 'admin' }, otherOwner).expect(404);
    await post(`/api/access/users/${users.viewer!.id}/deactivate`, {}, otherOwner).expect(404);
    await send('put', `/api/access/users/${users.viewer!.id}/apps`, { appIds: [] }, otherOwner).expect(404);
  });
});
