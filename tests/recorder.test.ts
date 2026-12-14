import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDashboard, type StartRun } from '../src/api/dashboard.js';
import { AuthService } from '../src/auth/service.js';
import { MemoryMailer } from '../src/auth/mailer.js';
import { RecordingStore } from '../src/compiler/recordings.js';
import type { Db } from '../src/db/index.js';
import { LiveRecorder } from '../src/recorder/live.js';
import { basicInsights } from '../src/recorder/insights.js';
import { locatorFor, makeStep } from '../src/recorder/steps.js';
import { TenantRegistry } from '../src/registry/service.js';
import { ScenarioStore } from '../src/scenarios/store.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

const noSandbox = process.platform === 'linux' && (process.getuid?.() === 0 || !!process.env.QA_NO_SANDBOX);
const HOST = '127.0.0.1:4200';
const SECRET = 'Sup3r-Secret-99';
const OTP = '482913';

const PAGES: Record<string, string> = {
  '/login': `<!doctype html><title>Sign in</title><h1>Welcome to FinanceOS</h1>
    <form action="/dashboard" method="get" onsubmit="event.preventDefault(); location.href='/dashboard'">
      <label for="em">Email</label><input id="em" name="email" type="email">
      <label for="pw">Password</label><input id="pw" name="password" type="password">
      <label for="otp">One-time code</label><input id="otp" name="otp" type="text">
      <label for="role">Role</label><select id="role"><option>Viewer</option><option>Admin</option></select>
      <label><input type="checkbox" id="rem"> Remember me</label>
      <button type="submit">Login</button>
    </form>`,
  '/dashboard': '<!doctype html><title>Dashboard</title><h1>Dashboard</h1><p>Recent transactions</p>',
};

let server: http.Server;
let base = '';
let db: Db;
let dash: ReturnType<typeof createDashboard>;
let live: LiveRecorder;
let cookie = '';
let appId = '';
let tenantId = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const p = (req.url ?? '/').split('?')[0]!;
    res.writeHead(PAGES[p] ? 200 : 404, { 'Content-Type': 'text/html' });
    res.end(PAGES[p] ?? 'not found');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  db = await freshDb();
  const vault = testVault();
  const { a, admin } = await twoTenants(db);
  tenantId = a.tenantId;
  appId = (await new TenantRegistry(db, vault, tenantId).createApplication({ name: 'Finance OS', baseUrl: base })).id;
  const auth = new AuthService(db, new MemoryMailer(), { publicUrl: `http://${HOST}`, allowRegistration: false });
  live = new LiveRecorder({ noSandbox });
  const startRun: StartRun = () => new Promise(() => undefined);
  dash = createDashboard({ db, vault, auth, startRun, allowedHosts: [HOST], liveRecorder: live });
  const email = `rec-${Math.random().toString(36).slice(2, 8)}@a.test`;
  await admin.addUser(tenantId, email, 'owner');
  await auth.setPasswordByEmail(email, 'correct horse battery');
  const res = await request(dash).post('/auth/login').set('Host', HOST).set('X-QA-Dashboard', '1').send({ email, password: 'correct horse battery' }).expect(200);
  cookie = String(res.headers['set-cookie']![0]).split(';')[0]!;
}, 60_000);

afterAll(async () => {
  await live.shutdown();
  server.close();
  await db.close();
});

const get = (url: string) => request(dash).get(url).set('Host', HOST).set('Cookie', cookie);
const post = (url: string, body: unknown = {}) => request(dash).post(url).set('Host', HOST).set('Cookie', cookie).set('X-QA-Dashboard', '1').send(body as object);

/** Where an element is in the page, so the test clicks the preview like a person would. */
async function centre(selector: string) {
  const sess = [...(live as any).sessions.values()][0];
  const box = await sess.page.locator(selector).boundingBox();
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}
const until = async (fn: () => Promise<boolean>, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 150)); }
  throw new Error('timed out');
};

