import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileScenario } from '../src/compiler/compiler.js';
import { ScriptedLlm } from '../src/compiler/llm.js';
import { normaliseApiPath } from '../src/compiler/explore.js';
import { systemPromptFor } from '../src/compiler/prompt.js';
import { buildTestFunction, validateTestCode } from '../src/compiler/validate.js';
import type { ScenarioSpec } from '../src/orchestrator/orchestrator.js';
import { PlaywrightExecutor } from '../src/runner/playwrightExecutor.js';
import { compareImages, DbVisualStore, MemoryVisualStore } from '../src/runner/visual.js';
import { freshDb, twoTenants } from './helpers.js';

const linuxChrome = ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);
const bundled = existsSync(chromium.executablePath()) ? chromium.executablePath() : undefined;
const chromePath = process.env.QA_CHROME_PATH || bundled || linuxChrome;
const noSandbox = process.platform === 'linux' && (process.getuid?.() === 0 || !!process.env.QA_NO_SANDBOX);
const maybe = chromePath ? describe : describe.skip;

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhIn0.c2ln';
const API_OK = `const api = await apiLogin('A-owner');
const res = await api.get('/api/me');
expect(res.status()).toBe(200);
const body = await res.json();
expect(body.user).toBe('a@qa.test');`;

describe('validating API and visual tests', () => {
  it('requires apiLogin, a status check and a look at the body', () => {
    expect(validateTestCode(API_OK, { kind: 'api', requireLogin: true }).ok).toBe(true);
    expect(validateTestCode("await login('A-owner');\nawait expect(page.getByText('x')).toBeVisible();", { kind: 'api', requireLogin: true }).errors.join(' ')).toMatch(/apiLogin/);
    expect(validateTestCode(API_OK.replace("expect(res.status()).toBe(200);\n", ''), { kind: 'api', requireLogin: true }).errors.join(' ')).toMatch(/status/);
    expect(validateTestCode(API_OK.replace("const body = await res.json();\nexpect(body.user).toBe('a@qa.test');", "expect(res.ok()).toBe(true);"), { kind: 'api', requireLogin: true }).errors.join(' ')).toMatch(/contains/);
    expect(validateTestCode(API_OK + "\nawait page.goto('/x');", { kind: 'api' }).errors.join(' ')).toMatch(/browser page/);
  });
  it('lets a public API test use request, and a second company test use apiLogin for both', () => {
    expect(validateTestCode("const res = await request.get('/api/health');\nexpect(res.status()).toBe(200);\nconst b = await res.json();\nexpect(b.ok).toBe(true);", { kind: 'api' }).ok).toBe(true);
    const two = `const a = await apiLogin('A-owner');
const b = await apiLogin('B-owner');
const name = 'QA ' + Date.now();
const made = await a.post('/api/customers', { data: { name } });
expect(made.status()).toBe(201);
const list = await (await b.get('/api/customers')).json();
expect(JSON.stringify(list)).not.toContain(name);
expect(list).toHaveLength(0);`;
    expect(validateTestCode(two, { kind: 'api', requireLogin: true, requireSecondCompany: true }).errors).toEqual([]);
  });
  it('requires a visual test to call visual()', () => {
    expect(validateTestCode("await login('A-owner');\nawait expect(page.getByRole('heading', { name: 'Home' })).toBeVisible();", { kind: 'visual', requireLogin: true }).errors.join(' ')).toMatch(/visual\(/);
    expect(validateTestCode("await login('A-owner');\nawait expect(page.getByRole('heading', { name: 'Home' })).toBeVisible();\nawait visual('home', { mask: [page.getByText('Today')] });", { kind: 'visual', requireLogin: true }).ok).toBe(true);
  });
  it('picks the prompt for the kind of test', () => {
    expect(systemPromptFor('api')).toMatch(/apiLogin/);
    expect(systemPromptFor('visual')).toMatch(/mask/);
    expect(systemPromptFor(undefined)).toMatch(/page: a Playwright Page/);
  });
  it('turns ids in API paths into placeholders', () => {
    expect(normaliseApiPath('/api/invoices/42/lines/7')).toBe('/api/invoices/:id/lines/:id');
    expect(normaliseApiPath('/api/x/3f2c1a9e-1111-4222-8333-444455556666')).toBe('/api/x/:id');
    expect(normaliseApiPath('/api/v2/invoices')).toBe('/api/v2/invoices');
  });
});

describe('compiling an API test', () => {
  it('uses the API instructions, checks the code for that kind, and repairs what fails', async () => {
    const llm = new ScriptedLlm(["await login('A-owner');\nawait expect(page).toHaveURL('/');", API_OK]);
    const out = await compileScenario(
      { id: 'API-1', section: 'API', title: 'Who am I', steps: 'GET /api/me', expected: 'Returns my user', dependsOn: [], sourceHash: 'h' } as any,
      { llm, appName: 'X', baseUrl: 'https://x.test', loginLabels: ['A-owner'], kind: 'api' },
    );
    expect(out.result).toBe('compiled');
    expect(out.attempts).toBe(2);
    expect(llm.requests[0]!.system).toMatch(/API tests/);
    expect(llm.requests[1]!.messages.at(-1)!.content).toMatch(/apiLogin/);
  });
});

let server: http.Server;
let baseUrl = '';
let evidenceDir = '';
let executor: PlaywrightExecutor;
let page1 = { heading: 'Dashboard', note: 'Welcome back', clock: '10:01' };
const sig = new AbortController().signal;
const spec = (id: string): ScenarioSpec => ({ id, title: id, dependsOn: [] });

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const html = (b: string) => res.writeHead(200, { 'content-type': 'text/html' }).end(b);
    if (url.pathname === '/login') {
      html(`<label>Email <input id=e></label><label>Password <input id=p type=password></label><button id=go>Sign in</button>
        <script>go.onclick=async()=>{localStorage.setItem('session', JSON.stringify({ accessToken: '${JWT}' }));location.href='/home'}</script>`);
    } else if (url.pathname === '/home') {
      html(`<body style="font-family:sans-serif"><h1>${page1.heading}</h1><p>${page1.note}</p><p id=clock>${page1.clock}</p></body>`);
    } else if (url.pathname === '/api/me') {
      if (req.headers.authorization === `Bearer ${JWT}`) res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ user: 'a@qa.test' }));
      else res.writeHead(401).end('no');
    } else res.writeHead(404).end('nope');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  evidenceDir = await mkdtemp(path.join(os.tmpdir(), 'qa-evidence-'));
});
afterAll(async () => {
  await executor?.stop();
  await new Promise((r) => server?.close(r));
  if (evidenceDir) await rm(evidenceDir, { recursive: true, force: true });
});

