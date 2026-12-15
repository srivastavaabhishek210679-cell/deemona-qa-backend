import { deviceOptions, HIDE_WEBDRIVER_JS, launchBrowser, ordinaryContextOptions, type BrowserName, type DeviceName } from './stealth.js';
import { mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  chromium,
  request as pwRequest,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type Page,
  expect as pwExpect,
} from '@playwright/test';
import type { EvidenceItem, ExecResult, Executor, ScenarioSpec, StepResult } from '../orchestrator/orchestrator.js';
import type { Inbox } from '../inbox/resendInbox.js';
import { MissingInbox } from '../inbox/resendInbox.js';
import type { LoginRecipe, TestLogin } from '../registry/service.js';
import { redact, redactUrl } from './redact.js';
import { healNote, installHealing, type Heal } from './heal.js';
import { compareImages, stableShot, VISUAL_NAME, type VisualOptions, type VisualStore } from './visual.js';

/** Thrown by a compiled test when the case says "as designed" and the outcome needs a human decision. */
export class NeedsReview extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NeedsReview';
  }
}

export interface CompiledTestContext {
  page: Page;
  context: BrowserContext;
  request: APIRequestContext;
  baseUrl: string;
  logins: Record<string, TestLogin>;
  signal: AbortSignal;
  /** Sign in with a stored test account, e.g. await login('A-owner'). */
  login(label: string): Promise<void>;
  inbox: Inbox;
  expect: typeof pwExpect;
  /** Values prepared before the run (seeded data). */
  vars: Record<string, unknown>;
  /** Record what the app did and ask a person to decide (for "as designed" cases). */
  needsReview(observed: string): never;
  /** Sign in as a stored account and get a request context that carries that session, for calling the app's API directly. */
  apiLogin(label: string, opts?: { header?: string; prefix?: string }): Promise<APIRequestContext>;
  /** Compare a screenshot with the approved baseline. The first run only captures one. */
  visual(name: string, opts?: VisualOptions): Promise<void>;
  /** Report one step of the case, e.g. await step('1. Open the sign-in page', async () => { ... }). */
  step<T>(title: string, fn: () => Promise<T>): Promise<T>;
}

export type CompiledTest = (ctx: CompiledTestContext) => Promise<void>;

export interface PlaywrightExecutorOptions {
  baseUrl: string;
  evidenceDir: string;
  resolveTest: (spec: ScenarioSpec) => Promise<CompiledTest>;
  loadLogins: () => Promise<Record<string, TestLogin>>;
  headless?: boolean;
  /** Path to a Chrome/Chromium binary. Leave empty to use Playwright's own browser. */
  chromePath?: string;
  /** Needed when running as root inside a container. */
  noSandbox?: boolean;
  viewport?: { width: number; height: number };
  loginRecipe?: LoginRecipe;
  inbox?: Inbox;
  vars?: Record<string, unknown>;
  /** Per the tester's guide a console error is a failure. Set false to only record it. */
  failOnConsoleErrors?: boolean;
  /** A 5xx response during a scenario is a failure even if its steps passed. 4xx is recorded only. */
  failOnServerErrors?: boolean;
  /** Longest wait, after the steps, for the page to go quiet before judging errors. */
  settleMs?: number;
  /** On failure, also record the page's accessibility tree (used to repair tests during compile trials). */
  captureAriaOnFail?: boolean;
  /** Keep a trace and screenshot for passing cases too (larger, slower). */
  evidenceOnPass?: boolean;
  /** Record a video of each case and keep it when the case does not pass. */
  video?: boolean;
  /** Let actions fall back to a close locator when theirs finds nothing. Every use is reported on the result. */
  heal?: boolean;
  /** Where reference screenshots for visual checks live. Without it, visual() asks for a person to look. */
  visual?: VisualStore;
  /** Which browser engine runs the cases (default Chrome). */
  browser?: BrowserName;
  /** Emulate a phone instead of a desktop window. */
  device?: DeviceName;
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '_');

export class PlaywrightExecutor implements Executor {
  private browser?: Browser;

