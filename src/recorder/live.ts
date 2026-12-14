import { chromium, firefox, webkit } from '@playwright/test';
import { existsSync } from 'node:fs';
import type { Browser, BrowserContext, CDPSession, Page } from 'playwright';
import { launchBrowser, ordinaryContextOptions, HIDE_WEBDRIVER_JS } from '../runner/stealth.js';
import { signIn } from '../runner/playwrightExecutor.js';
import type { LoginRecipe, TestLogin } from '../registry/service.js';
import { isPrivateTarget } from '../api/targets.js';
import { PAGE_SCRIPT } from './pageScript.js';
import { addStep, makeStep, type RecStep, type Target } from './steps.js';

export type BrowserName = 'chrome' | 'firefox' | 'webkit';
export type RecMode = 'web' | 'mobile';
export type RecState = 'starting' | 'recording' | 'paused' | 'stopped' | 'failed';

export interface RecOptions { captureData: boolean; screenshots: boolean; waitForLoad: boolean }

export interface StartInput {
  tenantId: string; userId: string; appId: string; appName: string; baseUrl: string;
  url: string; browser: BrowserName; mode: RecMode; options: RecOptions;
  login?: { label: string; logins: Record<string, TestLogin>; recipe: LoginRecipe };
}

export interface Shot { n: number; at: string; jpeg: Buffer; url: string }

export interface Insights {
  interactions: number;
  journeys: { name: string; steps: number[] }[];
  assertions: { by: 'text' | 'url'; value: string }[];
  testCase: { title: string; module: string; testType: string; priority: string; description: string; expected: string };
  model: string | null;
  tokens?: { input: number; output: number };
}

export interface LiveOptions {
  chromePath?: string;
  noSandbox?: boolean;
  /** A hosted copy refuses addresses on this machine or a private network. */
  blockPrivateTargets?: boolean;
  /** How many recordings may run at the same time on this server. */
  maxSessions?: number;
  idleMs?: number;
  maxMs?: number;
}

const VIEW = { web: { width: 1280, height: 800 }, mobile: { width: 390, height: 844 } };
const KEYS = new Set(['Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', 'Space']);
const MAX_STEPS = 300;
const MAX_SHOTS = 20;

export class RecorderError extends Error {}

export class LiveSession {
  readonly id = Math.random().toString(36).slice(2, 10);
  state: RecState = 'starting';
  error = '';
  steps: RecStep[] = [];
  shots: Shot[] = [];
  insights: Insights | null = null;
  frame: Buffer | null = null;
  frameSeq = 0;
  url = '';
  title = '';
  lastSeen = Date.now();
  readonly startedAt = Date.now();
  private elapsedBefore = 0;
  private runningSince = 0;
  private seq = 0;
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  page: Page | null = null;
  private cdp: CDPSession | null = null;
  private poll: NodeJS.Timeout | null = null;
  private lastClickAt = 0;
  /** Events are ignored while signing in, so the sign-in is never recorded. */
  private capturing = false;
  readonly origin: string;
  /** Settles when starting has finished, well or not. */
  ready: Promise<void> = Promise.resolve();

  constructor(readonly input: StartInput, private readonly o: LiveOptions) {
    this.origin = new URL(input.baseUrl).origin;
  }

  get elapsedMs(): number {
    return this.elapsedBefore + (this.state === 'recording' && this.runningSince ? Date.now() - this.runningSince : 0);
  }

  get viewport() { return VIEW[this.input.mode]; }