describe('step code', () => {
  it('prefers test ids, labels and roles over CSS', () => {
    const t = { role: 'textbox', name: '', label: 'Email', placeholder: 'you@x', testId: '', css: '#em', tag: 'input', type: 'email', text: '' };
    expect(locatorFor(t)).toBe('page.getByLabel("Email")');
    expect(locatorFor({ ...t, testId: 'email' })).toBe('page.getByTestId("email")');
    expect(locatorFor({ ...t, role: 'button', label: '', name: 'Login' })).toBe('page.getByRole("button", { name: "Login" })');
    expect(locatorFor({ ...t, role: 'textbox', label: '', placeholder: '' })).toBe('page.locator("#em")');
  });
  it('writes a masked value as *** and never the real one', () => {
    const t = { role: 'textbox', name: '', label: 'Password', placeholder: '', testId: '', css: '#pw', tag: 'input', type: 'password', text: '' };
    const s = makeStep('fill', { target: t, value: SECRET, masked: true });
    expect(s.code).toBe('await page.getByLabel("Password").fill("***");');
    expect(JSON.stringify(s)).not.toContain(SECRET);
  });
  it('guesses a test case without the AI', () => {
    const steps = [{ ...makeStep('goto', { url: base + '/login', origin: base }), id: 1, t: 0 }, { ...makeStep('click', { target: { role: 'button', name: 'Login', label: '', placeholder: '', testId: '', css: 'button', tag: 'button', type: 'submit', text: '' } }), id: 2, t: 5 }, { ...makeStep('wait', { url: base + '/dashboard' }), id: 3, t: 9 }];
    const i = basicInsights(steps, 'Finance OS');
    expect(i.testCase.module).toBe('Dashboard');
    expect(i.assertions).toEqual([{ by: 'url', value: '/dashboard' }]);
    expect(i.interactions).toBe(1);
  });
});