  constructor(private readonly opts: PlaywrightExecutorOptions) {}

  async start(): Promise<void> {
    if (this.browser) return;
    deviceOptions(this.opts.device, this.opts.browser ?? 'chromium'); // refuses impossible pairs before starting
    this.browser = await launchBrowser({ headless: this.opts.headless, chromePath: this.opts.chromePath, noSandbox: this.opts.noSandbox, browser: this.opts.browser });
  }


  /** Sessions saved after the first sign-in of each test account, reused by later tests in the same run. */
  private readonly sessions = new Map<string, { cookies: Parameters<BrowserContext['addCookies']>[0]; storage: Record<string, string> }>();

  /**
   * Signs in once per account per run and reuses that session afterwards. Many apps limit how often one
   * account may sign in, and signing in again for every test trips that limit. Switching accounts inside
   * one test (login('A') then login('B')) starts from a clean browser so the two never mix.
   */
  /** A first sign-in per account that is under way. Other tests that need the same account wait for it instead of signing in too. */
  private readonly signingIn = new Map<string, Promise<void>>();

  private async loginWithReuse(page: Page, context: BrowserContext, logins: Record<string, TestLogin>, label: string): Promise<void> {
    // With several browsers at once, the first test to need an account signs in and the others wait and reuse
    // that session. Without this every browser would sign in at the same moment and trip the app's sign-in limit.
    while (!this.sessions.has(label) && this.signingIn.has(label)) await this.signingIn.get(label);
    if (this.sessions.has(label)) return this.loginInner(page, context, logins, label);
    const attempt = this.loginInner(page, context, logins, label);
    const tracked: Promise<void> = attempt
      .then(() => undefined, () => undefined)
      .then(() => {
        if (this.signingIn.get(label) === tracked) this.signingIn.delete(label);
      });
    this.signingIn.set(label, tracked);
    await attempt;
  }

  private async loginInner(page: Page, context: BrowserContext, logins: Record<string, TestLogin>, label: string): Promise<void> {
    const recipe = this.opts.loginRecipe ?? {};
    const loginPath = recipe.path ?? '/login';
    const clean = async () => {
      await context.clearCookies();
      await page.goto(loginPath).catch(() => undefined);
      await page.evaluate('try { localStorage.clear(); sessionStorage.clear(); } catch (e) {}').catch(() => undefined);
    };
    await clean();
    let reuseNote = '';
    const saved = this.sessions.get(label);
    if (saved) {
      await context.addCookies(saved.cookies);
      const items = JSON.stringify(saved.storage);
      await page.evaluate(`(() => { const s = ${items}; for (const k of Object.keys(s)) { try { localStorage.setItem(k, s[k]); } catch (e) {} } })()`).catch(() => undefined);
      const seen: string[] = [];
      const onRes = (r: import('@playwright/test').Response) => {
        if (['fetch', 'xhr'].includes(r.request().resourceType())) seen.push(`${r.request().method()} ${redactUrl(r.url())} -> ${r.status()}`);
      };
      page.on('response', onRes);
      await page.goto('/');
      const stillIn = await page.waitForURL((u) => !u.pathname.startsWith(loginPath), { timeout: 10_000 }).then(() => true, () => false);
      page.off('response', onRes);
      if (stillIn) return;
      this.sessions.delete(label); // the saved session no longer works; sign in again below
      reuseNote = ` The saved session from the earlier test was tried first and the app sent us back to the login page. Requests then: ${seen.slice(0, 6).join('; ') || 'none'}. Saved keys: ${Object.keys(saved.storage).join(', ') || 'none'}; saved cookies: ${saved.cookies.length}.`;
      await clean();
    }
    try {
      await signIn(page, logins, label, recipe);
    } catch (e) {
      throw new Error((e as Error).message + reuseNote);
    }
    const state = await context.storageState();
    const origin = new URL(this.opts.baseUrl).origin;
    const entry = state.origins.find((o) => o.origin === origin);
    this.sessions.set(label, {
      cookies: state.cookies,
      storage: Object.fromEntries((entry?.localStorage ?? []).map((i) => [i.name, i.value])),
    });
  }

