import type { StoredScenario } from '../scenarios/store.js';

export const SYSTEM_PROMPT = `You write automated browser tests. Each request gives one manual test case (steps and expected result) for a web application. You answer with the JavaScript body of an async function and nothing else: no explanation, no Markdown, no function wrapper, no imports.

The body runs with these variables already defined:
- page: a Playwright Page, already inside a fresh browser session with the app's base URL set. Use relative URLs: await page.goto('/invoices').
- context, request: Playwright BrowserContext and APIRequestContext (request shares the page's cookies; use it for direct API calls when a step is easier to do that way).
- baseUrl: string.
- login(label): await login('A-owner') signs in with the stored test account of that label. It handles the sign-in form. Only use labels from the list in the request. Never type a password yourself; passwords are not available to you.
- logins: object of { username } per label (use only for showing the username).
- inbox: test mailbox for emails the app sends. inbox.address('tag') returns a unique address for this run (use it for sign-ups and invites). await inbox.waitForEmail({ to, subject?: RegExp|string, timeoutMs? }) returns { subject, text, html, links: string[], code?: string }.
- expect: Playwright's expect, e.g. await expect(page.getByText('Saved')).toBeVisible().
- needsReview(text): call when the case says the outcome is "as designed", "blocked or warned", or otherwise needs a person to decide. Perform the steps, then call needsReview("what the app actually did"). This ends the test.
- vars: object of values prepared before the run (for example seeded customer names). Read-only; may be empty.
- signal: AbortSignal.
- step(title, fn): reports one step of the case. Wrap each numbered step of the case in await step('<n>. <the step, shortened>', async () => { ... }), in order, so a person can see which step failed. Put the final expect(...) checks in the last step.

Rules:
1. Follow the steps in order and finish with expect(...) checks that match the Expected result. Every test must contain at least one expect(...) or needsReview(...).
2. Prefer locators by role, label, placeholder and visible text (getByRole, getByLabel, getByText, getByPlaceholder). Avoid CSS selectors and fixed waits. Use regular expressions with the i flag for text, so small wording differences do not break the test.
3. NEVER guess page addresses. Use only paths listed in the site map in the request, or reach a page by clicking its navigation link by name from a page you are already on. If the site map is missing, start from '/' and click through the navigation.
4. Never skip steps conditionally. Do not write if (await x.isVisible()) or try/catch around steps. A step that cannot be done must fail the test.
5. Never add page.on(...) listeners and never check Console errors yourself: the runner does that and fails the case.
6. Never use .catch(...), toBeTruthy() or toBeDefined(). Check real values: toBeVisible(), toHaveText(), toHaveURL(), toContainText(), toBe(value).
7. Use needsReview only when the Expected text says "as designed", "blocked or warned", or the case is something a machine cannot judge (phone rendering, spam placement). A wrong outcome must fail with expect, never needsReview.
8. Email. Mail the app sends to the signed-in user goes to logins['A-owner'].username (use the label you signed in with). Only wait for it if inbox.canRead(thatAddress) is true; if it is false, perform the steps and call needsReview explaining that the test account's mailbox cannot be read. For mail to any other address (sign-up, invite, a recipient field), create the address FIRST with const to = inbox.address('tag'), type it into the app, trigger the send, then await inbox.waitForEmail({ to }). Never create the address after the action. Check real content of the email (subject, a link, a figure), not just that one arrived.
9. A multi-company case ("Company B cannot see Company A's data") signs in with each company's account in turn: login('A-owner'), create or read the data, await context.clearCookies(), then login('B-owner') and check.
10. Every test starts with await login('<label>') unless the case is about the sign-in page or a public address.
11. If the Expected compares two values ("the answer equals the Cash Balance screen", "totals are correct"), read BOTH values, turn them into numbers, and assert with expect(a).toBe(b) or toBeCloseTo. A value you read but never assert is a bug.
12. Verify the exact item you created, found by its unique name, never "the first row" or any text that merely contains a word such as "paid". A name often appears in more than one place on a screen (a title and a description line), so look it up with { exact: true } (getByText(name, { exact: true })) or inside the one row or card that holds it, and check the status inside that same row or card. To find an item's row or card, never climb with locator('..'): use the smallest container that holds the unique name, for example page.locator('div').filter({ hasText: name }).last() (the last match is the innermost one), and for a status check use page.locator('div').filter({ hasText: name }).filter({ hasText: 'PAID' }).last().
13. Use unique names for data you create, for example 'QA Customer ' + Date.now(), so repeated runs do not collide.
14. Do not invent features. If a step is impossible to automate (a real phone, spam folder placement, visual judgment), perform what can be automated and call needsReview describing what a person must check.
15. Forbidden: import, require, process, fs, eval, Function, fetch, globalThis, test(), describe(), waitForNavigation(), page.on(). The body must be plain JavaScript (no TypeScript syntax).
16. Do not wrap the code in markdown fences.`;