  async start(): Promise<void> {
    const i = this.input;
    const vp = this.viewport;
    this.browser = i.browser === 'chrome'
      ? await launchBrowser({ headless: true, chromePath: this.o.chromePath, noSandbox: this.o.noSandbox })
      : await (i.browser === 'firefox' ? firefox : webkit).launch({ headless: true });
    const base = i.browser === 'chrome' ? await ordinaryContextOptions(this.browser) : { locale: 'en-IN' };
    this.context = await this.browser.newContext({
      ...base, viewport: vp, deviceScaleFactor: 1, baseURL: i.baseUrl,
      ...(i.mode === 'mobile' ? { isMobile: i.browser !== 'firefox', hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36' } : {}),
    });
    if (this.o.blockPrivateTargets) {
      await this.context.route('**/*', (r) => (isPrivateTarget(r.request().url()) && !r.request().url().startsWith('data:') ? r.abort('blockedbyclient') : r.continue()));
    }
    if (i.browser === 'chrome') await this.context.addInitScript(HIDE_WEBDRIVER_JS);
    await this.context.exposeBinding('__qaRec', (src, ev) => { if (src.page === this.page) this.onEvent(ev); });
    await this.context.addInitScript(PAGE_SCRIPT);
    const page = await this.context.newPage();
    this.page = page;
    // A link that opens a new tab is followed in the same view: the recording has one page.
    this.context.on('page', (p) => {
      if (p === this.page) return;
      p.waitForURL(/./, { timeout: 5000 }).catch(() => undefined).then(async () => {
        const u = p.url();
        await p.close().catch(() => undefined);
        if (u && u !== 'about:blank' && this.page) await this.page.goto(u).catch(() => undefined);
      });
    });
    page.on('framenavigated', (f) => { if (f === page.mainFrame()) this.onNavigated(f.url()); });
    await this.startFrames();

    if (i.login) {
      this.title = 'Signing in…';
      await signIn(page, i.login.logins, i.login.label, i.login.recipe);
    }
    this.capturing = true;
    this.state = 'recording';
    this.runningSince = Date.now();
    this.push(makeStep('goto', { url: new URL(i.url, i.baseUrl).href, origin: this.origin }));
    await page.goto(i.url).catch((e) => { throw new RecorderError(`The page did not open: ${e instanceof Error ? e.message.split('\n')[0] : e}`); });
    if (i.options.screenshots) await this.capture().catch(() => undefined);
  }

  private async startFrames(): Promise<void> {
    const page = this.page!;
    const vp = this.viewport;
    if (this.input.browser === 'chrome') {
      this.cdp = await this.context!.newCDPSession(page);
      this.cdp.on('Page.screencastFrame', (f: { data: string; sessionId: number }) => {
        this.frame = Buffer.from(f.data, 'base64');
        this.frameSeq++;
        this.cdp?.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => undefined);
      });
      await this.cdp.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: vp.width, maxHeight: vp.height, everyNthFrame: 1 });
    } else {
      // Firefox and WebKit have no screencast: take a picture a few times a second.
      const tick = async () => {
        if (!this.page || this.page.isClosed()) return;
        try { this.frame = await this.page.screenshot({ type: 'jpeg', quality: 70 }); this.frameSeq++; } catch { /* page busy */ }
        if (this.poll) this.poll = setTimeout(tick, 300);
      };
      this.poll = setTimeout(tick, 0);
    }
  }

  private push(s: Omit<RecStep, 'id' | 't'>): RecStep | null {
    if (this.steps.length >= MAX_STEPS) return null;
    return addStep(this.steps, s, this.elapsedMs, () => ++this.seq);
  }

  private onEvent(ev: any): void {
    if (!this.capturing || this.state !== 'recording' || !ev || typeof ev !== 'object') return;
    const target = sanitizeTarget(ev.target);
    if (!target) return;
    switch (ev.kind) {
      case 'click': this.lastClickAt = Date.now(); this.push(makeStep('click', { target })); break;
      case 'fill': {
        const masked = Boolean(ev.masked);
        // The page script masks sensitive fields. Check again here in case a field was missed.
        const looksSecret = masked || target.type === 'password' || /pass|otp|pin\b|secret|token|api.?key|cvv/i.test(`${target.label} ${target.name} ${target.placeholder}`);
        this.push(makeStep('fill', { target, value: looksSecret ? '***' : String(ev.value ?? '').slice(0, 500), masked: looksSecret }));
        break;
      }
      case 'select': this.push(makeStep('select', { target, value: String(ev.value ?? '').slice(0, 200) })); break;
      case 'check': this.lastClickAt = Date.now(); this.push(makeStep('check', { target, checked: Boolean(ev.checked) })); break;
      case 'press': this.lastClickAt = Date.now(); this.push(makeStep('press', { target, key: 'Enter' })); break;
    }
  }

  private onNavigated(url: string): void {
    this.url = url;
    this.page?.title().then((t) => { this.title = t; }).catch(() => undefined);
    if (!this.capturing || this.state !== 'recording' || !url || url === 'about:blank') return;
    const last = this.steps[this.steps.length - 1];
    if (last && last.kind === 'goto') return; // the opening of the start page
    // A page change after a click or Enter: wait for it. Any other change is written as a visit.
    if (Date.now() - this.lastClickAt < 4000) {
      if (this.input.options.waitForLoad) this.push(makeStep('wait', { url }));
    } else {
      this.push(makeStep('goto', { url, origin: this.origin }));
    }
    if (this.input.options.screenshots) setTimeout(() => this.capture().catch(() => undefined), 1200);
  }

  // ---- what the person does in the preview ----
  async act(a: { t: 'click' | 'dbl'; x: number; y: number } | { t: 'wheel'; dy: number } | { t: 'type'; text: string } | { t: 'key'; key: string; mods?: string[] } | { t: 'goto'; url: string } | { t: 'back' } | { t: 'reload' }): Promise<void> {
    this.lastSeen = Date.now();
    if (this.state !== 'recording') throw new RecorderError(this.state === 'paused' ? 'The recording is paused. Resume it to use the page.' : 'The recording is not running.');
    const page = this.page!;
    const vp = this.viewport;
    switch (a.t) {
      case 'click': case 'dbl': {
        const x = clamp(a.x, 0, vp.width - 1); const y = clamp(a.y, 0, vp.height - 1);
        if (this.input.mode === 'mobile' && this.input.browser !== 'firefox') await page.touchscreen.tap(x, y);
        else await page.mouse.click(x, y, { clickCount: a.t === 'dbl' ? 2 : 1 });
        break;
      }
      case 'wheel': await page.mouse.wheel(0, clamp(a.dy, -3000, 3000)); break;
      case 'type': await page.keyboard.type(a.text.slice(0, 500)); break;
      case 'key': {
        if (!KEYS.has(a.key) && !/^[a-zA-Z]$/.test(a.key)) throw new RecorderError('That key is not supported.');
        const mods = (a.mods ?? []).filter((m) => ['Control', 'Shift', 'Alt', 'Meta'].includes(m));
        if (/^[a-zA-Z]$/.test(a.key) && !mods.length) throw new RecorderError('Type letters as text.');
        await page.keyboard.press([...mods, a.key === 'Space' ? ' ' : a.key].join('+'));
        break;
      }
      case 'goto': {
        const u = new URL(a.url, this.input.baseUrl);
        if (u.origin !== this.origin) throw new RecorderError(`Only pages of ${this.input.appName} (${this.origin}) can be opened here.`);
        this.push(makeStep('goto', { url: u.href, origin: this.origin }));
        await page.goto(u.href).catch(() => undefined);
        break;
      }
      case 'back': this.lastClickAt = Date.now(); await page.goBack().catch(() => undefined); break;
      case 'reload': this.lastClickAt = Date.now(); await page.reload().catch(() => undefined); break;
    }
  }

  pause(): void {
    if (this.state !== 'recording') return;
    this.elapsedBefore = this.elapsedMs;
    this.state = 'paused';
  }

  resume(): void {
    if (this.state !== 'paused') return;
    this.runningSince = Date.now();
    this.state = 'recording';
  }

  /** Starts over on the start page with no steps. The browser and its sign-in are kept. */
  async restart(): Promise<void> {
    if (this.state === 'stopped' || this.state === 'failed') throw new RecorderError('The recording has ended. Start a new one.');
    this.steps = []; this.shots = []; this.insights = null; this.seq = 0;
    this.elapsedBefore = 0; this.runningSince = Date.now(); this.state = 'recording';
    this.push(makeStep('goto', { url: new URL(this.input.url, this.input.baseUrl).href, origin: this.origin }));
    await this.page!.goto(this.input.url).catch(() => undefined);
  }

  /** A picture of the page as it is now. Sensitive fields are already drawn as dots. */
  async capture(): Promise<Shot> {
    if (!this.page || this.page.isClosed()) throw new RecorderError('The recording is not running.');
    if (this.shots.length >= MAX_SHOTS) throw new RecorderError(`At most ${MAX_SHOTS} screenshots per recording.`);
    const jpeg = await this.page.screenshot({ type: 'jpeg', quality: 80 });
    const shot = { n: (this.shots[this.shots.length - 1]?.n ?? 0) + 1, at: new Date().toISOString(), jpeg, url: this.page.url() };
    this.shots.push(shot);
    return shot;
  }

  /** Ends the recording and closes the browser. The steps stay for review. */
  async stop(): Promise<void> {
    if (this.state === 'recording') this.elapsedBefore = this.elapsedMs;
    if (this.state !== 'failed') this.state = 'stopped';
    this.capturing = false;
    await this.close();
  }

  async close(): Promise<void> {
    if (this.poll) { clearTimeout(this.poll); this.poll = null; }
    const b = this.browser;
    this.browser = null; this.context = null; this.page = null; this.cdp = null;
    await b?.close().catch(() => undefined);
  }

  // ---- editing the list ----
  edit(op: { op: 'delete'; id: number } | { op: 'move'; id: number; dir: -1 | 1 } | { op: 'label'; id: number; label: string } | { op: 'value'; id: number; value: string } | { op: 'assert'; by: 'text' | 'url'; value: string; after?: number }): void {
    const i = 'id' in op ? this.steps.findIndex((s) => s.id === op.id) : -1;
    if ('id' in op && i < 0) throw new RecorderError('That step is gone.');
    switch (op.op) {
      case 'delete': this.steps.splice(i, 1); break;
      case 'move': { const j = i + op.dir; if (j < 0 || j >= this.steps.length) return; const [s] = this.steps.splice(i, 1); this.steps.splice(j, 0, s!); break; }
      case 'label': this.steps[i]!.label = op.label.slice(0, 160); break;
      case 'value': {
        const s = this.steps[i]!;
        if (s.kind !== 'fill' || s.masked) throw new RecorderError('Only typed, unmasked values can be changed.');
        Object.assign(s, makeStep('fill', { target: s.target, value: op.value.slice(0, 500) }), { id: s.id, t: s.t });
        break;
      }
      case 'assert': {
        if (this.steps.length >= MAX_STEPS) throw new RecorderError('The recording has too many steps.');
        const s: RecStep = { ...makeStep('assert', { assert: { by: op.by, value: op.value.slice(0, 200) } }), id: ++this.seq, t: this.elapsedMs };
        const at = op.after != null ? this.steps.findIndex((x) => x.id === op.after) : -1;
        if (at >= 0) this.steps.splice(at + 1, 0, s); else this.steps.push(s);
        break;
      }
    }
  }
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Number.isFinite(n) ? n : lo));
}

