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
  // Only Chromium pretends to be Chrome; Firefox and WebKit keep their own identity.
  if (browser.browserType().name() !== 'chromium') return { locale: 'en-IN' };
  return {
    userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`,
    locale: 'en-IN',
  };
}

export const HIDE_WEBDRIVER_JS = "Object.defineProperty(navigator, 'webdriver', { get: () => undefined });";

import { chromium, firefox, webkit, devices } from '@playwright/test';

export type BrowserName = 'chromium' | 'firefox' | 'webkit';
export type DeviceName = 'desktop' | 'android' | 'ios';
export const BROWSER_LABEL: Record<BrowserName, string> = { chromium: 'Chrome', firefox: 'Firefox', webkit: 'Safari (WebKit)' };
export const DEVICE_LABEL: Record<DeviceName, string> = { desktop: 'Desktop', android: 'Android phone (Pixel 7)', ios: 'iPhone (iPhone 14)' };

/** The screen size, user agent and touch of an emulated phone. Firefox cannot emulate phones. */
export function deviceOptions(device: DeviceName | undefined, browser: BrowserName): BrowserContextOptions | null {
  if (!device || device === 'desktop') return null;
  if (browser === 'firefox') throw new Error('Firefox cannot emulate phones. Choose Chrome or Safari (WebKit) for mobile runs.');
  const d = devices[device === 'android' ? 'Pixel 7' : 'iPhone 14']!;
  const { defaultBrowserType: _ignored, ...rest } = d as typeof d & { defaultBrowserType?: string };
  return rest;
}

export interface LaunchOptions {
  headless?: boolean;
  chromePath?: string;
  noSandbox?: boolean;
  browser?: BrowserName;
}

/**
 * Starts the browser. Without a window, prefer the installed Google Chrome ("new headless"), which
 * behaves like the visible browser. Playwright's default invisible build is a stripped-down browser that
 * some apps refuse to sign in with. If Chrome is not installed, fall back to Playwright's own browser.
 */
export async function launchBrowser(o: LaunchOptions): Promise<Browser> {
  const headless = o.headless ?? true;
  if (o.browser === 'firefox' || o.browser === 'webkit') {
    const type = o.browser === 'firefox' ? firefox : webkit;
    try {
      return await type.launch({ headless });
    } catch (e) {
      throw new Error(`${BROWSER_LABEL[o.browser]} is not installed on this server (${e instanceof Error ? e.message.split('\n')[0] : String(e)}). Install it with "npx playwright install ${o.browser}", or run in Chrome.`);
    }
  }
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
