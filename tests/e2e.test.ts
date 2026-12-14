import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildProgram } from '../src/cli/index.js';
import { ScriptedLlm, type LlmRequest } from '../src/compiler/llm.js';
import { loadConfig } from '../src/config.js';
import type { Db } from '../src/db/index.js';
import type { Inbox } from '../src/inbox/resendInbox.js';
import { Vault } from '../src/crypto/vault.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

const linuxChrome = ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);
const bundled = existsSync(chromium.executablePath()) ? chromium.executablePath() : undefined;
const chromePath = process.env.QA_CHROME_PATH || bundled || linuxChrome;
const noSandbox = process.platform === 'linux' && (process.getuid?.() === 0 || !!process.env.QA_NO_SANDBOX);
const maybe = chromePath ? describe : describe.skip;

const html = (body: string) => `<!doctype html><meta charset="utf-8"><body>${body}</body>`;
const pages: Record<string, string> = {
  '/login': html(`<h1>Sign in</h1>
    <label>Email <input id="e" type="email"></label>
    <label>Password <input id="p" type="password"></label>
    <button id="go">Sign in</button><p id="err"></p>
    <script>go.onclick = async () => {
      const r = await fetch('/api/login', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({email:e.value, password:p.value})});
      if (r.ok) location.href = '/dashboard'; else err.textContent = 'Invalid credentials';
    }</script>`),
  '/dashboard': html(`<h1>Dashboard</h1><a href="/customers">Customers</a>`),
  '/customers': html(`<h1>Customers</h1><button id="add">Add customer</button><p id="out"></p>
    <script>add.onclick = () => out.textContent = 'Customer saved'</script>`),
  '/noisy': html(`<h1>Noisy page</h1><script>console.error('chart failed to render')</script>`),
};

let server: http.Server;
let baseUrl = '';
let db: Db;
let vault: Vault;
let dir: string;
const lines: string[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/api/login' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const b = JSON.parse(raw);
        const ok = b.email === 'owner@qa.test' && b.password === 'correct-horse';
        res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' }).end('{}');
      });
      return;
    }
    const page = pages[req.url ?? ''];
    if (!page) return void res.writeHead(404).end('nope');
    res.writeHead(200, { 'content-type': 'text/html' }).end(page);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  db = await freshDb();
  vault = testVault();
  await twoTenants(db);
  dir = await mkdtemp(path.join(os.tmpdir(), 'qa-e2e-'));
});
afterAll(async () => {
  await new Promise((r) => (server ? server.close(r) : r(undefined)));
  if (dir) await rm(dir, { recursive: true, force: true });
});

const GUIDE = `# Demo guide

## Customers (CUS)

| ID | Steps | Expected |
|----|-------|----------|
| CUS-01 | Sign in as the owner. | The Dashboard opens. |
| CUS-02 | Open Customers and add a customer. Depends on: CUS-01 | A saved message appears. |
| CUS-03 | Try to delete a customer with invoices. | Blocked or warned as designed. |
| CUS-04 | Open the Noisy page. | The page loads with no red Console errors. |
| CUS-05 | Open Customers again. Depends on: CUS-04 | The page loads. |
| CUS-06 | Never approved case. | Not run. |
`;

const CODE: Record<string, string> = {
  'CUS-01': `await login('A-owner');\nawait expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();`,
  'CUS-02': `await login('A-owner');\nawait page.goto('/customers');\nawait page.getByRole('button', { name: /ADD/i }).click();\nawait expect(page.getByText('Customer saved')).toBeVisible();`,
  'CUS-03': `await login('A-owner');\nawait page.goto('/customers');\nneedsReview('There is no delete action on this page; a person must confirm that is intended.');`,
  'CUS-04': `await login('A-owner');\nawait page.goto('/noisy');\nawait expect(page.getByRole('heading', { name: 'Noisy page' })).toBeVisible();`,
  'CUS-05': `await login('A-owner');\nawait page.goto('/customers');\nawait expect(page.getByRole('heading', { name: 'Customers' })).toBeVisible();`,
  'CUS-06': `await login('A-owner');\nawait page.goto('/customers');\nawait expect(page.getByRole('heading', { name: 'Customers' })).toBeVisible();`,
};
// First answer for CUS-02 uses a locator that does not exist; the trial run must catch it.
const BAD_CUS_02 = CODE['CUS-02']!.replace('/ADD/i', '/new customer/i');