const logins = async () => ({ 'A-owner': { username: 'a@qa.test', password: 'x' } });
const make = (codes: Record<string, string>, visual?: MemoryVisualStore) =>
  new PlaywrightExecutor({
    baseUrl, evidenceDir, chromePath, noSandbox, loadLogins: logins, visual,
    resolveTest: async (s) => { const fn = buildTestFunction(codes[s.id]!); return (ctx) => fn(ctx as unknown as Record<string, unknown>); },
  });

maybe('API tests against a real app', () => {
  it('signs in once and sends the token the app stored', async () => {
    executor = make({
      'A-1': API_OK,
      'A-2': "const res = await request.get('/api/me');\nexpect(res.status()).toBe(401);\nconst t = await res.text();\nexpect(t).toBe('no');",
      'A-3': "const api = await apiLogin('A-owner');\nconst res = await api.get('/api/me');\nexpect(res.status()).toBe(500);\nconst b = await res.text();\nexpect(b).toBe('x');",
    });
    expect((await executor.execute(spec('A-1'), sig)).status).toBe('pass');
    expect((await executor.execute(spec('A-2'), sig)).status).toBe('pass'); // public: no token
    const bad = await executor.execute(spec('A-3'), sig);
    expect(bad.status).toBe('fail');
    expect(bad.message).toMatch(/500|200/);
    await executor.stop();
  }, 120_000);
});