describe('live recorder', () => {
  it('records a flow driven from the preview, masks secrets and saves a draft case', async () => {
    const info = await get('/api/recorder').expect(200);
    expect(info.body.available).toBe(true);
    expect(info.body.browsers).toContain('chrome');

    await post('/api/recorder/start', { appId, url: 'https://evil.example.com/' }).expect(409);
    const st = await post('/api/recorder/start', { appId, url: '/login', mode: 'web' }).expect(201);
    expect(['starting', 'recording']).toContain(st.body.session.state);
    await until(async () => (await get('/api/recorder/state')).body.session.state === 'recording');

    // The preview gets pictures of the page.
    await until(async () => (await get('/api/recorder/frame?after=-1')).status === 200);
    const f = await get('/api/recorder/frame?after=-1').expect(200);
    expect(f.headers['content-type']).toContain('image/jpeg');
    await get('/api/recorder/frame?after=' + f.headers['x-frame-seq']).expect((r) => expect([200, 204]).toContain(r.status));

    const click = async (sel: string) => post('/api/recorder/input', { t: 'click', ...(await centre(sel)) }).expect(200);
    await click('#em'); await post('/api/recorder/input', { t: 'type', text: 'abhishek@deemona.com' }).expect(200);
    await click('#pw'); await post('/api/recorder/input', { t: 'type', text: SECRET }).expect(200);
    await click('#otp'); await post('/api/recorder/input', { t: 'type', text: OTP }).expect(200);
    await click('#rem');
    await until(async () => (await get('/api/recorder/state')).body.session.steps.some((x: any) => x.kind === 'check'));
    // A pause stops input and recording.
    await post('/api/recorder/pause').expect(200);
    await post('/api/recorder/input', { t: 'type', text: 'x' }).expect(409);
    await post('/api/recorder/resume').expect(200);
    await post('/api/recorder/screenshot').expect(200);
    await click('button[type=submit]');
    await until(async () => (await get('/api/recorder/state')).body.session.steps.some((s: any) => s.kind === 'wait'));

    const s = (await get('/api/recorder/state')).body.session;
    const labels = s.steps.map((x: any) => x.label);
    expect(labels[0]).toBe('Navigate to URL');
    expect(labels).toContain('Click "Email" field');
    expect(labels).toContain('Type "abhishek@deemona.com"');
    expect(labels).toContain('Check "Remember me" checkbox');
    expect(labels).toContain('Click "Login" button');
    expect(labels).toContain('Wait for page to load');
    // Typing one field is one step, and secrets are masked everywhere the recorder keeps them.
    expect(s.steps.filter((x: any) => x.kind === 'fill')).toHaveLength(3);
    expect(s.steps.filter((x: any) => x.masked)).toHaveLength(2);
    const all = JSON.stringify(s);
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(OTP);
    expect(s.code).toContain('page.getByLabel("Password").fill("***")');
    expect(s.code).toContain('page.getByLabel("One-time code").fill("***")');
    expect(s.code).toContain('page.getByRole("button", { name: "Login" }).click()');
    expect(s.shots.length).toBeGreaterThanOrEqual(1);

    // Only pages of the application can be opened from the address bar.
    await post('/api/recorder/input', { t: 'goto', url: 'https://evil.example.com/x' }).expect(409);

    // Editing: add a check, remove a step, reorder.
    await post('/api/recorder/steps', { op: 'assert', by: 'text', value: 'Dashboard' }).expect(200);
    const clickEmail = s.steps.find((x: any) => x.label === 'Click "Email" field');
    await post('/api/recorder/steps', { op: 'delete', id: clickEmail.id }).expect(200);
    await post('/api/recorder/steps', { op: 'value', id: s.steps.find((x: any) => x.masked).id, value: 'reveal' }).expect(409);

    await post('/api/recorder/stop').expect(200);
    const ins = await post('/api/recorder/insights').expect(200);
    expect(ins.body.session.insights.testCase.title).toBeTruthy();
    expect(ins.body.session.state).toBe('stopped');

    const saved = await post('/api/recorder/save', { title: 'Verify user can sign in', module: 'Authentication', testType: 'functional', priority: 'high', expected: 'The dashboard is displayed.' }).expect(200);
    expect(saved.body.caseId).toBe('FIN-AUTH-001');
    const c = (await new ScenarioStore(db, tenantId).list(appId)).find((x) => x.id === 'FIN-AUTH-001')!;
    expect(c.origin).toBe('recorder');
    expect(c.tags).toContain('recorded');
    expect(JSON.stringify(c)).not.toContain(SECRET);
    expect(JSON.stringify(c.stepRows)).toContain('(masked)');
    const rec = (await new RecordingStore(db, tenantId).all(appId)).get('FIN-AUTH-001')!;
    expect(rec.steps).toContain('toBeVisible');
    expect(rec.steps).not.toContain(SECRET);
    const att = await db.query(`SELECT name FROM case_attachments WHERE application_id = $1 AND external_id = 'FIN-AUTH-001'`, [appId]);
    expect(att.rows.length).toBeGreaterThanOrEqual(1);
    // A second save of the same recording gets the next number.
    expect((await post('/api/recorder/save', { title: 'Again', module: 'Authentication', expected: 'Fine.' }).expect(200)).body.caseId).toBe('FIN-AUTH-002');

    await post('/api/recorder/discard').expect(200);
    await get('/api/recorder/state').expect(404);
  }, 90_000);

  it('hides sensitive fields on screen', async () => {
    await post('/api/recorder/start', { appId, url: '/login' }).expect(201);
    await until(async () => (await get('/api/recorder/state')).body.session.state === 'recording');
    const sess = [...(live as any).sessions.values()][0];
    await until(async () => (await sess.page.locator('#otp').getAttribute('data-qa-mask')) !== null);
    expect(await sess.page.locator('#em').getAttribute('data-qa-mask')).toBeNull();
    await post('/api/recorder/discard').expect(200);
  }, 60_000);
});
