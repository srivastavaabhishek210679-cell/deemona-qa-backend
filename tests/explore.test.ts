import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exploreApp } from '../src/compiler/explore.js';
import { SYSTEM_PROMPT, userPrompt } from '../src/compiler/prompt.js';

const linuxChrome = ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);
const bundled = existsSync(chromium.executablePath()) ? chromium.executablePath() : undefined;
const chromePath = process.env.QA_CHROME_PATH || bundled || linuxChrome;
const noSandbox = process.platform === 'linux' && (process.getuid?.() === 0 || !!process.env.QA_NO_SANDBOX);
const maybe = chromePath ? describe : describe.skip;

const h = (b: string) => `<!doctype html><body>${b}`;
const pages: Record<string, string> = {
  '/login': h(`<h1>Sign in</h1><label>Email <input id=e></label><label>Password <input id=p type=password></label>
    <button id=go>Sign in</button><script>go.onclick=()=>location.href='/dashboard'</script>`),
  '/dashboard': h(`<h1>Dashboard</h1><nav><a href="/customers">Customers</a> <a href="/sales/invoices">Sales invoices</a> <a href="/logout">Log out</a> <a href="https://elsewhere.test/x">Docs</a></nav>`),
  '/customers': h(`<h1>Customers</h1><button>Add customer</button><button>Export</button><a href="/customers/new">New</a>`),
  '/customers/new': h(`<h1>New customer</h1><label for=n>Customer name</label><input id=n><input placeholder="Email address">`),
  '/sales/invoices': h(`<h1>Sales invoices</h1><button>New invoice</button><div role=tab>Draft</div><div role=tab>Paid</div>`),
  '/logout': h('<h1>Logged out</h1>'),
};

let server: http.Server;
let baseUrl = '';
const visitedByServer: string[] = [];
beforeAll(async () => {
  server = http.createServer((req, res) => {
    visitedByServer.push(req.url ?? '');
    const p = pages[(req.url ?? '').split('?')[0]!];
    p ? res.writeHead(200, { 'content-type': 'text/html' }).end(p) : res.writeHead(404).end('no');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((r) => server.close(r)));

maybe('exploreApp', () => {
  it('records real pages, headings, buttons and fields, and never visits logout or other sites', async () => {
    const map = await exploreApp({
      baseUrl, loginLabel: 'A-owner', login: { username: 'a@b.c', password: 'pw' },
      loginRecipe: { successUrlContains: '/dashboard' }, chromePath, noSandbox,
    });
    expect(map).toContain('PAGE /dashboard');
    expect(map).toMatch(/PAGE \/customers\s+\(nav link: "Customers"\)\n\s+headings: Customers\n\s+buttons: Add customer \| Export/);
    expect(map).toContain('fields: Customer name | Email address');
    expect(map).toContain('PAGE /sales/invoices');
    expect(map).toContain('tabs: Draft | Paid');
    expect(map).not.toContain('/logout');
    expect(map).not.toContain('elsewhere');
    expect(visitedByServer).not.toContain('/logout');
  }, 60_000);

  it('feeds the map into the AI prompt and tells it not to guess', () => {
    const p = userPrompt({
      appName: 'X', baseUrl: 'https://x.test', loginLabels: ['A-owner'], siteMap: 'PAGE /customers',
      scenario: { id: 'AR-01', section: 's', title: 't', steps: 'do', expected: 'ok', dependsOn: [], sourceHash: 'h' },
    });
    expect(p).toContain('PAGE /customers');
    expect(userPrompt({ appName: 'X', baseUrl: 'u', loginLabels: [], scenario: { id: 'A-1', section: '', title: '', steps: '', expected: '', dependsOn: [], sourceHash: '' } })).toContain('Do not guess paths');
    expect(SYSTEM_PROMPT).toContain('NEVER guess page addresses');
  });
});
