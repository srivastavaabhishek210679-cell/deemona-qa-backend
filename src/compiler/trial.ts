import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Inbox } from '../inbox/resendInbox.js';
import type { LoginRecipe, TestLogin } from '../registry/service.js';
import { PlaywrightExecutor } from '../runner/playwrightExecutor.js';
import { MemoryVisualStore } from '../runner/visual.js';
import type { DryRunOutcome } from './compiler.js';
import { buildTestFunction } from './validate.js';

/**
 * Runs freshly written test code once against the real application, so locator mistakes can be fixed
 * before a person reviews it. A trial runs for real: it may create data, exactly like a normal run.
 * "Needs review" counts as a successful trial because the steps ran; only a real failure is fed back.
 */
export async function makeTrialRunner(o: {
  baseUrl: string;
  logins: Record<string, TestLogin>;
  loginRecipe: LoginRecipe;
  inbox?: Inbox;
  chromePath?: string;
  noSandbox?: boolean;
  headless?: boolean;
}): Promise<{ dryRun: (code: string, scenario: { id: string; title: string }) => Promise<DryRunOutcome>; close: () => Promise<void> }> {
  const evidenceDir = await mkdtemp(path.join(os.tmpdir(), 'qa-trial-'));
  let current = '';
  const executor = new PlaywrightExecutor({
    baseUrl: o.baseUrl,
    evidenceDir,
    loginRecipe: o.loginRecipe,
    inbox: o.inbox,
    chromePath: o.chromePath,
    noSandbox: o.noSandbox,
    headless: o.headless,
    captureAriaOnFail: true,
    // A trial must not leave screenshots behind for a person to approve; they are kept only for this trial.
    visual: new MemoryVisualStore(),
    loadLogins: async () => o.logins,
    resolveTest: async () => {
      const fn = buildTestFunction(current);
      return (ctx) => fn(ctx as unknown as Record<string, unknown>);
    },
  });
  await executor.start();
  return {
    dryRun: async (code, scenario) => {
      current = code;
      const res = await executor.execute({ id: scenario.id, title: scenario.title, dependsOn: [] }, new AbortController().signal);
      if (res.status !== 'fail') return { ok: true };
      const aria = res.evidence?.find((e) => e.kind === 'note' && e.detail?.startsWith('aria:'))?.detail?.slice(5);
      return { ok: false, error: res.message ?? 'The trial run failed.', snapshot: aria };
    },
    close: async () => {
      await executor.stop();
      await rm(evidenceDir, { recursive: true, force: true });
    },
  };
}