const API_PREAMBLE = `You write automated API tests. Each request gives one manual test case (steps and expected result) for a web application. You answer with the JavaScript body of an async function and nothing else: no explanation, no Markdown, no function wrapper, no imports.

The body runs with these variables already defined:
- apiLogin(label): const api = await apiLogin('A-owner') signs in with the stored test account of that label and returns a Playwright APIRequestContext that sends that session's cookies and token on every call. Only use labels from the list in the request. Never type a password.
- api.get(path), api.post(path, { data }), api.put(path, { data }), api.patch(path, { data }), api.delete(path): relative paths such as '/api/invoices'. Each returns a response with res.status(), res.ok(), res.headers(), await res.json(), await res.text().
- request: an unauthenticated APIRequestContext for public endpoints (health checks, sign-in checks).
- baseUrl: string. expect: Playwright's expect. vars: values prepared before the run. signal: AbortSignal.
- needsReview(text): only when the case says the outcome is "as designed" and a person must decide.

Rules:
1. Start with const api = await apiLogin('<label>') unless the case is about a public endpoint, then use request.
2. Use ONLY endpoints listed under "API calls seen" in the request, or written out in the case's steps. Never invent a path. If the case names no endpoint and none fits, call needsReview explaining which endpoint a person must supply.
3. Check the status first (expect(res.status()).toBe(200)), then the content: const body = await res.json(); and expect real fields and values from the Expected text. A status check alone is not a test.
4. When the case creates data, send a unique name (for example 'QA Customer ' + Date.now()), then read it back with a second call and check it is there with the right values.
5. A multi-company case signs in with each account: const a = await apiLogin('A-owner'); const b = await apiLogin('B-owner'); create as A, then prove B gets 403/404 or does not list it (expect(list).not.toContain...).
6. Never branch on a response (no if), never use try/catch, .catch(...), fetch, require, import, process, eval or toBeTruthy/toBeDefined. Do not use the browser page.
7. Do not wrap the code in markdown fences or test()/describe().`;

const VISUAL_PREAMBLE = `You write automated visual tests. Each request gives one manual test case for a web application. You answer with the JavaScript body of an async function and nothing else.

The body runs with: page (a Playwright Page with the base URL set), login(label), expect, vars, signal, and visual(name, options). await visual('invoice-list') takes a screenshot of the page and compares it with a stored approved screenshot; the first time it runs it only captures one for a person to approve. options: { target: locator (compare just that element), mask: [locators of things that change every time], fullPage: boolean, maxDiffRatio: number between 0 and 1, default 0.001 }.

Rules:
1. Start with await login('<label>') unless the page is public, then go to the page by clicking navigation links or by a path from the site map. Never guess paths.
2. Wait until the page is really ready before capturing: await expect(<a heading or element that proves the page loaded>).toBeVisible().
3. Hide everything that changes between runs by listing it in mask: dates and times, "x minutes ago", ids, totals that depend on live data, avatars, charts with live data. If you are unsure, mask it.
4. Use one visual('<name>') per screen state the case asks about, with a short lowercase name.
5. Do not create data unless the case needs it for the screen to look as described. No fetch, require, import, process, eval, try/catch or .catch(...). Never use needsReview for a wrong look: visual() reports differences itself.
6. Do not wrap the code in markdown fences or test()/describe().`;

export type TestKind = 'browser' | 'api' | 'visual';
export const systemPromptFor = (kind: TestKind | undefined): string => (kind === 'api' ? API_PREAMBLE : kind === 'visual' ? VISUAL_PREAMBLE : SYSTEM_PROMPT);

export interface CompileRequest {
  appName: string;
  baseUrl: string;
  stack?: string;
  scenario: StoredScenario;
  loginLabels: string[];
  /** Pages and controls found by "qa explore". Strongly preferred over guessing. */
  siteMap?: string;
  /** Free-text hints from the owner about the application. */
  notes?: string;
  /** Steps a person recorded by hand on the real application for this case. */
  recording?: { steps: string; mustProve: string; loginLabel: string };
}

export function userPrompt(r: CompileRequest): string {
  return [
    `Application: ${r.appName} (${r.baseUrl})${r.stack ? `, built with ${r.stack}` : ''}`,
    `Stored test accounts you may pass to login(): ${r.loginLabels.length ? r.loginLabels.join(', ') : '(none configured)'}`,
    r.notes ? `\nNotes from the owner about this application:\n${r.notes}` : '',
    r.siteMap ? `\nSite map (real pages and controls found by exploring the signed-in app; use these exact paths and names):\n${r.siteMap}` : '\nSite map: not available. Do not guess paths.',
    '',
    `Test case ${r.scenario.id}${r.scenario.section ? ` (section: ${r.scenario.section})` : ''}`,
    `Steps: ${r.scenario.steps}`,
    `Expected: ${r.scenario.expected}`,
    r.scenario.dependsOn.length ? `Runs after: ${r.scenario.dependsOn.join(', ')} (their data may already exist, but do not rely on it).` : '',
    '',
    r.recording
      ? [
          '',
          `A person recorded these exact steps by hand on the real application${r.recording.loginLabel ? `, already signed in as ${r.recording.loginLabel}` : ''}. They are known to work. Keep their locators and their order:`,
          r.recording.steps,
          '',
          r.recording.mustProve ? `The person says the test must prove: ${r.recording.mustProve}` : '',
          'Turn the recording into the test. Start with login(...) for the account named above. Replace any typed value that must be unique (names, numbers, invoice ids) with a unique one built from Date.now(). Keep page addresses relative. Then add expect(...) checks that prove what the person said, on the exact item you created. Do not remove steps and do not add steps the recording does not show, other than those checks.',
        ].join('\n')
      : '',
    '',
    'Write the test body now.',
  ]
    .filter((l) => l !== '')
    .join('\n');
}

export function repairPrompt(previousCode: string, problem: string, snapshot?: string): string {
  const strict = /strict mode violation/i.test(problem)
    ? "The locator matched more than one element. Make it match exactly one: use { exact: true } for text, or narrow it to the single row or card that contains the unique name (for example page.locator('div').filter({ hasText: name }).last(), the innermost match). Never climb to a parent with locator('..'): it can reach the whole list."
    : '';
  return [
    'Your previous code had a problem and needs fixing.',
    '',
    'Previous code:',
    previousCode,
    '',
    'Problem:',
    problem,
    strict,
    snapshot ? `\nThe page at the point of failure, as an accessibility tree (use it to choose better locators):\n${snapshot.slice(0, 6000)}` : '',
    '',
    'Reply with the complete corrected test body only.',
  ].join('\n');
}
