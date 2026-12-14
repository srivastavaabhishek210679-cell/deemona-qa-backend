import { HIDE_WEBDRIVER_JS, launchBrowser, ordinaryContextOptions } from '../runner/stealth.js';
import { chromium, type Page } from '@playwright/test';
import type { LoginRecipe, TestLogin } from '../registry/service.js';
import { redact, redactUrl } from '../runner/redact.js';
import { signIn } from '../runner/playwrightExecutor.js';

export interface ExploreOptions {
  baseUrl: string;
  login: TestLogin;
  loginLabel: string;
  loginRecipe: LoginRecipe;
  maxPages?: number;
  chromePath?: string;
  noSandbox?: boolean;
  headless?: boolean;
  onPage?: (path: string) => void;
  /** Where to save a screenshot if sign-in fails. */
  debugDir?: string;
}

interface PageFacts {
  path: string;
  headings: string[];
  buttons: string[];
  fields: string[];
  tabs: string[];
}

/** Replaces ids in a path so one line stands for every record: /api/invoices/42 becomes /api/invoices/:id. */
export const normaliseApiPath = (p: string): string =>
  p.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id').replace(/\/\d+(?=\/|$)/g, '/:id');

const SKIP_LINK = /log ?out|sign ?out|delete|remove|download|export|\.(pdf|csv|xlsx|zip|png|jpg)(\?|$)|^mailto:|^tel:/i;

// Page-side scripts are plain strings on purpose. A function passed to page.evaluate gets compiled by
// the tool runner (tsx), which adds helper calls such as __name() that do not exist inside the browser.
const COLLECT_JS = `(() => {
  const text = (e) => (e.textContent || '').replace(/\\s+/g, ' ').trim();
  const uniq = (a) => [...new Set(a.filter((x) => x && x.length < 60))].slice(0, 25);
  const labelOf = (el) => {
    const lab = el.id && document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
    return (lab && text(lab)) || el.getAttribute('aria-label') || el.placeholder || el.name || '';
  };
  return {
    facts: {
      headings: uniq([...document.querySelectorAll('h1,h2,h3')].map(text)),
      buttons: uniq([...document.querySelectorAll('button,[role=button]')].map((b) => text(b) || b.getAttribute('aria-label') || '')),
      fields: uniq([...document.querySelectorAll('input:not([type=hidden]),select,textarea')].map(labelOf)),
      tabs: uniq([...document.querySelectorAll('[role=tab]')].map(text)),
    },
    links: [...document.querySelectorAll('a[href]')].map((a) => ({ href: a.href, text: text(a) })),
  };
})()`;

const DIAGNOSE_JS = `(() => {
  const t = (e) => (e.textContent || '').replace(/\\s+/g, ' ').trim();
  return {
    title: document.title,
    bodyText: ((document.body && document.body.innerText) || '').replace(/\\s+/g, ' ').trim().slice(0, 300),
    bodyChildren: document.body ? document.body.children.length : 0,
    webdriver: navigator.webdriver === true,
    storageKeys: [...Object.keys(localStorage), ...Object.keys(sessionStorage)].slice(0, 15),
    alerts: [...document.querySelectorAll('[role=alert],.error,.alert,[class*=error],[class*=toast]')].map(t).filter(Boolean).slice(0, 5),
    inputs: [...document.querySelectorAll('input:not([type=hidden])')].map((i) => i.type + ':' + (i.name || i.placeholder || i.id)),
    buttons: [...document.querySelectorAll('button,[role=button],a[href]')].map(t).filter((x) => x && x.length < 40).slice(0, 15),
  };
})()`;

async function collect(page: Page): Promise<{ facts: Omit<PageFacts, 'path'>; links: { href: string; text: string }[] }> {
  return page.evaluate(COLLECT_JS) as Promise<{ facts: Omit<PageFacts, 'path'>; links: { href: string; text: string }[] }>;
}

/**
 * Signs in once and visits the pages reachable from the signed-in navigation, writing down what is
 * really there. It only navigates (GET) and never clicks buttons, so it changes nothing in the app.
 * The result is given to the AI so it stops guessing page addresses and control names.
 */
