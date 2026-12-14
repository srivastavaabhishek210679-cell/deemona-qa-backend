import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signIn } from '../src/runner/playwrightExecutor.js';

const linuxChrome = ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);
const bundled = existsSync(chromium.executablePath()) ? chromium.executablePath() : undefined;
const chromePath = process.env.QA_CHROME_PATH || bundled || linuxChrome;
const noSandbox = process.platform === 'linux' && (process.getuid?.() === 0 || !!process.env.QA_NO_SANDBOX);
const maybe = chromePath ? describe : describe.skip;

const form = (extra: string) => `<!doctype html><body><h1>Sign in</h1>
  <label>Email <input id=e></label><label>Password <input id=p type=password></label>
  <button id=go>Sign in</button><p id=msg></p><script>${extra}</script>`;

// Three kinds of application behaviour after the form is submitted.
const apps: Record<string, Record<string, string>> = {
  normal: {
    '/login': form(`go.onclick=()=>{localStorage.setItem('token','t');location.href='/dashboard'}`),
    '/dashboard': '<h1>Dashboard</h1>',
  },
  // Saves a session, then blanks the page and stays on /login (what finance.deemona.com did in the engine's browser).
  stuck: {
    '/login': form(`go.onclick=()=>{localStorage.setItem('token','t');document.body.innerHTML=''}`),
    '/': '<h1>Home</h1>',
  },
  // Rejects the password: no session is saved.
  rejects: {
    '/login': form(`go.onclick=()=>{msg.textContent='Invalid email or password'}`),
    '/': '<h1>Home</h1>',
  },
};

const servers: http.Server[] = [];
const bases: Record<string, string> = {};
let browser: Browser;
beforeAll(async () => {
  for (const [name, pages] of Object.entries(apps)) {
    const srv = http.createServer((req, res) => {
      const page = pages[req.url ?? ''];
      page ? res.writeHead(200, { 'content-type': 'text/html' }).end(page) : res.writeHead(404).end('nope');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    bases[name] = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    servers.push(srv);
  }
  browser = await chromium.launch({ executablePath: chromePath, args: noSandbox ? ['--no-sandbox'] : [] });
}, 60_000);
afterAll(async () => {
  await browser?.close();
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
});

const attempt = async (app: string, recipe = {}) => {
  const context = await browser.newContext({ baseURL: bases[app] });
  const page = await context.newPage();
  try {
    await signIn(page, { u: { username: 'a@b.c', password: 'pw' } }, 'u', recipe);
    return new URL(page.url()).pathname;
  } finally {
    await context.close();
  }
};

maybe('signIn', () => {
  it('signs in normally', async () => {
    expect(await attempt('normal')).toBe('/dashboard');
  }, 40_000);

  it('recovers when the app saves a session but leaves the login page blank', async () => {
    expect(await attempt('stuck')).toBe('/');
  }, 60_000);

  it('still fails clearly when the password is rejected and no session is saved', async () => {
    await expect(attempt('rejects')).rejects.toThrow(/no session was saved/);
  }, 60_000);
});
