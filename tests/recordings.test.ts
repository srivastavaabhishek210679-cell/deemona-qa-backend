import { describe, expect, it } from 'vitest';
import { userPrompt } from '../src/compiler/prompt.js';
import { extractRecordedSteps, RecordingStore } from '../src/compiler/recordings.js';
import { TenantRegistry } from '../src/registry/service.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

const generated = `import { test, expect } from '@playwright/test';

test('test', async ({ page }) => {
  await page.goto('https://finance.deemona.com/');
  await page.getByRole('button', { name: 'Finance ▼' }).click();
  await page.getByRole('textbox', { name: 'Password' }).fill('Hunter2!');
  await page.getByPlaceholder('Customer name').fill('Acme');
  await page.goto('https://finance.deemona.com/accounting');
});`;

describe('recorded steps', () => {
  const steps = extractRecordedSteps(generated, 'https://finance.deemona.com');

  it('keeps only the steps, with relative addresses', () => {
    expect(steps).not.toContain('import');
    expect(steps).not.toContain("test('test'");
    expect(steps).toContain("page.goto('/')");
    expect(steps).toContain("page.goto('/accounting')");
    expect(steps).toContain("getByPlaceholder('Customer name').fill('Acme')");
  });

  it('never keeps a typed password', () => {
    expect(steps).not.toContain('Hunter2');
    expect(steps).toContain(".fill('***')");
  });

  it('refuses an empty recording', () => {
    expect(() => extractRecordedSteps(`test('test', async ({ page }) => {\n});`, 'https://x.test')).toThrow(/does not contain any steps/);
  });
});

describe('recording store and prompt', () => {
  it('saves one recording per case and replaces it when recorded again', async () => {
    const db = await freshDb();
    const { a } = await twoTenants(db);
    const tenantId = a.tenantId;
    const applicationId = (await new TenantRegistry(db, testVault(), tenantId).createApplication({ name: 'Finance OS', baseUrl: 'https://x.test' })).id;
    const store = new RecordingStore(db, tenantId);
    await store.save(applicationId, { scenarioId: 'SMOKE-04', steps: "await page.goto('/a');", mustProve: 'first', loginLabel: 'A-owner' });
    await store.save(applicationId, { scenarioId: 'SMOKE-04', steps: "await page.goto('/b');", mustProve: 'second', loginLabel: 'A-owner' });
    const all = await store.all(applicationId);
    expect(all.size).toBe(1);
    expect(all.get('SMOKE-04')?.mustProve).toBe('second');
  });

  it('puts the recording and the sentence to prove into the AI request', () => {
    const text = userPrompt({
      appName: 'X', baseUrl: 'https://x.test', loginLabels: ['A-owner'],
      scenario: { id: 'SMOKE-04', title: 't', steps: 's', expected: 'e', dependsOn: [], section: '', sourceHash: 'h' } as never,
      recording: { steps: "await page.goto('/b');", mustProve: 'the row says Paid', loginLabel: 'A-owner' },
    });
    expect(text).toContain("await page.goto('/b');");
    expect(text).toContain('the row says Paid');
    expect(text).toContain('signed in as A-owner');
  });
});

import { existsSync } from 'node:fs';
import { playwrightCliPath } from '../src/compiler/record.js';
describe('recorder launcher', () => {
  it('finds the Playwright command-line tool that provides the recorder', () => {
    expect(existsSync(playwrightCliPath())).toBe(true);
  });
});

describe('plain-script recordings', () => {
  it('also reads the page steps from a recording without a test() wrapper', () => {
    const plain = `const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({ storageState: 'session.json' });
  const page = await context.newPage();
  await page.goto('https://finance.deemona.com/');
  await page.getByRole('button', { name: 'Finance ▼' }).click();
  // ---------------------
  await context.close();
  await browser.close();
})();`;
    const steps = extractRecordedSteps(plain, 'https://finance.deemona.com');
    expect(steps).toContain("page.goto('/')");
    expect(steps).toContain("name: 'Finance ▼'");
    expect(steps).not.toContain('chromium');
    expect(steps).not.toContain('context.close');
  });
});

describe('a real recorder panel copy (Finance OS invoice flow)', () => {
  it('keeps every step of the flow', async () => {
    const { readFile } = await import('node:fs/promises');
    const raw = await readFile(new URL('./fixtures/finance-invoice-recording.js', import.meta.url), 'utf8');
    const steps = extractRecordedSteps(raw, 'https://finance.deemona.com');
    expect(steps.split('\n').filter((l) => l.startsWith('await page.'))).toHaveLength(13);
    expect(steps).toContain("page.goto('/memory')");
    expect(steps).toContain("name: '+ New sales invoice'");
    expect(steps).toContain("name: 'Record receipt'");
    expect(steps).not.toContain('chromium');
  });
});

import { repairPrompt, SYSTEM_PROMPT } from '../src/compiler/prompt.js';
describe('help for the most common locator mistake', () => {
  it('tells the AI how to fix a strict mode violation', () => {
    const text = repairPrompt('await expect(page.getByText(n)).toBeVisible();', 'Error: strict mode violation: getByText resolved to 2 elements');
    expect(text).toContain('exact: true');
    expect(repairPrompt('x', 'Timeout waiting for locator')).not.toContain('exact: true');
    expect(SYSTEM_PROMPT).toContain('{ exact: true }');
  });
});

describe('recording noise', () => {
  it('drops keyboard scrolling and repeated identical lines', () => {
    const noisy = `test('t', async ({ page }) => {
  await page.goto('https://x.test/');
  await page.getByRole('button', { name: 'Go' }).click();
  await page.getByRole('button', { name: 'Go' }).click();
  await page.locator('body').press('ArrowDown');
  await page.locator('body').press('ArrowDown');
  await page.locator('body').press('ArrowUp');
  await page.getByRole('textbox', { name: 'A' }).press('Enter');
});`;
    const steps = extractRecordedSteps(noisy, 'https://x.test');
    expect(steps).not.toContain('Arrow');
    expect(steps.match(/name: 'Go'/g)).toHaveLength(1);
    expect(steps).toContain("press('Enter')");
  });
});