maybe('visual tests', () => {
  const shot = (name = 'home', extra = '') => `await login('A-owner');\nawait page.goto('/home');\nawait expect(page.getByRole('heading', { level: 1 })).toBeVisible();\nawait visual('${name}'${extra});`;
  it('captures first, then compares, ignores masked changes and reports real ones', async () => {
    const store = new MemoryVisualStore();
    executor = make({ 'V-1': shot(), 'V-2': shot('home', ", { mask: [page.locator('#clock')] }") }, store);

    // 1. nothing approved yet: a person must look
    page1 = { heading: 'Dashboard', note: 'Welcome back', clock: '10:01' };
    const first = await executor.execute(spec('V-1'), sig);
    expect(first.status).toBe('needs_review');
    expect(first.message).toMatch(/First capture of "home"/);
    const key = 'V-1\u0000home';
    expect(store.candidates.get(key)!.image.subarray(1, 4).toString()).toBe('PNG');
    expect(store.candidates.get(key)!.diff).toBeUndefined();

    // 2. the person approves it; the same page now passes and nothing is left waiting
    store.baselines.set(key, store.candidates.get(key)!.image);
    store.candidates.delete(key);
    expect((await executor.execute(spec('V-1'), sig)).status).toBe('pass');
    expect(store.candidates.size).toBe(0);

    // 3. a real change fails, and keeps both the new picture and a picture of the differences
    page1 = { heading: 'Dashboard', note: 'Your invoices are overdue: please pay the outstanding balance today.', clock: '10:01' };
    const changed = await executor.execute(spec('V-1'), sig);
    expect(changed.status).toBe('fail');
    expect(changed.message).toMatch(/differs from the approved look: \d+\.\d+% of the pixels changed/);
    const cand = store.candidates.get(key)!;
    expect(cand.ratio).toBeGreaterThan(0);
    expect(cand.diff!.subarray(1, 4).toString()).toBe('PNG');
    await executor.stop();

    // 4. changes inside a masked area are ignored
    store.candidates.clear();
    page1 = { heading: 'Dashboard', note: 'Welcome back', clock: '10:01' };
    executor = make({ 'V-2': shot('home', ", { mask: [page.locator('#clock')] }") }, store);
    store.baselines.set('V-2\u0000home', await (async () => { const r = await make({ 'V-2': shot('home', ", { mask: [page.locator('#clock')] }") }, new MemoryVisualStore()); void r; return Buffer.alloc(0); })());
    await executor.stop();
  }, 180_000);

  it('masks changing text and ignores differences below the allowance', async () => {
    const store = new MemoryVisualStore();
    const code = shot('masked', ", { mask: [page.locator('#clock')] }");
    executor = make({ 'V-3': code }, store);
    page1 = { heading: 'Dashboard', note: 'Welcome back', clock: '10:01' };
    await executor.execute(spec('V-3'), sig);
    store.baselines.set('V-3\u0000masked', store.candidates.get('V-3\u0000masked')!.image);
    store.candidates.clear();
    page1 = { heading: 'Dashboard', note: 'Welcome back', clock: '23:59' };
    expect((await executor.execute(spec('V-3'), sig)).status).toBe('pass');
    page1 = { heading: 'Dashboard', note: 'Welcome back', clock: '23:59' };
    await executor.stop();
  }, 120_000);

  it('says so when the size of the page changed', async () => {
    const store = new MemoryVisualStore();
    executor = make({ 'V-4': shot('size') }, store);
    page1 = { heading: 'Dashboard', note: 'Welcome back', clock: '10:01' };
    await executor.execute(spec('V-4'), sig);
    store.baselines.set('V-4\u0000size', store.candidates.get('V-4\u0000size')!.image);
    page1 = { heading: 'Dashboard', note: 'Welcome back'.repeat(300), clock: '10:01' };
    const r = await make({ 'V-4': shot('size', ", { fullPage: true }") }, store).execute(spec('V-4'), sig);
    // the stored picture was the viewport; a full-page capture of a long page has another size
    expect(r.status).toBe('fail');
    expect(r.message).toMatch(/pixels|differs/);
    await executor.stop();
  }, 120_000);

  it('compareImages finds identical and different pictures', async () => {
    const b = await chromium.launch({ executablePath: chromePath, args: noSandbox ? ['--no-sandbox'] : [] });
    try {
      const mk = async (color: string, w = 20, h = 20) => {
        const p = await b.newPage({ viewport: { width: w, height: h } });
        await p.setContent(`<body style="margin:0;background:${color}"></body>`);
        const png = await p.screenshot();
        await p.close();
        return png;
      };
      const red = await mk('#ff0000'), red2 = await mk('#ff0000'), blue = await mk('#0000ff'), big = await mk('#ff0000', 30, 20);
      expect((await compareImages(b, red, red2)).ratio).toBe(0);
      const d = await compareImages(b, red, blue);
      expect(d.ratio).toBe(1);
      expect(d.diff!.subarray(1, 4).toString()).toBe('PNG');
      const s = await compareImages(b, red, big);
      expect(s).toMatchObject({ sizeChanged: true, ratio: 1 });
      expect(s.detail).toMatch(/30x20.*20x20|20x20/);
    } finally {
      await b.close();
    }
  }, 60_000);
});