  async stop(): Promise<void> {
    await this.browser?.close();
    this.browser = undefined;
  }

  private async visualCheck(scenarioId: string, page: Page, name: string, o: VisualOptions): Promise<void> {
    if (!VISUAL_NAME.test(name)) throw new Error(`visual("${name}"): use a short name of letters, digits, spaces, dashes or underscores.`);
    const store = this.opts.visual;
    if (!store) throw new NeedsReview(`Visual check "${name}" was captured, but this run has nowhere to keep reference screenshots.`);
    const shot = await stableShot(page, o);
    const base = await store.baseline(scenarioId, name);
    if (!base) {
      await store.saveCandidate(scenarioId, name, { image: shot });
      throw new NeedsReview(`First capture of "${name}". There is nothing to compare against yet: open this case and approve the screenshot as the baseline.`);
    }
    const allowed = o.maxDiffRatio ?? 0.001;
    const cmp = await compareImages(this.browser!, base, shot);
    if (!cmp.sizeChanged && cmp.ratio <= allowed) {
      await store.clearCandidate(scenarioId, name);
      return;
    }
    await store.saveCandidate(scenarioId, name, { image: shot, diff: cmp.diff, ratio: cmp.ratio });
    throw new Error(
      cmp.sizeChanged
        ? `Visual check "${name}" differs from the approved look: ${cmp.detail}. Open the case to compare and accept or reject the new look.`
        : `Visual check "${name}" differs from the approved look: ${(cmp.ratio * 100).toFixed(2)}% of the pixels changed (up to ${(allowed * 100).toFixed(2)}% is allowed). Open the case to compare and accept or reject the new look.`,
    );
  }

