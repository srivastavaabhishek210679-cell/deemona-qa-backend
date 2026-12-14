import { existsSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect as pwExpect } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Orchestrator, type ScenarioResult, type ScenarioSpec } from '../src/orchestrator/orchestrator.js';
import { PlaywrightExecutor, type CompiledTest } from '../src/runner/playwrightExecutor.js';

// Pick a browser: an explicit QA_CHROME_PATH, else Playwright's own Chromium (installed with
// `npx playwright install chromium`), else a system Chrome on Linux. Skip only if none exists.
const linuxChrome = ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);
const bundled = existsSync(chromium.executablePath()) ? chromium.executablePath() : undefined;
const chromePath = process.env.QA_CHROME_PATH || bundled || linuxChrome;
// The sandbox flag is only needed when running as root in a Linux container.
const noSandbox = process.platform === 'linux' && (process.getuid?.() === 0 || !!process.env.QA_NO_SANDBOX);
const maybe = chromePath ? describe : describe.skip;

let server: http.Server;
let baseUrl = '';
let evidenceDir = '';
let executor: PlaywrightExecutor;

const pages: Record<string, { status?: number; body: string }> = {
  '/': {
    body: `<h1>Home</h1><a href="/login">Login</a>`,
  },
  '/login': {
    body: `<form onsubmit="event.preventDefault(); document.getElementById('msg').textContent = 'Welcome ' + document.getElementById('u').value;">
      <input id="u" placeholder="email"><input id="p" type="password" placeholder="password">
      <button type="submit">Sign in</button></form><p id="msg"></p>`,
  },
  '/console-error': { body: `<h1>Noisy</h1><script>console.error('boom password=Hunter2')</script>` },
  '/broken-link-target': { status: 404, body: 'nope' },
  '/calls-missing': { body: `<h1>Loads data</h1><script>fetch('/api/missing?token=abc123')</script>` },
  '/calls-500': { body: `<h1>Loads data</h1><script>fetch('/api/boom')</script>` },
  '/api/boom': { status: 500, body: 'server exploded' },
  '/api/unauthorized': { status: 401, body: 'no' },
  '/wrong-password': { body: `<h1>Login</h1><script>fetch('/api/unauthorized').then(() => { document.title = 'rejected'; })</script>` },
};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const page = pages[url.pathname];
    if (!page) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(page.status ?? 200, { 'content-type': 'text/html' }).end(page.body);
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

const spec = (id: string, extra: Partial<ScenarioSpec> = {}): ScenarioSpec => ({ id, title: id, dependsOn: [], ...extra });

function makeExecutor(tests: Record<string, CompiledTest>, opts: Partial<ConstructorParameters<typeof PlaywrightExecutor>[0]> = {}) {
  executor = new PlaywrightExecutor({
    baseUrl,
    evidenceDir,
    chromePath,
    noSandbox,
    resolveTest: async (s) => {
      const t = tests[s.id];
      if (!t) throw new Error(`No compiled test for ${s.id}`);
      return t;
    },
    loadLogins: async () => ({ 'A-owner': { username: 'owner@qa.test', password: 'x' } }),
    ...opts,
  });
  return executor;
}

