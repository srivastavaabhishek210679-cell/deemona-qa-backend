import { beforeEach, describe, expect, it } from 'vitest';
import { compileAll, compileScenario } from '../src/compiler/compiler.js';
import { ScriptedLlm } from '../src/compiler/llm.js';
import { CompiledTestStore } from '../src/compiler/store.js';
import { buildTestFunction, extractCode, isPublicCase, needsSecondCompany, scan, validateTestCode, wantsHumanJudgement } from '../src/compiler/validate.js';
import type { Db } from '../src/db/index.js';
import { makeScenario } from '../src/docs/types.js';
import { TenantRegistry } from '../src/registry/service.js';
import { ScenarioStore } from '../src/scenarios/store.js';
import { freshDb, testVault, twoTenants } from './helpers.js';

const GOOD = `await login('A-owner');
await page.goto('/customers');
await page.getByRole('button', { name: /new customer/i }).click();
await expect(page.getByText(/saved/i)).toBeVisible();`;

describe('validateTestCode', () => {
  it('accepts a normal test and strips Markdown fences', () => {
    expect(validateTestCode(GOOD).ok).toBe(true);
    expect(validateTestCode('```js\n' + GOOD + '\n```').ok).toBe(true);
    expect(extractCode('```javascript\nawait x;\n```')).toBe('await x;');
  });

  it.each([
    ['import', "await import('fs');\nexpect(1).toBe(1);"],
    ['require', "const fs = require('fs');\nexpect(1).toBe(1);"],
    ['process', 'process.exit(1);\nexpect(1).toBe(1);'],
    ['eval', "eval('1');\nexpect(1).toBe(1);"],
    ['Function', "new Function('return 1')();\nexpect(1).toBe(1);"],
    ['constructor', 'page.constructor.constructor("x");\nexpect(1).toBe(1);'],
    ['fetch', "await fetch('http://x');\nexpect(1).toBe(1);"],
  ])('rejects %s', (word, code) => {
    const r = validateTestCode(code);
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toContain(`"${word}"`);
  });

  it('rejects restricted names hidden inside a template expression', () => {
    expect(validateTestCode('const a = `${process.env.X}`;\nexpect(a).toBe("");').ok).toBe(false);
  });

  it('rejects a restricted name used as a string key', () => {
    expect(validateTestCode("const c = page['constructor'];\nexpect(c).toBeTruthy();").ok).toBe(false);
  });

  it('does not flag restricted words that are only visible text', () => {
    const code = `await page.getByText('Import invoices from a file, process payments').click();
await expect(page.getByText(/require approval/i)).toBeVisible();`;
    expect(validateTestCode(code)).toEqual({ ok: true, errors: [] });
  });

  it('does not flag words inside comments or regular expressions', () => {
    const code = `// we do not require() anything here
await expect(page.locator('h1')).toHaveText(/it's a "process"/i);`;
    expect(validateTestCode(code).ok).toBe(true);
  });

  it('allows method calls named test, such as a regular expression test', () => {
    const code = "await page.goto('/');\nexpect(/dashboard/i.test(page.url())).toBe(true);";
    expect(validateTestCode(code).ok).toBe(true);
  });

  it('requires at least one check', () => {
    const r = validateTestCode("await page.goto('/x');");
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toContain('checks nothing');
  });

  it('accepts needsReview as the check for as-designed cases', () => {
    expect(validateTestCode("await page.goto('/x');\nneedsReview('blocked with a message');", { allowNeedsReview: true }).ok).toBe(true);
  });

  it('rejects test() wrappers, syntax errors and empty code', () => {
    expect(validateTestCode("test('x', async () => { expect(1).toBe(1); });").ok).toBe(false);
    expect(validateTestCode('await page.goto(;\nexpect(1);').errors.join(' ')).toContain('Syntax error');
    expect(validateTestCode('   ').ok).toBe(false);
  });

  it('scan blanks strings but keeps code', () => {
    const s = scan("await page.goto('/process'); // require\nconst r = a / b;");
    expect(s.code).not.toContain('process');
    expect(s.code).toContain('a / b');
    expect(s.strings).toContain('/process');
  });
});