export async function exploreApp(o: ExploreOptions): Promise<string> {
  const browser = await launchBrowser({ headless: o.headless, chromePath: o.chromePath, noSandbox: o.noSandbox });
  try {
    const context = await browser.newContext({ ...(await ordinaryContextOptions(browser)), baseURL: o.baseUrl, viewport: { width: 1366, height: 900 } });
    await context.addInitScript(HIDE_WEBDRIVER_JS);
    const page = await context.newPage();
    const problems: string[] = [];
    const trail: string[] = [];
    page.on('framenavigated', (f) => f === page.mainFrame() && trail.push(redactUrl(f.url())));
    page.on('crash', () => problems.push('the page CRASHED'));
    page.on('console', (m) => m.type() === 'error' && problems.push(`console: ${redact(m.text(), 300)}`));
    page.on('pageerror', (e) => problems.push(`script error: ${redact(e.message, 300)}`));
    page.on('response', (r) => r.status() >= 400 && problems.push(`${r.status()} ${r.request().method()} ${redactUrl(r.url())}`));
    page.on('requestfailed', (r) => problems.push(`request failed: ${r.method()} ${redactUrl(r.url())} (${r.failure()?.errorText ?? '?'})`));
    try {
      await signIn(page, { [o.loginLabel]: o.login }, o.loginLabel, o.loginRecipe);
    } catch (e) {
      const text = (await describeSignInFailure(page, e, o.debugDir)) + `\nPages visited by the browser, in order: ${trail.slice(-14).join(' -> ') || '(none)'}`;
      throw new Error(problems.length ? `${text}\nWhat the browser reported:\n  ${[...new Set(problems)].slice(0, 12).join('\n  ')}` : text);
    }
    // The app's own data requests, seen while browsing. API tests use these exact paths instead of guessing.
    const apiSeen = new Map<string, number>();
    const apiOrigin = new URL(o.baseUrl).origin;
    page.on('response', (r) => {
      const req = r.request();
      if (!['fetch', 'xhr'].includes(req.resourceType())) return;
      try {
        const u = new URL(r.url());
        if (u.origin !== apiOrigin) return;
        apiSeen.set(`${req.method()} ${normaliseApiPath(u.pathname)}`, r.status());
      } catch { /* not a URL we can read */ }
    });
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => undefined);

    const origin = new URL(o.baseUrl).origin;
    const toPath = (href: string): string | null => {
      try {
        const u = new URL(href);
        if (u.origin !== origin || SKIP_LINK.test(href)) return null;
        return u.pathname.replace(/\/$/, '') || '/';
      } catch {
        return null;
      }
    };

    const loginPath = o.loginRecipe.path ?? '/login';
    const queue: string[] = [new URL(page.url()).pathname || '/'];
    const seen = new Set<string>();
    const facts: PageFacts[] = [];
    const linkText = new Map<string, string>();
    const max = o.maxPages ?? 30;

    while (queue.length && facts.length < max) {
      const p = queue.shift()!;
      if (seen.has(p) || p.startsWith(loginPath)) continue;
      seen.add(p);
      if (p !== new URL(page.url()).pathname) {
        const res = await page.goto(p).catch(() => null);
        if (!res) continue;
        await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => undefined);
      }
      if (new URL(page.url()).pathname.startsWith(loginPath)) continue; // bounced to sign-in: not for this account
      const { facts: f, links } = await collect(page);
      facts.push({ path: p, ...f });
      o.onPage?.(p);
      for (const l of links) {
        const lp = toPath(l.href);
        if (lp && !seen.has(lp)) {
          queue.push(lp);
          if (l.text && !linkText.has(lp)) linkText.set(lp, l.text.slice(0, 40));
        }
      }
    }

    const line = (label: string, items: string[]) => (items.length ? `  ${label}: ${items.join(' | ')}` : '');
    const apiLines = [...apiSeen.entries()].sort().slice(0, 80).map(([k, st]) => `  ${k} -> ${st}`);
    const apiSection = apiLines.length ? `\nAPI CALLS seen while browsing (only reading was done, so only GET calls appear):\n${apiLines.join('\n')}` : '';
    return (facts
      .map((f) =>
        [`PAGE ${f.path}${linkText.get(f.path) ? `  (nav link: "${linkText.get(f.path)}")` : ''}`, line('headings', f.headings), line('buttons', f.buttons), line('fields', f.fields), line('tabs', f.tabs)]
          .filter(Boolean)
          .join('\n'),
      )
      .join('\n')
      .slice(0, 22_000)) + apiSection;
  } finally {
    await browser.close();
  }
}

/** Says what the sign-in page looked like, so the cause (wrong password, 2FA, blank page, bot block) is visible. */
async function describeSignInFailure(page: Page, cause: unknown, debugDir?: string): Promise<string> {
  const lines = [cause instanceof Error ? cause.message : String(cause), '', `Page after the attempt: ${page.url()}`];
  await page.waitForTimeout(2500).catch(() => undefined); // let a slow page finish before looking
  let facts: any = null;
  let inspectError = '';
  for (let i = 0; i < 3 && !facts; i++) {
    facts = await page
      .evaluate(DIAGNOSE_JS)
      .catch((err) => ((inspectError = String(err?.message ?? err).split('\n')[0]!), null));
    if (!facts) await page.waitForTimeout(1000).catch(() => undefined);
  }
  if (!facts) {
    lines.push('The page could not be inspected at all (it may have crashed, be closed, or be reloading in a loop). Reason: ' + inspectError);
  } else {
    lines.push(`Page title: "${facts.title}". Visible text: ${facts.bodyText ? `"${facts.bodyText}"` : '(none, the page is blank)'}`);
    lines.push(`Elements in the page body: ${facts.bodyChildren}. Browser reports itself as automated: ${facts.webdriver}.`);
    if (facts.alerts.length) lines.push(`Message shown on the page: ${facts.alerts.join(' / ')}`);
    lines.push(`Fields on the page: ${facts.inputs.join(', ') || '(none)'}`);
    lines.push(`Buttons and links: ${facts.buttons.join(' | ') || '(none)'}`);
    lines.push(`Browser storage keys (names only): ${facts.storageKeys.join(', ') || '(none)'}`);
  }
  if (debugDir) {
    const { mkdir } = await import('node:fs/promises');
    const path = await import('node:path');
    await mkdir(debugDir, { recursive: true });
    const file = path.resolve(debugDir, 'signin-failure.png');
    await page.screenshot({ path: file, fullPage: true }).catch(() => undefined);
    lines.push(`Screenshot saved: ${file}`);
  }
  return lines.join('\n');
}