maybe('PlaywrightExecutor (real browser)', () => {
  it('passes a working scenario and keeps no evidence by default', async () => {
    const ex = makeExecutor({
      'T-01': async ({ page, logins }) => {
        await page.goto('/login');
        await page.fill('#u', logins['A-owner']!.username);
        await page.click('text=Sign in');
        await pwExpect(page.locator('#msg')).toHaveText('Welcome owner@qa.test');
      },
    });
    const res = await ex.execute(spec('T-01'), new AbortController().signal);
    expect(res.status).toBe('pass');
    expect(res.evidence ?? []).toEqual([]);
  }, 60_000);

  it('fails a wrong expectation and saves a screenshot and trace', async () => {
    const ex = makeExecutor({
      'T-02': async ({ page }) => {
        await page.goto('/');
        await pwExpect(page.locator('h1')).toHaveText('Dashboard', { timeout: 1500 });
      },
    });
    const res = await ex.execute(spec('T-02'), new AbortController().signal);
    expect(res.status).toBe('fail');
    expect(res.message).toMatch(/Dashboard/);
    const shot = res.evidence!.find((e) => e.kind === 'screenshot')!;
    const trace = res.evidence!.find((e) => e.kind === 'trace')!;
    expect((await stat(shot.path!)).size).toBeGreaterThan(500);
    expect((await stat(trace.path!)).size).toBeGreaterThan(500);
  }, 60_000);

  it('fails a passing test when the Console shows an error, and redacts secrets', async () => {
    const ex = makeExecutor({
      'T-03': async ({ page }) => {
        await page.goto('/console-error');
        await pwExpect(page.locator('h1')).toHaveText('Noisy');
      },
    });
    const res = await ex.execute(spec('T-03'), new AbortController().signal);
    expect(res.status).toBe('fail');
    expect(res.message).toContain('Console');
    const consoleEvidence = res.evidence!.find((e) => e.kind === 'console')!;
    expect(consoleEvidence.detail).toContain('boom');
    expect(consoleEvidence.detail).not.toContain('Hunter2');
  }, 60_000);

  it('can be told to record console errors without failing', async () => {
    const ex = makeExecutor(
      { 'T-04': async ({ page }) => void (await page.goto('/console-error')) },
      { failOnConsoleErrors: false },
    );
    const res = await ex.execute(spec('T-04'), new AbortController().signal);
    expect(res.status).toBe('pass');
    expect(res.evidence!.some((e) => e.kind === 'console')).toBe(true);
  }, 60_000);

  it('records failed network requests with sensitive query values blanked', async () => {
    const ex = makeExecutor({
      'T-05': async ({ page }) => {
        await page.goto('/calls-missing');
        await page.waitForLoadState('networkidle');
        await pwExpect(page.locator('h1')).toHaveText('Something else', { timeout: 1000 });
      },
    });
    const res = await ex.execute(spec('T-05'), new AbortController().signal);
    expect(res.status).toBe('fail');
    const net = res.evidence!.find((e) => e.kind === 'network')!;
    expect(net.detail).toContain('404');
    expect(net.detail).toContain('/api/missing');
    expect(net.detail).not.toContain('abc123');
  }, 60_000);

  it('does not fail a negative test just because the browser logged an expected 401', async () => {
    const ex = makeExecutor({
      'T-08': async ({ page }) => {
        await page.goto('/wrong-password');
        await pwExpect(page).toHaveTitle('rejected');
      },
    });
    const res = await ex.execute(spec('T-08'), new AbortController().signal);
    expect(res.status).toBe('pass');
  }, 60_000);

  it('fails a scenario whose steps pass but whose page triggered a 500', async () => {
    const ex = makeExecutor({
      'T-09': async ({ page }) => {
        await page.goto('/calls-500');
        await pwExpect(page.locator('h1')).toHaveText('Loads data');
      },
    });
    const res = await ex.execute(spec('T-09'), new AbortController().signal);
    expect(res.status).toBe('fail');
    expect(res.message).toContain('server error');
    expect(res.evidence!.find((e) => e.kind === 'network')!.detail).toContain('500');
  }, 60_000);

  it('gives the same answer on repeated runs of a page with a missing favicon', async () => {
    const ex = makeExecutor({
      'T-10': async ({ page }) => void (await page.goto('/')),
    });
    for (let i = 0; i < 5; i++) {
      const res = await ex.execute(spec('T-10'), new AbortController().signal);
      expect(res.status).toBe('pass');
    }
  }, 90_000);

  it('records Needs review when a test reports an "as designed" outcome', async () => {
    const ex = makeExecutor({
      'T-06': async ({ page, needsReview }) => {
        await page.goto('/');
        needsReview('Editing a sent invoice shows a read-only banner.');
      },
    });
    const res = await ex.execute(spec('T-06'), new AbortController().signal);
    expect(res.status).toBe('needs_review');
    expect(res.message).toContain('read-only banner');
  }, 60_000);

  it('fails cleanly when there is no compiled test for a scenario', async () => {
    const ex = makeExecutor({});
    const res = await ex.execute(spec('T-07'), new AbortController().signal);
    expect(res.status).toBe('fail');
    expect(res.message).toContain('No compiled test for T-07');
  }, 60_000);

  it('works end to end under the orchestrator, blocking dependents of a failure', async () => {
    const ex = makeExecutor({
      'E-01': async ({ page }) => {
        await page.goto('/');
        await pwExpect(page.locator('h1')).toHaveText('Home');
      },
      'E-02': async ({ page }) => {
        await page.goto('/');
        await pwExpect(page.locator('h1')).toHaveText('Wrong', { timeout: 800 });
      },
      'E-03': async () => {},
    });
    const recorded: ScenarioResult[] = [];
    const o = new Orchestrator(ex, { record: async (r) => void recorded.push(r) }, { concurrency: 2 });
    const summary = await o.run([spec('E-01'), spec('E-02'), spec('E-03', { dependsOn: ['E-02'] })]);
    expect(summary.counts).toMatchObject({ pass: 1, fail: 1, blocked: 1 });
    expect(recorded).toHaveLength(3);
  }, 90_000);
});