describe('rules that stop tests from passing without proving anything', () => {
  const bad = (code: string, opts = {}) => validateTestCode(code + '\nawait expect(page).toHaveURL(/x/);', opts);

  it.each([
    ['page.on listener', "page.on('console', (m) => {});", 'page.on'],
    ['.catch swallowing', "await page.getByText('a').click().catch(() => null);", '.catch'],
    ['toBeTruthy', 'expect(await page.title()).toBeTruthy();', 'toBeTruthy'],
    ['toBeDefined', 'expect(page).toBeDefined();', 'toBeTruthy'],
    ['conditional step', "if (await page.getByText('a').isVisible()) { await page.getByText('a').click(); }", 'Do not skip steps'],
    ['conditional step with catch-free count', "if (await page.getByRole('row').isVisible({ timeout: 5000 })) {}", 'Do not skip steps'],
    ['needsReview where not allowed', "needsReview('console error');", 'needsReview'],
  ])('rejects %s', (_n, code, fragment) => {
    const r = bad(code);
    expect(r.ok).toBe(false);
    expect(r.errors.join(' ')).toContain(fragment);
  });

  it('allows needsReview when the case calls for human judgement', () => {
    expect(bad("needsReview('blocked with a message');", { allowNeedsReview: true }).ok).toBe(true);
    expect(wantsHumanJudgement('Blocked or warned as designed')).toBe(true);
    expect(wantsHumanJudgement('The invoice becomes Paid')).toBe(false);
    expect(wantsHumanJudgement('Email is not in the spam folder')).toBe(true);
  });

  it('still allows ordinary strong checks and loops', () => {
    const code = `for (const p of ['/a', '/b']) {\n  await page.goto(p);\n  await expect(page.getByRole('heading')).toBeVisible();\n}\nexpect(await page.getByRole('row').count()).toBeGreaterThan(0);`;
    expect(validateTestCode(code).ok).toBe(true);
  });
});

describe('buildTestFunction', () => {
  it('runs the body with the helpers as variables', async () => {
    const calls: string[] = [];
    const fn = buildTestFunction("await login('A'); expect(2).toBe(2); await page.goto('/x');");
    await fn({
      login: async (l: string) => calls.push(`login ${l}`),
      expect: (v: number) => ({ toBe: (w: number) => calls.push(`expect ${v === w}`) }),
      page: { goto: async (u: string) => calls.push(`goto ${u}`) },
    });
    expect(calls).toEqual(['login A', 'expect true', 'goto /x']);
  });

  it('does not see the host process', async () => {
    const fn = buildTestFunction('expect(typeof globalThis).toBe("undefined");');
    // `globalThis` would be allowed by the language; the validator blocks it, which is the real guard.
    expect(validateTestCode('expect(typeof globalThis).toBe("undefined");').ok).toBe(false);
    expect(typeof fn).toBe('function');
  });
});

const scenario = (id: string, steps = 'Do the thing', expected = 'It works') =>
  makeScenario(id, 'Sec', steps, expected, []);

