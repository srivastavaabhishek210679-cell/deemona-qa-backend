import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { chromium } from '@playwright/test';
import path from 'node:path';
import type { LoginRecipe, TestLogin } from '../registry/service.js';
import { launchBrowser, ordinaryContextOptions, HIDE_WEBDRIVER_JS } from '../runner/stealth.js';
import { signIn } from '../runner/playwrightExecutor.js';

/** Path of Playwright's command-line tool, found through its package.json (the package does not export cli.js). */
export function playwrightCliPath(): string {
  const pkg = createRequire(import.meta.url).resolve('playwright/package.json');
  return path.join(path.dirname(pkg), 'cli.js');
}

export interface RecordOptions {
  baseUrl: string;
  logins: Record<string, TestLogin>;
  loginLabel: string;
  loginRecipe: LoginRecipe;
  /** Folder for the temporary session file and the raw recording. */
  workDir: string;
  chromePath?: string;
  noSandbox?: boolean;
  say?: (line: string) => void;
  /** Stop the recorder (closes its window) when this fires. */
  signal?: AbortSignal;
  /** Do not share this program's terminal with the recorder. Set when the dashboard starts it. */
  quiet?: boolean;
}

/**
 * Opens a visible browser already signed in as the chosen test account, with Playwright's recorder
 * attached. The person does the flow by hand; when they close the browser window the recorded code
 * is returned. The sign-in itself is not recorded, so no password is ever captured.
 */
export async function recordFlow(o: RecordOptions): Promise<string> {
  await mkdir(o.workDir, { recursive: true });
  const stateFile = path.join(o.workDir, 'session.json');
  const outFile = path.join(o.workDir, 'recording.js');
  await rm(outFile, { force: true });

  o.say?.(`Signing in as ${o.loginLabel} ...`);
  const browser = await launchBrowser({ headless: false, chromePath: o.chromePath, noSandbox: o.noSandbox });
  try {
    const context = await browser.newContext({ ...(await ordinaryContextOptions(browser)), baseURL: o.baseUrl });
    await context.addInitScript(HIDE_WEBDRIVER_JS);
    const page = await context.newPage();
    await signIn(page, o.logins, o.loginLabel, o.loginRecipe);
    await context.storageState({ path: stateFile });
  } finally {
    await browser.close();
  }

  const cli = playwrightCliPath();
  // The recorder normally uses Playwright's own Chromium. If that is not installed, use installed Google Chrome.
  const useChrome = !existsSync(chromium.executablePath());
  const args = [cli, 'codegen', ...(useChrome ? ['--channel', 'chrome'] : []), '--target', 'playwright-test', '--output', outFile, '--load-storage', stateFile, o.baseUrl.replace(/\/$/, '') + '/'];
  o.say?.('A browser window and a recorder panel are opening. Do the test case by hand, then CLOSE THE BROWSER WINDOW.');
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: o.quiet ? 'ignore' : 'inherit' });
    const stop = () => child.kill();
    if (o.signal?.aborted) stop();
    else o.signal?.addEventListener('abort', stop, { once: true });
    child.on('error', reject);
    child.on('exit', () => { o.signal?.removeEventListener('abort', stop); resolve(); });
  });
  await rm(stateFile, { force: true }); // it holds a live session token
  try {
    return await readFile(outFile, 'utf8');
  } catch {
    throw new Error('Nothing was recorded. Do the steps in the recorder window, then close the browser window (not the terminal).');
  } finally {
    await rm(outFile, { force: true });
  }
}