  async execute(spec: ScenarioSpec, signal: AbortSignal): Promise<ExecResult> {
    await this.start();
    const browser = this.browser!;
    const dir = path.join(this.opts.evidenceDir, safeName(spec.id));
    await mkdir(dir, { recursive: true });

    // A fresh context per scenario keeps cookies and storage from leaking between cases.
    const phone = deviceOptions(this.opts.device, this.opts.browser ?? 'chromium');
    const size = phone?.viewport ?? this.opts.viewport ?? { width: 1280, height: 800 };
    const makeContext = async (video: boolean) => browser.newContext({
      ...(await ordinaryContextOptions(browser)),
      viewport: size,
      ...(phone ?? {}),
      baseURL: this.opts.baseUrl,
      ...(video ? { recordVideo: { dir, size } } : {}),
    });
    let context = await makeContext(Boolean(this.opts.video));
    let page: Page;
    let videoNote = '';
    try {
      page = await context.newPage();
    } catch (e) {
      // Recording needs Playwright's ffmpeg. Without it, run the case anyway, just without a video.
      if (!this.opts.video || !/ffmpeg/i.test(String(e))) throw e;
      await context.close().catch(() => undefined);
      context = await makeContext(false);
      page = await context.newPage();
      videoNote = 'No video: this server cannot record video (Playwright\'s ffmpeg is not installed).';
    }
    await context.addInitScript(HIDE_WEBDRIVER_JS);
    await context.tracing.start({ screenshots: true, snapshots: true });
    const heals: Heal[] = [];
    if (this.opts.heal) installHealing(page, (h) => heals.push(h));

    const consoleErrors: string[] = [];
    const failedRequests: string[] = [];
    const serverErrors: string[] = [];
    page.on('console', (m) => {
      // Chrome writes its own "Failed to load resource" line for every 4xx/5xx, including
      // expected ones (wrong password -> 401) and the automatic favicon request. Those are
      // tracked as network evidence below, so only errors raised by the app's code count here.
      // Google Sign-In (FedCM / One Tap) prints this in any browser that has no Google account, which
      // is always true for the test browser. It says nothing about the application.
      const browserEnvironmentNoise = /Provider's accounts list is empty|Not signed in with the identity provider|\[GSI_LOGGER\]|FedCM/i.test(m.text());
      if (m.type() === 'error' && !/^Failed to load resource/i.test(m.text()) && !browserEnvironmentNoise) {
        consoleErrors.push(redact(m.text()));
      }
    });
    page.on('pageerror', (e) => consoleErrors.push(redact(`Uncaught: ${e.message}`)));
    page.on('response', (r) => {
      if (r.status() >= 400) {
        const line = `${r.status()} ${r.request().method()} ${redactUrl(r.url())}`;
        failedRequests.push(line);
        if (r.status() >= 500) serverErrors.push(line);
      }
    });
    page.on('requestfailed', (r) => {
      const reason = r.failure()?.errorText ?? 'failed';
      if (!/aborted/i.test(reason)) failedRequests.push(`FAILED ${r.method()} ${redactUrl(r.url())} (${reason})`);
    });

    const apiContexts: APIRequestContext[] = [];
    const evidence: EvidenceItem[] = [];
    const steps: StepResult[] = [];
    let status: ExecResult['status'] = 'pass';
    let message = '';

    try {
      const test = await this.opts.resolveTest(spec);
      const logins = await this.opts.loadLogins();
      await test({
        page,
        context,
        request: context.request,
        baseUrl: this.opts.baseUrl,
        logins,
        signal,
        login: (label: string) => this.loginWithReuse(page, context, logins, label),
        inbox: this.opts.inbox ?? new MissingInbox(),
        expect: pwExpect,
        vars: this.opts.vars ?? {},
        needsReview: (observed: string): never => {
          throw new NeedsReview(observed);
        },
        apiLogin: async (label, o) => {
          await this.loginWithReuse(page, context, logins, label);
          const token = await findToken(page);
          const api = await pwRequest.newContext({
            baseURL: this.opts.baseUrl,
            storageState: await context.storageState(),
            extraHTTPHeaders: token ? { [o?.header ?? 'Authorization']: `${o?.prefix ?? 'Bearer'} ${token}`.trim() } : {},
          });
          apiContexts.push(api);
          return api;
        },
        visual: (name, o) => this.visualCheck(spec.id, page, name, o ?? {}),
        step: async <T>(title: string, fn: () => Promise<T>): Promise<T> => {
          const s0 = Date.now();
          const entry: StepResult = { title: redact(String(title), 200), status: 'pass', ms: 0 };
          steps.push(entry);
          try {
            const out = await fn();
            entry.ms = Date.now() - s0;
            return out;
          } catch (e) {
            entry.ms = Date.now() - s0;
            entry.status = 'fail';
            if (!(e instanceof NeedsReview)) entry.error = redact(e instanceof Error ? e.message : String(e), 500);
            throw e;
          }
        },
      });
      // Let late requests and scripts finish so the outcome does not depend on timing.
      await page
        .waitForLoadState('networkidle', { timeout: this.opts.settleMs ?? 2000 })
        .catch(() => undefined);
      if (consoleErrors.length && (this.opts.failOnConsoleErrors ?? true)) {
        status = 'fail';
        message = `The test steps passed, but the browser Console showed ${consoleErrors.length} error(s): ${consoleErrors[0]}`;
      } else if (serverErrors.length && (this.opts.failOnServerErrors ?? true)) {
        status = 'fail';
        message = `The test steps passed, but the app returned ${serverErrors.length} server error(s): ${serverErrors[0]}`;
      }
    } catch (err) {
      if (err instanceof NeedsReview) {
        status = 'needs_review';
        message = `App behaviour recorded for review: ${redact(err.message)}`;
      } else {
        status = 'fail';
        message = redact(err instanceof Error ? err.message : String(err), 1500);
      }
    }

    if (heals.length) {
      evidence.push({ kind: 'note', detail: healNote(heals) });
      if (status === 'pass') message = `Passed, but the page no longer matches the test. ${healNote(heals)} Use "Suggest a fix" on the case to update it.`;
    }
    if (status === 'fail' && this.opts.captureAriaOnFail) {
      const aria = await page.locator('body').ariaSnapshot({ timeout: 3000 }).catch(() => '');
      if (aria) evidence.push({ kind: 'note', detail: `aria:\n${redact(aria, 8000)}` });
    }
    const keep = status !== 'pass' || this.opts.evidenceOnPass;
    try {
      if (keep) {
        const shot = path.join(dir, 'screenshot.png');
        await page.screenshot({ path: shot, fullPage: true }).catch(() => undefined);
        evidence.push({ kind: 'screenshot', path: shot });
        const trace = path.join(dir, 'trace.zip');
        await context.tracing.stop({ path: trace });
        evidence.push({ kind: 'trace', path: trace });
      } else {
        await context.tracing.stop();
      }
    } finally {
      await context.close();
    }
    // The video is complete once the context is closed.
    const video = this.opts.video && !videoNote ? await page.video()?.path().catch(() => null) : null;
    if (videoNote && keep) evidence.push({ kind: 'note', detail: videoNote });
    if (video) {
      if (keep) { if (await stat(video).then((st) => st.size > 0, () => false)) evidence.push({ kind: 'video', path: video }); }
      else await rm(video, { force: true }).catch(() => undefined);
    }

    for (const c of apiContexts) await c.dispose().catch(() => undefined);
    if (consoleErrors.length) evidence.push({ kind: 'console', detail: consoleErrors.slice(0, 20).join('\n') });
    if (failedRequests.length && status !== 'pass') {
      evidence.push({ kind: 'network', detail: failedRequests.slice(0, 30).join('\n') });
    }
    return { status, message, evidence, steps: steps.length ? steps : undefined };
  }
}