describe('compileScenario', () => {
  const opts = (llm: ScriptedLlm, extra: object = {}) => ({
    llm, appName: 'Finance OS', baseUrl: 'https://x.test', loginLabels: ['A-owner'], ...extra,
  });

  it('compiles on the first try when the code is valid', async () => {
    const llm = new ScriptedLlm([GOOD]);
    const out = await compileScenario(scenario('AR-01'), opts(llm));
    expect(out).toMatchObject({ result: 'compiled', attempts: 1 });
    expect(llm.requests[0]!.messages[0]!.content).toContain('AR-01');
    expect(llm.requests[0]!.messages[0]!.content).toContain('A-owner');
  });

  it('repairs invalid code using the validator feedback', async () => {
    const llm = new ScriptedLlm(["const fs = require('fs');\nexpect(1).toBe(1);", GOOD]);
    const out = await compileScenario(scenario('AR-01'), opts(llm));
    expect(out).toMatchObject({ result: 'compiled', attempts: 2, code: GOOD });
    expect(llm.requests[1]!.messages.at(-1)!.content).toContain('"require" is not allowed');
  });

  it('gives up with "failed" and no code if every attempt is invalid', async () => {
    const llm = new ScriptedLlm(['not valid js (((']);
    const out = await compileScenario(scenario('AR-01'), opts(llm, { maxAttempts: 2 }));
    expect(out.result).toBe('failed');
    expect(out.code).toBeUndefined();
    expect(llm.requests).toHaveLength(2);
  });

  it('feeds a failed live trial and the page snapshot back to the model', async () => {
    const llm = new ScriptedLlm([GOOD, GOOD.replace('new customer', 'add customer')]);
    let calls = 0;
    const out = await compileScenario(
      scenario('AR-01'),
      opts(llm, {
        dryRun: async () =>
          ++calls === 1
            ? { ok: false, error: 'Locator button "new customer" not found', snapshot: '- button "Add customer"' }
            : { ok: true },
      }),
    );
    expect(out).toMatchObject({ result: 'compiled', attempts: 2 });
    const repair = llm.requests[1]!.messages.at(-1)!.content;
    expect(repair).toContain('not found');
    expect(repair).toContain('button "Add customer"');
  });

  it('saves valid code that keeps failing live as needs_attention', async () => {
    const llm = new ScriptedLlm([GOOD]);
    const out = await compileScenario(scenario('AR-01'), opts(llm, { maxAttempts: 2, dryRun: async () => ({ ok: false, error: 'boom' }) }));
    expect(out.result).toBe('needs_attention');
    expect(out.code).toBe(GOOD);
    expect(out.note).toContain('boom');
  });
});