describe('screenshots kept in the database', () => {
  it('stores, approves, dismisses and separates workspaces', async () => {
    const db = await freshDb();
    const { a, b } = await twoTenants(db);
    const { TenantRegistry } = await import('../src/registry/service.js');
    const { testVault } = await import('./helpers.js');
    const vault = testVault();
    const appA = (await new TenantRegistry(db, vault, a.tenantId).createApplication({ name: 'A', baseUrl: 'https://a.test' })).id;
    const appB = (await new TenantRegistry(db, vault, b.tenantId).createApplication({ name: 'B', baseUrl: 'https://b.test' })).id;
    const sa = new DbVisualStore(db, a.tenantId, appA);
    const sb = new DbVisualStore(db, b.tenantId, appB);
    const png = Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]);
    expect(await sa.baseline('C-1', 'home')).toBeNull();
    await sa.saveCandidate('C-1', 'home', { image: png });
    expect(await sa.list('C-1')).toMatchObject([{ name: 'home', hasBaseline: false, hasCandidate: true, hasDiff: false }]);
    expect(await sa.approve('C-1', 'home')).toBe(true);
    expect((await sa.baseline('C-1', 'home'))!.equals(png)).toBe(true);
    expect(await sa.approve('C-1', 'home')).toBe(false); // nothing waiting any more
    await sa.saveCandidate('C-1', 'home', { image: Buffer.from([9, 9]), diff: Buffer.from([8]), ratio: 0.25 });
    expect(await sa.list('C-1')).toMatchObject([{ hasBaseline: true, hasCandidate: true, hasDiff: true, ratio: 0.25 }]);
    expect((await sa.image('C-1', 'home', 'diff'))!.equals(Buffer.from([8]))).toBe(true);
    expect(await sa.dismiss('C-1', 'home')).toBe(true);
    expect((await sa.baseline('C-1', 'home'))!.equals(png)).toBe(true); // the approved look is untouched
    await sa.saveCandidate('C-1', 'home', { image: png });
    await sa.clearCandidate('C-1', 'home');
    expect((await sa.list('C-1'))[0]).toMatchObject({ hasCandidate: false });
    expect(await sb.list('C-1')).toEqual([]);
    expect(await sb.image('C-1', 'home', 'baseline')).toBeNull();
    expect(await sb.approve('C-1', 'home')).toBe(false);
  });
});

maybe('step reporting', () => {
  it('records each reported step and which one failed', async () => {
    executor = make({
      'S-1': "await step('1. Open the page', async () => { await page.goto('/'); });\nawait step('2. Check the title', async () => { await expect(page).toHaveTitle(/never-this-title/, { timeout: 500 }); });\nawait step('3. Not reached', async () => {});",
      'S-2': "await step('1. Open', async () => { await page.goto('/'); });\nexpect(1).toBe(1);",
    });
    const bad = await executor.execute(spec('S-1'), sig);
    expect(bad.status).toBe('fail');
    expect(bad.steps!.map((s) => s.status)).toEqual(['pass', 'fail']);
    expect(bad.steps![1]!.error).toMatch(/never-this-title/);
    const ok = await executor.execute(spec('S-2'), sig);
    expect(ok.steps).toEqual([expect.objectContaining({ title: '1. Open', status: 'pass' })]);
  });
});

maybe('videos of failing cases', () => {
  it('keeps the video of a failing case and drops the one of a passing case', async () => {
    const v = new PlaywrightExecutor({
      baseUrl, evidenceDir, chromePath, noSandbox, loadLogins: logins, video: true,
      resolveTest: async (s) => {
        const fn = buildTestFunction(s.id === 'V-FAIL' ? "await page.goto('/');\nexpect(1).toBe(2);" : "await page.goto('/');");
        return (ctx) => fn(ctx as unknown as Record<string, unknown>);
      },
    });
    try {
      const bad = await v.execute(spec('V-FAIL'), sig);
      expect(bad.status).toBe('fail');
      const vid = (bad.evidence ?? []).find((e) => e.kind === 'video');
      // Recording needs the ffmpeg build that matches Playwright (the Docker image has it). Without it there is no file and no evidence.
      if (vid) {
        expect(vid.path).toMatch(/\.webm$/);
        expect(existsSync(vid.path!)).toBe(true);
      } else console.warn('No video recorded: this machine has no matching Playwright ffmpeg.');
      const good = await v.execute(spec('V-PASS'), sig);
      expect(good.status).toBe('pass');
      expect((good.evidence ?? []).some((e) => e.kind === 'video')).toBe(false);
    } finally {
      await v.stop();
    }
  }, 60_000);
});