function sanitizeTarget(t: any): Target | null {
  if (!t || typeof t !== 'object') return null;
  const s = (v: unknown, n = 120) => String(v ?? '').slice(0, n);
  return { role: s(t.role, 30), name: s(t.name), label: s(t.label), placeholder: s(t.placeholder), testId: s(t.testId), css: s(t.css, 300), tag: s(t.tag, 20), type: s(t.type, 20), text: s(t.text) };
}

/** Which browsers this server can run. */
export function availableBrowsers(): BrowserName[] {
  const out: BrowserName[] = ['chrome'];
  for (const [n, b] of [['firefox', firefox], ['webkit', webkit]] as const) {
    try { if (existsSync(b.executablePath())) out.push(n); } catch { /* not installed */ }
  }
  void chromium;
  return out;
}

/** One live recording per person; a few per server. */
export class LiveRecorder {
  private readonly sessions = new Map<string, LiveSession>();
  private readonly timer: NodeJS.Timeout;

  constructor(private readonly o: LiveOptions = {}) {
    this.timer = setInterval(() => this.sweep(), 15_000);
    this.timer.unref();
  }

  private key(tenantId: string, userId: string) { return tenantId + '|' + userId; }

  get(tenantId: string, userId: string): LiveSession | null {
    const s = this.sessions.get(this.key(tenantId, userId)) ?? null;
    if (s) s.lastSeen = Date.now();
    return s;
  }