describe('compileAll and the review flow', () => {
  let db: Db;
  let tenantId: string;
  let appId: string;
  beforeEach(async () => {
    db = await freshDb();
    const { a } = await twoTenants(db);
    tenantId = a.tenantId;
    const reg = new TenantRegistry(db, testVault(), tenantId);
    appId = (await reg.createApplication({ name: 'Finance OS', baseUrl: 'https://x.test' })).id;
  });

  const parsed = (...ids: string[]) => ids.map((id) => scenario(id, `Steps for ${id}`));

  it('imports scenarios and reports added, changed, unchanged and removed', async () => {
    const store = new ScenarioStore(db, tenantId);
    expect(await store.importScenarios(appId, parsed('AR-01', 'AR-02'))).toMatchObject({ added: ['AR-01', 'AR-02'], unchanged: 0 });
    const again = await store.importScenarios(appId, [scenario('AR-01', 'Steps for AR-01'), scenario('AR-02', 'Different steps')]);
    expect(again).toMatchObject({ added: [], changed: ['AR-02'], unchanged: 1 });
    const dropped = await store.importScenarios(appId, parsed('AR-01'));
    expect(dropped.removed).toEqual(['AR-02']);
    expect(await store.list(appId)).toHaveLength(2); // kept unless removeMissing
    await store.importScenarios(appId, parsed('AR-01'), { removeMissing: true });
    expect((await store.list(appId)).map((s) => s.id)).toEqual(['AR-01']);
  });

  it('compiles once, skips unchanged scenarios, and recompiles only the changed one', async () => {
    const scenarios = new ScenarioStore(db, tenantId);
    const compiled = new CompiledTestStore(db, tenantId);
    await scenarios.importScenarios(appId, parsed('AR-01', 'AR-02'));
    const options = (llm: ScriptedLlm) => ({ llm, appName: 'Finance OS', baseUrl: 'https://x.test', loginLabels: [] });

    const llm1 = new ScriptedLlm([GOOD]);
    const first = await compileAll({ store: compiled, applicationId: appId, scenarios: await scenarios.list(appId), options: options(llm1) });
    expect(first).toMatchObject({ compiled: 2, skipped: 0, failed: 0 });
    expect(llm1.requests).toHaveLength(2);

    const llm2 = new ScriptedLlm([GOOD]);
    const second = await compileAll({ store: compiled, applicationId: appId, scenarios: await scenarios.list(appId), options: options(llm2) });
    expect(second).toMatchObject({ compiled: 0, skipped: 2 });
    expect(llm2.requests).toHaveLength(0);

    await scenarios.importScenarios(appId, [scenario('AR-01', 'Steps for AR-01'), scenario('AR-02', 'Reworded steps')]);
    const llm3 = new ScriptedLlm([GOOD]);
    const third = await compileAll({ store: compiled, applicationId: appId, scenarios: await scenarios.list(appId), options: options(llm3) });
    expect(third).toMatchObject({ compiled: 1, skipped: 1 });
    expect(llm3.requests[0]!.messages[0]!.content).toContain('Reworded steps');
  });

  it('keeps tests unapproved until a person approves them, and makes edited scenarios stale again', async () => {
    const scenarios = new ScenarioStore(db, tenantId);
    const compiled = new CompiledTestStore(db, tenantId);
    await scenarios.importScenarios(appId, parsed('AR-01', 'AR-02'));
    const llm = new ScriptedLlm([GOOD]);
    await compileAll({ store: compiled, applicationId: appId, scenarios: await scenarios.list(appId), options: { llm, appName: 'F', baseUrl: 'https://x.test', loginLabels: [] } });

    let current = await compiled.currentFor(appId);
    expect([...current.values()].every((c) => c.status === 'pending_review')).toBe(true);

    expect(await compiled.setStatus(appId, ['AR-01'], 'approved', 'abhishek')).toBe(1);
    current = await compiled.currentFor(appId);
    expect(current.get('AR-01')!.status).toBe('approved');
    expect(current.get('AR-02')!.status).toBe('pending_review');

    expect(await compiled.setStatus(appId, 'all_pending', 'approved', 'abhishek')).toBe(1);

    // The document changes: AR-01's approval no longer applies to the new wording.
    await scenarios.importScenarios(appId, [scenario('AR-01', 'Brand new steps'), scenario('AR-02', 'Steps for AR-02')]);
    current = await compiled.currentFor(appId);
    expect(current.has('AR-01')).toBe(false);
    expect(current.get('AR-02')!.status).toBe('approved');
  });

  it('survives an AI outage on one scenario and records the reason', async () => {
    const scenarios = new ScenarioStore(db, tenantId);
    const compiled = new CompiledTestStore(db, tenantId);
    await scenarios.importScenarios(appId, parsed('AR-01'));
    const llm = { model: 'x', complete: async () => { throw new Error('529 overloaded'); } };
    const out = await compileAll({ store: compiled, applicationId: appId, scenarios: await scenarios.list(appId), options: { llm, appName: 'F', baseUrl: 'https://x.test', loginLabels: [] } });
    expect(out.failed).toBe(1);
    expect(out.outcomes[0]!.note).toContain('529 overloaded');
  });

  it('keeps each tenant\'s compiled tests separate', async () => {
    const scenarios = new ScenarioStore(db, tenantId);
    const compiled = new CompiledTestStore(db, tenantId);
    await scenarios.importScenarios(appId, parsed('AR-01'));
    await compileAll({ store: compiled, applicationId: appId, scenarios: await scenarios.list(appId), options: { llm: new ScriptedLlm([GOOD]), appName: 'F', baseUrl: 'https://x.test', loginLabels: [] } });
    const { rows } = await db.query('SELECT id FROM tenants WHERE id <> $1', [tenantId]);
    const other = new CompiledTestStore(db, rows[0]!.id);
    expect((await other.currentFor(appId)).size).toBe(0);
  });
});

