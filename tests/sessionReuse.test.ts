import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect as pwExpect } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ScenarioSpec } from '../src/orchestrator/orchestrator.js';
import { PlaywrightExecutor, type CompiledTest } from '../src/runner/playwrightExecutor.js';

const linuxChrome = ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);
const bundled = existsSync(chromium.executablePath()) ? chromium.executablePath() : undefined;
const chromePath = process.env.QA_CHROME_PATH || bundled || linuxChrome;
const noSandbox = process.platform === 'linux' && (process.getuid?.() === 0 || !!process.env.QA_NO_SANDBOX);
const maybe = chromePath ? describe : describe.skip;

// A small app that keeps its session token in localStorage (like Finance OS) and counts sign-ins.
let signIns: string[] = [];
let server: http.Server;
let baseUrl = '';
let evidenceDir = '';
let executor: PlaywrightExecutor;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const html = (b: string) => res.writeHead(200, { 'content-type': 'text/html' }).end(b);
    if (url.pathname === '/api/login') {
      signIns.push(url.searchParams.get('u') ?? '');
      res.writeHead(200).end('ok');
    } else if (url.pathname === '/login') {
      html(`<label>Email <input id=e></label><label>Password <input id=p type=password></label><button id=go>Sign in</button>
        <script>go.onclick=async()=>{await fetch('/api/login?u='+encodeURIComponent(e.value));localStorage.setItem('token',e.value);location.href='/dashboard'}</script>`);
    } else if (url.pathname === '/dashboard') {
      html(`<h1 id=h>Checking</h1><script>const t=localStorage.getItem('token');if(!t)location.href='/login';else h.textContent='Dashboard of '+t</script>`);
    } else {
      res.writeHead(404).end('nope');
    }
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

const spec = (id: string): ScenarioSpec => ({ id, title: id, dependsOn: [] });
const sig = new AbortController().signal;

maybe('signing in once per account', () => {
  it('reuses the saved session for later tests and still switches accounts cleanly', async () => {
    signIns = [];
    const seesDashboardOf = (who: string): CompiledTest => async ({ page }) => {
      await page.goto('/dashboard');
      await pwExpect(page.locator('#h')).toHaveText('Dashboard of ' + who);
    };
    const tests: Record<string, CompiledTest> = {
      'R-01': async ({ login, page }) => {
        await login('A-owner');
        await page.goto('/dashboard');
        await pwExpect(page.locator('#h')).toHaveText('Dashboard of a@qa.test');
      },
      'R-02': async (ctx) => {
        await ctx.login('A-owner');
        await seesDashboardOf('a@qa.test')(ctx);
      },
      'R-03': async (ctx) => {
        await ctx.login('A-owner');
        await ctx.login('B-owner'); // a different company in the same test
        await seesDashboardOf('b@qa.test')(ctx);
      },
    };
    executor = new PlaywrightExecutor({
      baseUrl,
      evidenceDir,
      chromePath,
      noSandbox,
      resolveTest: async (s) => tests[s.id]!,
      loadLogins: async () => ({
        'A-owner': { username: 'a@qa.test', password: 'x' },
        'B-owner': { username: 'b@qa.test', password: 'x' },
      }),
    });
    for (const id of ['R-01', 'R-02', 'R-03']) {
      const res = await executor.execute(spec(id), sig);
      expect(res.status, `${id}: ${res.message}`).toBe('pass');
    }
    // A once, then B once. R-02 reused A's session and R-03 reused A's, then signed B in.
    expect(signIns).toEqual(['a@qa.test', 'b@qa.test']);
  }, 120_000);
});

maybe('several browsers needing the same account at the same moment', () => {
  it('signs in once and lets the others reuse that session', async () => {
    signIns = [];
    executor = new PlaywrightExecutor({
      baseUrl,
      evidenceDir,
      chromePath,
      noSandbox,
      resolveTest: async () => async ({ login, page }) => {
        await login('A-owner');
        await page.goto('/dashboard');
        await pwExpect(page.locator('#h')).toHaveText('Dashboard of a@qa.test');
      },
      loadLogins: async () => ({ 'A-owner': { username: 'a@qa.test', password: 'x' } }),
    });
    const results = await Promise.all(['P-01', 'P-02', 'P-03'].map((id) => executor.execute(spec(id), sig)));
    for (const r of results) expect(r.status, r.message).toBe('pass');
    expect(signIns).toEqual(['a@qa.test']);
  }, 120_000);
});

maybe('console noise from the browser itself', () => {
  it('does not fail a test because Google Sign-In has no Google account in the test browser', async () => {
    executor = new PlaywrightExecutor({
      baseUrl,
      evidenceDir,
      chromePath,
      noSandbox,
      resolveTest: async () => async ({ page }) => {
        await page.goto('/login');
        await page.evaluate(`console.error("Provider's accounts list is empty.")`);
      },
      loadLogins: async () => ({}),
    });
    const res = await executor.execute(spec('N-01'), sig);
    expect(res.status, res.message).toBe('pass');
  }, 60_000);

  it('also ignores the "Not signed in with the identity provider" message', async () => {
    executor = new PlaywrightExecutor({
      baseUrl,
      evidenceDir,
      chromePath,
      noSandbox,
      resolveTest: async () => async ({ page }) => {
        await page.goto('/login');
        await page.evaluate(`console.error("[GSI_LOGGER]: Not signed in with the identity provider.")`);
        await page.evaluate(`console.error("Not signed in with the identity provider.")`);
      },
      loadLogins: async () => ({}),
    });
    const res = await executor.execute(spec('N-03'), sig);
    expect(res.status, res.message).toBe('pass');
  }, 60_000);

  it('still fails on a real error the app prints', async () => {
    executor = new PlaywrightExecutor({
      baseUrl,
      evidenceDir,
      chromePath,
      noSandbox,
      resolveTest: async () => async ({ page }) => {
        await page.goto('/login');
        await page.evaluate(`console.error("Cannot read properties of undefined")`);
      },
      loadLogins: async () => ({}),
    });
    const res = await executor.execute(spec('N-02'), sig);
    expect(res.status).toBe('fail');
  }, 60_000);
});