/** Signs in through the application's login form using a stored test account. */
export async function signIn(
  page: Page,
  logins: Record<string, TestLogin>,
  label: string,
  recipe: LoginRecipe,
): Promise<void> {
  const creds = logins[label];
  if (!creds) {
    const known = Object.keys(logins);
    throw new Error(
      `No stored test account named "${label}" for this application.` +
        (known.length ? ` Available: ${known.join(', ')}.` : ' None have been added yet.'),
    );
  }
  const loginPath = recipe.path ?? '/login';
  await page.goto(loginPath);

  const user = recipe.usernameSelector
    ? page.locator(recipe.usernameSelector).first()
    : page
        .getByLabel(/e-?mail|user ?name|login/i)
        .or(page.locator('input[type=email], input[name=email], input[name=username], input[autocomplete=username]'))
        .first();
  const pass = recipe.passwordSelector
    ? page.locator(recipe.passwordSelector).first()
    : page.getByLabel(/password/i).or(page.locator('input[type=password]')).first();

  const replies: string[] = [];
  const onResponse = (r: import('@playwright/test').Response) => {
    const req = r.request();
    if (req.method() !== 'GET' && ['fetch', 'xhr', 'document'].includes(req.resourceType())) {
      replies.push(`${req.method()} ${redactUrl(r.url())} -> ${r.status()}`);
    }
  };
  page.on('response', onResponse);
  const describeFailure = async (): Promise<string> => {
    page.off('response', onResponse);
    const seen = await page
      .evaluate(
        `JSON.stringify({ url: location.pathname, text: (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').slice(0, 300), keys: Object.keys(localStorage).concat(Object.keys(sessionStorage)) })`,
      )
      .catch(() => '{}');
    let info: { url?: string; text?: string; keys?: string[] } = {};
    try { info = JSON.parse(String(seen)); } catch { /* ignore */ }
    return (
      ` What the app did: ${replies.length ? replies.slice(0, 5).join('; ') : 'no sign-in request was seen'}.` +
      ` Page ${info.url ?? '?'} shows: "${info.text || '(blank)'}". Stored keys: ${(info.keys ?? []).join(', ') || 'none'}.`
    );
  };

  // The login form of a single-page app may not be ready the moment it appears: typing too early can be
  // wiped when the page finishes loading, and a click then sends nothing. So wait for the page to settle,
  // type, check the values stuck, click, and if no sign-in request went out, try again (up to 3 times).
  let sent = false;
  const sawRequest = () => replies.length > 0;
  for (let attempt = 1; attempt <= 3 && !sent; attempt++) {
    if (attempt > 1) await page.goto(loginPath);
    await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => undefined);
    await user.fill(creds.username);
    await pass.fill(creds.password);
    // If the page reset the fields after we typed, type once more.
    if ((await user.inputValue().catch(() => creds.username)) !== creds.username) await user.fill(creds.username);
    if ((await pass.inputValue().catch(() => creds.password)) !== creds.password) await pass.fill(creds.password);
    const submit = recipe.submitSelector
      ? page.locator(recipe.submitSelector).first()
      : page.getByRole('button', { name: /sign ?in|log ?in|continue|submit/i }).first();
    // Attempt 1: click the button. Attempt 2: press Enter in the password box. Attempt 3: wait, then click again.
    if (attempt === 2) await pass.press('Enter');
    else {
      if (attempt === 3) await page.waitForTimeout(2_000);
      await submit.click();
    }
    const went = await page
      .waitForRequest((r) => r.method() !== 'GET', { timeout: 5_000 })
      .then(() => true, () => false);
    sent = went || sawRequest() || !new URL(page.url()).pathname.startsWith(loginPath);
  }

  const ok = recipe.successUrlContains;
  const left = (u: URL) => (ok ? u.href.includes(ok) : !u.pathname.startsWith(loginPath));
  try {
    await page.waitForURL(left, { timeout: 15_000 });
    page.off('response', onResponse);
    return;
  } catch {
    // Some apps save the session but leave the login page up (a redirect that never runs, a blank shell).
    // If a session token was saved, open the app's home page and see whether we are really signed in.
    const hasSession = await page
      .evaluate(
        `Object.keys(localStorage).concat(Object.keys(sessionStorage)).some((k) => /token|auth|session|jwt/i.test(k))`,
      )
      .catch(() => false);
    if (hasSession) {
      await page.goto('/');
      const landed = await page.waitForURL((u) => !u.pathname.startsWith(loginPath), { timeout: 10_000 }).then(() => true, () => false);
      if (landed) { page.off('response', onResponse); return; }
      throw new Error(
        `Signing in as "${label}" saved a session, but opening the app still shows the login page. ` +
          `The app may not accept this session in an automated browser.` + (await describeFailure()),
      );
    }
    throw new Error(
      `Signing in as "${label}" did not leave the login page and no session was saved. The password may be wrong for this account, ` +
        `or the application's loginRecipe (selectors / successUrlContains) needs adjusting.` + (await describeFailure()),
    );
  }
}