maybe('end to end: import -> compile (with live trial and repair) -> approve -> run -> report', () => {
  it('works through the command line', async () => {
    const config = loadConfig({ QA_CHROME_PATH: chromePath, QA_NO_SANDBOX: noSandbox ? '1' : undefined } as any);
    const llm = new ScriptedLlm([
      (req: LlmRequest) => {
        const first = req.messages[0]!.content;
        const id = /Test case (CUS-\d+)/.exec(first)![1]!;
        const isRepair = req.messages.length > 1;
        if (id === 'CUS-02' && !isRepair) return '```js\n' + BAD_CUS_02 + '\n```';
        return CODE[id]!;
      },
    ]);
    const inbox: Inbox = { address: () => 'x@qa.test', canRead: () => false, waitForEmail: async () => { throw new Error('unused'); } };
    const run = async (...argv: string[]) => {
      lines.length = 0;
      const program = buildProgram({ db, vault, config, out: (l) => lines.push(l), makeLlm: () => llm, makeInbox: () => inbox, dataDir: dir });
      await program.parseAsync(['node', 'qa', '--tenant', 'Tenant A', ...argv]);
      return lines.join('\n');
    };

    await run('app', 'add', 'Demo', baseUrl, '--success-url', '/dashboard');
    process.env.QA_E2E_PW = 'correct-horse';
    await run('cred', 'set', 'Demo', 'A-owner', '--username', 'owner@qa.test', '--password-env', 'QA_E2E_PW');
    expect(await run('cred', 'list', 'Demo')).toBe('A-owner');

    const guide = path.join(dir, 'guide.md');
    await writeFile(guide, GUIDE);
    expect(await run('import', 'Demo', guide)).toContain('New 6, changed 0, unchanged 0');

    const compiled = await run('compile', 'Demo', '--trial', '--headless', '--attempts', '2');
    expect(compiled).toContain('CUS-02: compiled'); // repaired after the trial run saw the real page
    expect(compiled).toContain('CUS-04: needs_attention'); // valid code, but the page really logs a Console error
    expect(llm.requests.some((r) => r.messages.at(-1)!.content.includes('Add customer'))).toBe(true); // the page snapshot was sent back

    // A person can take the stored code, edit it and put it back. It then waits for review again.
    const edited = path.join(dir, 'CUS-01.test.js');
    expect(await run('export-test', 'Demo', 'CUS-01', '--out', edited)).toContain('Wrote');
    const original = await readFile(edited, 'utf8');
    await writeFile(edited, original + "\nawait expect(page.locator('body')).toBeVisible();\n");
    expect(await run('import-test', 'Demo', 'CUS-01', edited)).toContain('waiting for review');
    await writeFile(edited, 'await page.goto("/");\n'); // no login and no check: breaks the rules
    await expect(run('import-test', 'Demo', 'CUS-01', edited)).rejects.toThrow(/breaks the test rules/);

    expect(await run('compile', 'Demo')).toContain('already up to date 6');
    expect(await run('status', 'Demo')).toContain('6 compiled (0 approved, 6 waiting');

    await expect(run('run', 'Demo', '--headless')).resolves.toContain('NOT_RUN'); // nothing approved yet
    await run('approve', 'Demo', '--ids', 'CUS-01,CUS-02,CUS-03,CUS-04,CUS-05');
    expect(await run('status', 'Demo')).toContain('5 approved, 1 waiting');

    process.exitCode = 0;
    const out = await run('run', 'Demo', '--headless');
    const status = (id: string) => new RegExp(`^${id}\\s+(\\S+)`, 'm').exec(out)?.[1];
    expect(status('CUS-01')).toBe('PASS');
    expect(status('CUS-02')).toBe('PASS');
    expect(status('CUS-03')).toBe('NEEDS_REVIEW');
    expect(status('CUS-04')).toBe('FAIL');
    expect(status('CUS-05')).toBe('BLOCKED');
    expect(status('CUS-06')).toBe('NOT_RUN');
    expect(out).toContain('Pass 2, Fail 1, Blocked 1, Needs review 1, Not run 1');
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;

    const reports = await readdir(path.join(dir, 'reports'));
    const htmlFile = reports.filter((f) => f.endsWith('.html')).sort().at(-1)!;
    const report = await readFile(path.join(dir, 'reports', htmlFile), 'utf8');
    expect(report).toContain('chart failed to render'); // the Console error is in the failure message
    expect(report).toContain('data:image/png;base64'); // the failing case's screenshot is embedded
    expect(report).not.toContain('correct-horse'); // the test account password never appears
    const md = await readFile(path.join(dir, 'reports', reports.find((f) => f.endsWith('.md'))!), 'utf8');
    expect(md).toContain('CUS-04');
    expect(md).toContain('Needs review');
  }, 180_000);

  it('rejects a document change: a changed case must be recompiled and re-approved before it runs', async () => {
    const config = loadConfig({ QA_CHROME_PATH: chromePath, QA_NO_SANDBOX: noSandbox ? '1' : undefined } as any);
    const llm = new ScriptedLlm([CODE['CUS-01']!]);
    const run = async (...argv: string[]) => {
      lines.length = 0;
      await buildProgram({ db, vault, config, out: (l) => lines.push(l), makeLlm: () => llm, dataDir: dir }).parseAsync(['node', 'qa', '--tenant', 'Tenant A', ...argv]);
      return lines.join('\n');
    };
    const guide = path.join(dir, 'guide.md');
    await writeFile(guide, GUIDE.replace('The Dashboard opens.', 'The Dashboard opens and shows the company name.'));
    expect(await run('import', 'Demo', guide)).toContain('changed 1');
    const out = await run('run', 'Demo', '--ids', 'CUS-01', '--headless');
    expect(out).toMatch(/CUS-01\s+NOT_RUN\s+No compiled test yet/);
  }, 60_000);
});