  async start(input: StartInput): Promise<LiveSession> {
    const k = this.key(input.tenantId, input.userId);
    const old = this.sessions.get(k);
    if (old) { await old.close(); this.sessions.delete(k); }
    const running = [...this.sessions.values()].filter((s) => s.state === 'recording' || s.state === 'paused' || s.state === 'starting').length;
    if (running >= (this.o.maxSessions ?? 2)) throw new RecorderError('Too many recordings are running on this server. Try again in a few minutes.');
    const u = new URL(input.url, input.baseUrl);
    if (u.origin !== new URL(input.baseUrl).origin) throw new RecorderError(`The address must be on ${new URL(input.baseUrl).origin}, the application's own site.`);
    if (this.o.blockPrivateTargets && isPrivateTarget(u.href)) throw new RecorderError('This copy cannot open local or private addresses.');
    const s = new LiveSession({ ...input, url: u.href }, this.o);
    this.sessions.set(k, s);
    // Starting (and signing in) can take a while: the page asks for the state until it is ready.
    s.ready = s.start().catch(async (e) => {
      s.state = 'failed';
      s.error = e instanceof Error ? e.message.split('\n')[0]! : String(e);
      await s.close();
    });
    return s;
  }

  async discard(tenantId: string, userId: string): Promise<void> {
    const k = this.key(tenantId, userId);
    await this.sessions.get(k)?.close();
    this.sessions.delete(k);
  }

  private sweep(): void {
    const now = Date.now();
    const idle = this.o.idleMs ?? 10 * 60_000;
    const max = this.o.maxMs ?? 45 * 60_000;
    for (const [k, s] of this.sessions) {
      const live = s.state === 'recording' || s.state === 'paused' || s.state === 'starting';
      if (live && (now - s.lastSeen > idle || now - s.startedAt > max)) { s.error = 'The recording stopped because the page was left alone too long.'; void s.stop(); }
      // Finished recordings are kept for review for an hour.
      if (!live && now - s.lastSeen > 60 * 60_000) { void s.close(); this.sessions.delete(k); }
    }
  }

  async shutdown(): Promise<void> {
    clearInterval(this.timer);
    await Promise.all([...this.sessions.values()].map((s) => s.close()));
    this.sessions.clear();
  }
}