/** Looks in the page's storage for a sign-in token (a JWT, or a JSON value holding one) so API calls can send it. */
export async function findToken(page: Page): Promise<string | undefined> {
  const raw = (await page
    .evaluate(
      `(() => { const out = []; for (const s of [localStorage, sessionStorage]) { for (let i = 0; i < s.length; i++) { const k = s.key(i); out.push([k, s.getItem(k)]); } } return out; })()`,
    )
    .catch(() => [])) as [string, string | null][];
  const jwt = /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/;
  const fromValue = (v: unknown, depth = 0): string | undefined => {
    if (typeof v === 'string') return jwt.test(v) ? v : undefined;
    if (depth > 2 || !v || typeof v !== 'object') return undefined;
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (typeof x === 'string' && /token|jwt|access/i.test(k) && x.length > 20 && !/\s/.test(x)) return x;
      const r = fromValue(x, depth + 1);
      if (r) return r;
    }
    return undefined;
  };
  for (const [, val] of raw) {
    if (!val) continue;
    if (jwt.test(val)) return val;
    try { const r = fromValue(JSON.parse(val)); if (r) return r; } catch { /* not JSON */ }
  }
  for (const [key, val] of raw) if (val && /token|jwt/i.test(key) && val.length > 20 && !/\s/.test(val) && !val.startsWith('{')) return val;
  return undefined;
}
