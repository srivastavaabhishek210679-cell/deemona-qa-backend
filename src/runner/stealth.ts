import type { Browser, BrowserContextOptions } from 'playwright';

/**
 * Many web apps treat the invisible ("headless") browser differently from a visible one
 * (its user-agent says "HeadlessChrome" and navigator.webdriver is true), and some then refuse
 * to finish sign-in. These helpers make the browser present itself like ordinary Chrome so that
 * tests behave the same with or without a window. They are for testing the user's own apps only.
 */
export const STEALTH_ARGS = ['--disable-blink-features=AutomationControlled'];

export async function ordinaryContextOptions(browser: Browser): Promise<BrowserContextOptions> {
  const version = browser.version();
  return {
    userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`,
    locale: 'en-IN',
  };
}

export const HIDE_WEBDRIVER_JS = "Object.defineProperty(navigator, 'webdriver', { get: () => undefined });";

import { chromium } from '@playwright/test';

export interface LaunchOptions {
  headless?: boolean;
  chromePath?: string;
  noSandbox?: boolean;
}

/**
 * Starts the browser. Without a window, prefer the installed Google Chrome ("new headless"), which
 * behaves like the visible browser. Playwright's default invisible build is a stripped-down browser that
 * some apps refuse to sign in with. If Chrome is not installed, fall back to Playwright's own browser.
 */
export async function launchBrowser(o: LaunchOptions): Promise<Browser> {
  const headless = o.headless ?? true;
  const args = [...STEALTH_ARGS, ...(o.noSandbox ? ['--no-sandbox', '--disable-setuid-sandbox'] : [])];
  if (headless && !o.chromePath) {
    try {
      return await chromium.launch({ channel: 'chrome', headless: true, args });
    } catch {
      /* Chrome is not installed: use the bundled browser below */
    }
  }
  return chromium.launch({ headless, executablePath: o.chromePath || undefined, args });
}