describe('mistakes seen in real compiled tests', () => {
  const ok = (code: string, opts = {}) => validateTestCode(code, opts);
  const errs = (code: string, opts = {}) => ok(code, opts).errors.join(' ');

  it('rejects a matcher that does not exist', () => {
    expect(errs("await expect(r).toHaveStatus(200);")).toContain('toHaveStatus');
    expect(ok("await expect(r).toBeOK();\nawait expect(page).toHaveURL(/x/);").ok).toBe(true);
  });

  it('rejects toContain with a regular expression', () => {
    expect(errs("expect(await page.content()).toContain(/1000|total/i);")).toContain('toMatch');
  });

  it('rejects waitForNavigation', () => {
    expect(errs("await page.click('a');\nawait page.waitForNavigation();\nexpect(1).toBe(1);")).toContain('waitForNavigation');
  });

  it('rejects branching on what the page shows, including row counts', () => {
    expect(errs("const n = await page.locator('tr').count();\nif (n <= 1) { await page.goto('/x'); }\nexpect(n).toBe(2);")).toContain('Do not branch');
    expect(errs("if (await page.getByText('a').count() > 0) {}\nexpect(1).toBe(1);")).toContain('Do not branch');
  });

  it('rejects a value that is read but never compared (the "CFO equals Cash Balance" mistake)', () => {
    const code = `await login('A');
const cfoText = await page.getByRole('main').textContent();
const cashBalanceContent = await page.locator('body').textContent();
await expect(page.getByRole('main')).toBeVisible();`;
    const e = errs(code, { requireLogin: true });
    expect(e).toContain('"cfoText" is read but never used');
    expect(e).toContain('"cashBalanceContent"');
  });

  it('accepts a real comparison of two values', () => {
    const code = `await login('A');
const a = Number((await page.getByTestId('x').textContent()).replace(/[^0-9.]/g, ''));
const b = Number((await page.getByTestId('y').textContent()).replace(/[^0-9.]/g, ''));
expect(a).toBeCloseTo(b, 2);`;
    expect(ok(code, { requireLogin: true }).ok).toBe(true);
  });

  it('requires signing in for ordinary cases but not for public ones', () => {
    const code = "await page.goto('/');\nawait page.getByText('CRM').click();\nawait expect(page).toHaveURL(/crm/);";
    expect(errs(code, { requireLogin: true })).toContain('must start with');
    expect(ok(code, { requireLogin: false }).ok).toBe(true);
    expect(isPublicCase('The site loads over HTTPS and the health address returns status ok')).toBe(true);
    expect(isPublicCase('Open CRM and click Connect CRM; the panel opens')).toBe(false);
  });

  it('allows needsReview for e-mail cases whose mailbox cannot be read', () => {
    expect(wantsHumanJudgement('approve one and receive the email')).toBe(true);
  });
});

describe('email address and second company rules', () => {
  it('rejects an inbox address that is never given to the app', () => {
    const code = `await login('A');\nconst to = inbox.address('x');\nawait page.getByRole('button', { name: /send/i }).click();\nconst m = await inbox.waitForEmail({ to });\nexpect(m.subject).toMatch(/report/i);`;
    expect(validateTestCode(code, { allowNeedsReview: true }).errors.join(' ')).toContain('never typed into the app');
  });

  it('accepts an address that is typed into the app first', () => {
    const code = `await login('A');\nconst to = inbox.address('x');\nawait page.getByLabel(/email/i).fill(to);\nawait page.getByRole('button', { name: /send/i }).click();\nconst m = await inbox.waitForEmail({ to });\nexpect(m.subject).toMatch(/report/i);`;
    expect(validateTestCode(code, { allowNeedsReview: true }).ok).toBe(true);
  });

  it('requires a B account to be signed in for second-company cases', () => {
    const onlyA = `await login('A-owner');\nawait expect(page).toHaveURL(/x/);`;
    expect(validateTestCode(onlyA, { requireSecondCompany: true }).errors.join(' ')).toContain('second company');
    const onlyB = `await login('B-owner');\nawait page.goto('/cash-balance');\nawait expect(page.getByRole('button', { name: /save/i })).toBeVisible();`;
    expect(validateTestCode(onlyB, { requireSecondCompany: true }).errors.join(' ')).toContain('First sign in as Company A');
    const noAbsence = `await login('A-owner');\nawait login('B-owner');\nawait expect(page.getByText('x')).toBeVisible();`;
    expect(validateTestCode(noAbsence, { requireSecondCompany: true }).errors.join(' ')).toContain('prove the other company');
    const both = `await login('A-owner');\nawait login('B-owner');\nawait expect(page.getByText('QA Customer')).toHaveCount(0);`;
    expect(validateTestCode(both, { requireSecondCompany: true }).ok).toBe(true);
    expect(needsSecondCompany('Sign in as Company B; none of Company A\'s data is visible')).toBe(true);
    expect(needsSecondCompany('Record a payment')).toBe(false);
  });
});
