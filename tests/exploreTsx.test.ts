import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import { describe, expect, it } from 'vitest';

const run = promisify(execFile);
const linuxChrome = ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);
const bundled = existsSync(chromium.executablePath()) ? chromium.executablePath() : undefined;
const chromePath = process.env.QA_CHROME_PATH || bundled || linuxChrome;
const maybe = chromePath ? describe : describe.skip;

// "npm run qa" runs the code through tsx, which compiles differently from the test runner.
// Functions passed to page.evaluate broke only there, so exercise exactly that path.
maybe('page scanning under tsx (the way npm run qa runs it)', () => {
  it('scans a signed-in app without helper-function errors', async () => {
    const { stdout } = await run(process.execPath, ['--import', 'tsx', 'tests/fixtures/explore-under-tsx.mts'], {
      env: {
        ...process.env,
        QA_CHROME_PATH: chromePath,
        QA_NO_SANDBOX: process.platform === 'linux' && (process.getuid?.() === 0 || process.env.QA_NO_SANDBOX) ? '1' : '',
      },
      timeout: 60_000,
    });
    expect(stdout).toContain('PAGE /customers');
    expect(stdout).toContain('buttons: Add customer');
  }, 90_000);
});
