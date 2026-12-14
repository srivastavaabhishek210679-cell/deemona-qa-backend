import { existsSync } from 'node:fs';
import { chromium, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alternatives, installHealing, looseName, type Heal } from '../src/runner/heal.js';

const linuxChrome = ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);
const bundled = existsSync(chromium.executablePath()) ? chromium.executablePath() : undefined;
const chromePath = process.env.QA_CHROME_PATH || bundled || linuxChrome;
const noSandbox = process.platform === 'linux' && (process.getuid?.() === 0 || !!process.env.QA_NO_SANDBOX);

describe('looseName', () => {
  it('ignores case, plurals and extra words between', () => {
    const r = looseName('Create invoice')!;
    expect(r.test('Create new invoice')).toBe(true);
    expect(r.test('CREATE INVOICE')).toBe(true);
    expect(r.test('Delete invoice')).toBe(false);
    expect(looseName('Customers')!.test('Customer list')).toBe(true);
    expect(looseName(undefined)).toBeUndefined();
    expect(looseName(/save/)!.flags).toContain('i');
  });
  it('offers no alternatives for selectors it cannot reason about', () => {
    expect(alternatives({ kind: 'role', args: ['button'], mods: [] })).toEqual([]);
  });
  it('tries other roles for a link or a field', () => {
    const d = alternatives({ kind: 'role', args: ['button', { name: 'Customers' }], mods: [] }).map((c) => c.desc);
    expect(d.some((x) => x.startsWith("getByRole(\"link\""))).toBe(true);
    const f = alternatives({ kind: 'role', args: ['textbox', { name: 'Email' }], mods: [] }).map((c) => c.desc);
    expect(f.some((x) => x.startsWith('getByLabel('))).toBe(true);
  });
});

const maybe = chromePath ? describe : describe.skip;
maybe('healing in a real page', () => {
  let browser: Awaited<ReturnType<typeof chromium.launch>>;
  let page: Page;
  let heals: Heal[];
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: chromePath, args: noSandbox ? ['--no-sandbox'] : [] });
  });
  afterAll(async () => { await browser?.close(); });
  const setup = async (html: string) => {
    page = await browser.newPage();
    heals = [];
    installHealing(page, (h) => heals.push(h), { presentWaitMs: 300 });
    await page.setContent(html);
  };

  it('uses a renamed button, and says so', async () => {
    await setup('<button onclick="document.title=\'clicked\'">Create new invoice</button>');
    await page.getByRole('button', { name: 'Create invoice' }).click();
    expect(await page.title()).toBe('clicked');
    expect(heals).toHaveLength(1);
    expect(heals[0]).toMatchObject({ action: 'click', original: expect.stringContaining('Create invoice') });
    expect(heals[0]!.used).toContain('getByRole');
  });

  it('uses a link where the test expected a button', async () => {
    await setup('<a href="#x" onclick="document.title=\'went\'">Customers</a>');
    await page.getByRole('button', { name: 'Customers' }).click();
    expect(await page.title()).toBe('went');
    expect(heals[0]!.used).toContain('"link"');
  });

  it('fills a field whose label changed to a placeholder', async () => {
    await setup('<input placeholder="Customer name">');
    await page.getByLabel('Customer name').fill('Acme');
    expect(await page.getByPlaceholder('Customer name').inputValue()).toBe('Acme');
    expect(heals).toHaveLength(1);
  });

  it('keeps working through first() and nth()', async () => {
    await setup('<button>Save changes</button><button>Save changes</button>');
    await page.getByRole('button', { name: 'Save record' }).first().click().catch(() => undefined);
    // "Save record" is not close enough to "Save changes": nothing healed, and it fails as it did before.
    expect(heals).toHaveLength(0);
    await page.getByRole('button', { name: 'Save changes' }).last().click();
    expect(heals).toHaveLength(0);
  });

  it('does not guess when two elements are equally close', async () => {
    await setup('<button>Create new invoice</button><button>Create recurring invoice</button>');
    await expect(page.getByRole('button', { name: 'Create invoice' }).click({ timeout: 800 })).rejects.toThrow();
    expect(heals).toHaveLength(0);
  });

  it('never heals a check, and leaves an unmatched action to fail normally', async () => {
    await setup('<p>Totals</p>');
    await expect(page.getByText('Invoices').click({ timeout: 800 })).rejects.toThrow(/Timeout|waiting/);
    expect(heals).toHaveLength(0);
    const { expect: pwExpect } = await import('@playwright/test');
    await expect(pwExpect(page.getByRole('heading', { name: 'Totals' })).toBeVisible({ timeout: 500 })).rejects.toThrow();
    await pwExpect(page.getByText('Totals')).toBeVisible();
  });
});
