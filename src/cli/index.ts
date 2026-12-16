import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Command, InvalidArgumentError } from 'commander';
import { compileAll } from '../compiler/compiler.js';
import { AnthropicLlm, type LlmClient } from '../compiler/llm.js';
import { CompiledTestStore } from '../compiler/store.js';
import { exploreApp } from '../compiler/explore.js';
import { makeTrialRunner } from '../compiler/trial.js';
import { recordFlow } from '../compiler/record.js';
import { extractRecordedSteps, RecordingStore } from '../compiler/recordings.js';
import readline from 'node:readline/promises';
import { extractCode, isPublicCase, needsSecondCompany, validateTestCode, wantsHumanJudgement } from '../compiler/validate.js';
import type { Config } from '../config.js';
import type { Vault } from '../crypto/vault.js';
import type { Db } from '../db/index.js';
import { parseDocument } from '../docs/index.js';
import { MissingInbox, ResendInbox, type Inbox } from '../inbox/resendInbox.js';
import { writeReports } from '../report/files.js';
import { TenantRegistry, type Application } from '../registry/service.js';
import { runApplication, selectScenarios } from '../run/pipeline.js';
import { ScenarioStore } from '../scenarios/store.js';

export interface CliServices {
  db: Db;
  vault: Vault;
  config: Config;
  out: (line: string) => void;
  /** Replaceable in tests. */
  makeLlm?: () => LlmClient;
  makeInbox?: () => Inbox;
  readSecret?: (prompt: string) => Promise<string>;
  readLine?: (prompt: string) => Promise<string>;
  /** Folder for evidence and reports. */
  dataDir?: string;
}

const list = (v: string) => v.split(',').map((s) => s.trim()).filter(Boolean);
const posInt = (v: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError('Must be a whole number of 1 or more.');
  return n;
};

export function buildProgram(svc: CliServices): Command {
  const { db, vault, config, out } = svc;
  const dataDir = svc.dataDir ?? './qa-data';
  const program = new Command('qa').description('Deemona QA engine').exitOverride().configureOutput({
    writeOut: (s) => out(s.trimEnd()),
    writeErr: (s) => out(s.trimEnd()),
  });
  program.option('--tenant <name-or-id>', 'Workspace to use (not needed if you have only one)', process.env.QA_TENANT);

  async function tenantId(): Promise<string> {
    const want = program.opts().tenant as string | undefined;
    const { rows } = await db.query<{ id: string; name: string }>('SELECT id, name FROM tenants ORDER BY created_at');
    if (!rows.length) throw new Error('No workspace exists yet. Run: npm run bootstrap -- "Deemona" you@example.com');
    if (want) {
      const hit = rows.find((r) => r.id === want || r.name.toLowerCase() === want.toLowerCase());
      if (!hit) throw new Error(`No workspace "${want}". Available: ${rows.map((r) => r.name).join(', ')}.`);
      return hit.id;
    }
    if (rows.length > 1) throw new Error(`Several workspaces exist (${rows.map((r) => r.name).join(', ')}). Add --tenant <name>.`);
    return rows[0]!.id;
  }
  const registry = async () => new TenantRegistry(db, vault, await tenantId());

  async function findApp(nameOrId: string): Promise<{ app: Application; tenant: string }> {
    const tenant = await tenantId();
    const apps = await new TenantRegistry(db, vault, tenant).listApplications();
    const app = apps.find((a) => a.id === nameOrId || a.name.toLowerCase() === nameOrId.toLowerCase());
    if (!app) throw new Error(`No application "${nameOrId}". Registered: ${apps.map((a) => a.name).join(', ') || '(none)'}.`);
    return { app, tenant };
  }

  const llm = (): LlmClient => {
    if (svc.makeLlm) return svc.makeLlm();
    if (!config.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set in .env, so tests cannot be compiled.');
    return new AnthropicLlm(config.ANTHROPIC_API_KEY, config.QA_AI_MODEL);
  };
  const inbox = (): Inbox => {
    if (svc.makeInbox) return svc.makeInbox();
    if (config.RESEND_API_KEY && config.QA_INBOX_DOMAIN) {
      return new ResendInbox({ apiKey: config.RESEND_API_KEY, domain: config.QA_INBOX_DOMAIN });
    }
    return new MissingInbox();
  };
  const browserOpts = () => ({
    chromePath: config.QA_CHROME_PATH,
    noSandbox: Boolean(config.QA_NO_SANDBOX),
  });

  // ---- applications ----------------------------------------------------
  const appCmd = program.command('app').description('Register and list applications');
  appCmd
    .command('add <name> <url>')
    .option('--env <environment>', 'staging, production, ...', 'staging')
    .option('--stack <text>', 'for example "React + Express"')
    .option('--login-path <path>', 'sign-in page path', '/login')
    .option('--success-url <text>', 'part of the URL you land on after signing in, e.g. /dashboard')
    .action(async (name: string, url: string, o) => {
      const app = await (await registry()).createApplication({
        name, baseUrl: url, environment: o.env, stack: o.stack,
        loginRecipe: { path: o.loginPath, ...(o.successUrl ? { successUrlContains: o.successUrl } : {}) },
      });
      out(`Registered ${app.name} (${app.baseUrl}).`);
    });
  appCmd.command('list').action(async () => {
    const apps = await (await registry()).listApplications();
    if (!apps.length) out('No applications yet. Add one: qa app add "Finance OS" https://...');
    for (const a of apps) out(`${a.name}  ${a.baseUrl}  [${a.environment}]`);
  });
  appCmd
    .command('login <app>')
    .description('Change how the engine signs in to the app')
    .option('--path <path>').option('--username-selector <css>').option('--password-selector <css>')
    .option('--submit-selector <css>').option('--success-url <text>')
    .action(async (name: string, o) => {
      const { app, tenant } = await findApp(name);
      const loginRecipe = {
        ...app.loginRecipe,
        ...(o.path && { path: o.path }),
        ...(o.usernameSelector && { usernameSelector: o.usernameSelector }),
        ...(o.passwordSelector && { passwordSelector: o.passwordSelector }),
        ...(o.submitSelector && { submitSelector: o.submitSelector }),
        ...(o.successUrl && { successUrlContains: o.successUrl }),
      };
      await new TenantRegistry(db, vault, tenant).updateApplication(app.id, { loginRecipe });
      out(`Sign-in settings for ${app.name}: ${JSON.stringify(loginRecipe)}`);
    });

  appCmd
    .command('notes <app> [text...]')
    .description('Hints for the AI about this app (page names, quirks). Use --file to read from a text file.')
    .option('--file <path>')
    .action(async (name: string, text: string[], o) => {
      const { app, tenant } = await findApp(name);
      const body = o.file ? await (await import('node:fs/promises')).readFile(o.file, 'utf8') : text.join(' ');
      await new TenantRegistry(db, vault, tenant).updateApplication(app.id, { notes: body.trim().slice(0, 6000) });
      out(`Saved ${body.trim().length} characters of notes for ${app.name}.`);
    });
  appCmd
    .command('url <app> <url>')
    .description('Change the address the engine tests')
    .action(async (name: string, url: string) => {
      const { app, tenant } = await findApp(name);
      await new TenantRegistry(db, vault, tenant).updateApplication(app.id, { baseUrl: url });
      out(`${app.name} now points at ${url}.`);
    });

  program
    .command('explore <app>')
    .description('Sign in once and record the real pages and controls, so compiled tests stop guessing')
    .option('--as <label>', 'which test account to explore with', 'A-owner')
    .option('--max-pages <n>', 'most pages to visit', posInt, 30)
    .option('--show', 'print the map')
    .option('--headed', 'show the browser window (this is the default)')
    .option('--headless', 'hide the browser window (some apps refuse to sign in this way)')
    .action(async (name: string, o) => {
      const { app, tenant } = await findApp(name);
      const logins = await new TenantRegistry(db, vault, tenant).loadLoginsForRun(app.id);
      const login = logins[o.as];
      if (!login) throw new Error(`No stored test account "${o.as}". Add it with: qa cred set ${name} ${o.as}`);
      out(`Exploring ${app.baseUrl} as ${o.as}. This only opens pages; it does not click buttons.`);
      const map = await exploreApp({
        baseUrl: app.baseUrl, login, loginLabel: o.as, loginRecipe: app.loginRecipe, maxPages: o.maxPages,
        onPage: (p) => out(`  visited ${p}`), headless: Boolean(o.headless) && !o.headed, debugDir: path.join(dataDir, 'debug'), ...browserOpts(),
      });
      if (!map) throw new Error('Nothing was found after signing in. Check the sign-in settings (qa app login ...).');
      await new TenantRegistry(db, vault, tenant).updateApplication(app.id, { siteMap: map });
      out(`Saved a map of ${map.split('\nPAGE ').length} pages. Recompile with --force so tests use it.`);
      if (o.show) out(map);
    });

  // ---- credentials -----------------------------------------------------
  const cred = program.command('cred').description('Test accounts (stored encrypted, never shown again)');
  cred
    .command('set <app> <label>')
    .description('Store a test login, e.g. label A-owner. Use a dedicated test account only.')
    .option('--username <email>')
    .option('--password-env <VAR>', 'read the password from this environment variable instead of prompting')
    .action(async (name: string, label: string, o) => {
      const { app, tenant } = await findApp(name);
      const username = o.username ?? (await (svc.readLine ?? defaultReadLine)(`Username/email for ${label}: `));
      const password = o.passwordEnv
        ? process.env[o.passwordEnv]
        : await (svc.readSecret ?? defaultReadSecret)(`Password for ${label} (hidden): `);
      if (!username || !password) throw new Error('Both a username and a password are needed.');
      await new TenantRegistry(db, vault, tenant).saveCredential(app.id, label, { username, password });
      out(`Saved test account ${label} for ${app.name}.`);
    });
  cred.command('list <app>').action(async (name: string) => {
    const { app, tenant } = await findApp(name);
    const creds = await new TenantRegistry(db, vault, tenant).listCredentials(app.id);
    if (!creds.length) out('No test accounts yet.');
    for (const c of creds) out(c.label);
  });

  // ---- documents -------------------------------------------------------
  program
    .command('import <app> <file>')
    .description('Read a scenario document (.pdf, .docx, .xlsx, .md) and store its cases')
    .option('--remove-missing', 'delete stored cases that are no longer in the document')
    .action(async (name: string, file: string, o) => {
      const { app, tenant } = await findApp(name);
      const parsed = await parseDocument(file);
      for (const w of parsed.warnings) out(`Warning: ${w}`);
      if (!parsed.scenarios.length) throw new Error('No test cases were found in that document. Expected tables with ID, Steps and Expected columns.');
      const sum = await new ScenarioStore(db, tenant).importScenarios(app.id, parsed.scenarios, { removeMissing: o.removeMissing });
      out(`Read ${parsed.scenarios.length} cases from the document.`);
      out(`New ${sum.added.length}, changed ${sum.changed.length}, unchanged ${sum.unchanged}.`);
      if (sum.changed.length) out(`Changed cases need recompiling and re-approval: ${sum.changed.slice(0, 20).join(', ')}${sum.changed.length > 20 ? ', ...' : ''}`);
      if (sum.removed.length) out(`${sum.removed.length} stored case(s) are not in this document${o.removeMissing ? ' and were removed' : ' (kept; use --remove-missing to delete)'}.`);
    });

  // ---- compile / review / approve -------------------------------------
  program
    .command('compile <app>')
    .description('Have the AI write test code for cases that have none (or changed)')
    .option('--ids <list>', 'only these case IDs', list)
    .option('--section <list>', 'only sections or ID prefixes containing these words', list)
    .option('--force', 'recompile even if up to date')
    .option('--trial', 'also run each new test once against the real app and let the AI fix locator mistakes')
    .option('--headless', 'hide the browser window during --trial (some apps refuse to sign in this way)')
    .option('--attempts <n>', 'attempts per case', posInt, 3)
    .option('--concurrency <n>', 'cases compiled at once', posInt, 3)
    .action(async (name: string, o) => {
      const { app, tenant } = await findApp(name);
      const all = await new ScenarioStore(db, tenant).list(app.id);
      const scenarios = selectScenarios(all, o.ids, o.section);
      if (!scenarios.length) throw new Error('No cases match. Import a document first, or check --ids / --section.');
      const reg = new TenantRegistry(db, vault, tenant);
      const logins = await reg.loadLoginsForRun(app.id);
      let trial: Awaited<ReturnType<typeof makeTrialRunner>> | undefined;
      if (o.trial) {
        trial = await makeTrialRunner({ baseUrl: app.baseUrl, logins, loginRecipe: app.loginRecipe, inbox: inbox(), headless: Boolean(o.headless), ...browserOpts() });
      }
      try {
        if (!app.siteMap) out('Tip: run "qa explore" first. Without a map of the real pages the AI has to guess page names and many tests will fail.');
        const summary = await compileAll({
          store: new CompiledTestStore(db, tenant),
          applicationId: app.id,
          scenarios,
          force: o.force,
          concurrency: o.trial ? 1 : o.concurrency,
          options: {
            llm: llm(), appName: app.name, baseUrl: app.baseUrl, stack: app.stack,
            loginLabels: Object.keys(logins), siteMap: app.siteMap, notes: app.notes, recordings: await new RecordingStore(db, tenant).all(app.id), maxAttempts: o.attempts, dryRun: trial?.dryRun,
          },
          onProgress: (r, done, total) => out(`[${done}/${total}] ${r.scenarioId}: ${r.result}${r.note ? ` (${r.note})` : ''}`),
        });
        out(`Compiled ${summary.compiled}, need attention ${summary.needsAttention}, failed ${summary.failed}, already up to date ${summary.skipped}.`);
        out(`AI usage: ${summary.inputTokens} input tokens, ${summary.outputTokens} output tokens.`);
        if (summary.compiled + summary.needsAttention) out('Next: review the code ("qa review") and approve it ("qa approve").');
      } finally {
        await trial?.close();
      }
    });

  program
    .command('record <app> <case>')
    .description('Do a test case by hand once while the recorder watches; "compile" then builds the test from it')
    .option('--as <label>', 'which stored test account to sign in as', 'A-owner')
    .option('--file <path>', 'use code already copied from the recorder panel instead of recording now')
    .action(async (name: string, caseId: string, o) => {
      const { app, tenant } = await findApp(name);
      const scenarios = await new ScenarioStore(db, tenant).list(app.id);
      const sc = scenarios.find((s) => s.id.toLowerCase() === caseId.toLowerCase());
      if (!sc) throw new Error(`No case "${caseId}" for ${app.name}. Check the ID (for example SMOKE-04).`);
      const logins = await new TenantRegistry(db, vault, tenant).loadLoginsForRun(app.id);
      if (!logins[o.as]) throw new Error(`No stored test account "${o.as}". Available: ${Object.keys(logins).join(', ') || 'none'}.`);
      out(`Case ${sc.id}`);
      out(`  Steps:    ${sc.steps}`);
      out(`  Expected: ${sc.expected}`);
      out('');
      let raw: string;
      if (o.file) {
        raw = await readFile(o.file, 'utf8');
      } else {
        out('Record this on the QA test company only, never on a real company.');
        raw = await recordFlow({
          baseUrl: app.baseUrl, logins, loginLabel: o.as, loginRecipe: app.loginRecipe,
          workDir: path.join(dataDir, 'recording'), say: out, ...browserOpts(),
        });
      }
      const rawFile = path.join(dataDir, 'recording', 'last-raw.txt');
      await mkdir(path.dirname(rawFile), { recursive: true });
      await writeFile(rawFile, raw);
      let steps: string;
      try {
        steps = extractRecordedSteps(raw, app.baseUrl);
      } catch (e) {
        out(`The recorder wrote ${raw.length} characters. First part of it:`);
        out(raw.slice(0, 1200) || '(empty)');
        out(`Full text saved at ${rawFile}`);
        throw e;
      }
      out('');
      out('Recorded steps:');
      out(steps);
      out('');
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const generic = /^every part of the check holds/i.test(sc.expected.trim());
      let answer = '';
      for (;;) {
        answer = (await rl.question(generic
          ? 'What must be true at the end? Write one sentence, for example "The invoice I created shows status Paid and amount 1,000,000".\n> '
          : `What must be true at the end? (Enter = "${sc.expected.slice(0, 80)}")\n> `)).trim();
        if (answer || !generic) break;
        out('This case has no specific expected result in the document, so please type one sentence.');
      }
      rl.close();
      await new RecordingStore(db, tenant).save(app.id, { scenarioId: sc.id, steps, mustProve: answer || sc.expected, loginLabel: o.as });
      out(`Saved the recording for ${sc.id}. Next: qa compile ${name} --ids ${sc.id} --force --trial`);
    });

  program
    .command('export-test <app> <case>')
    .description('Write the stored test code of a case to a file so you can edit it')
    .option('--out <file>', 'file to write (default: <case>.test.js)')
    .action(async (name: string, caseId: string, o) => {
      const { app, tenant } = await findApp(name);
      const cur = await new CompiledTestStore(db, tenant).currentFor(app.id);
      const row = [...cur.values()].find((c) => c.scenarioId.toLowerCase() === caseId.toLowerCase());
      if (!row) throw new Error(`No stored test for ${caseId}. Compile it first.`);
      const file = o.out ?? `${row.scenarioId}.test.js`;
      await writeFile(file, row.code + '\n');
      out(`Wrote ${file}. Edit it, then: qa import-test ${name} ${row.scenarioId} ${file}`);
    });

  program
    .command('import-test <app> <case> <file>')
    .description('Store test code you wrote or edited by hand for a case (it still needs review and approval)')
    .action(async (name: string, caseId: string, file: string) => {
      const { app, tenant } = await findApp(name);
      const sc = (await new ScenarioStore(db, tenant).list(app.id)).find((s) => s.id.toLowerCase() === caseId.toLowerCase());
      if (!sc) throw new Error(`No case "${caseId}" for ${app.name}.`);
      const code = extractCode(await readFile(file, 'utf8'));
      const text = `${sc.steps} ${sc.expected}`;
      const check = validateTestCode(code, { allowNeedsReview: wantsHumanJudgement(text), requireLogin: !isPublicCase(text), requireSecondCompany: needsSecondCompany(text) });
      if (!check.ok) throw new Error(`The code breaks the test rules:\n- ${check.errors.join('\n- ')}`);
      await new CompiledTestStore(db, tenant).save(app.id, {
        scenarioId: sc.id, sourceHash: sc.sourceHash, code, model: 'human', attempts: 0, note: 'Written or edited by a person.',
      });
      out(`Stored the code for ${sc.id}. It is waiting for review: qa review ${name} --ids ${sc.id}`);
    });

  program
    .command('review <app>')
    .description('Show the compiled code waiting for approval')
    .option('--ids <list>', 'only these case IDs', list)
    .option('--all', 'include approved and rejected tests')
    .action(async (name: string, o) => {
      const { app, tenant } = await findApp(name);
      const current = await new CompiledTestStore(db, tenant).currentFor(app.id);
      const rows = [...current.values()].filter((c) => (o.ids ? o.ids.map((i: string) => i.toUpperCase()).includes(c.scenarioId.toUpperCase()) : o.all || c.status === 'pending_review'));
      if (!rows.length) out('Nothing to review.');
      const scenarios = new Map((await new ScenarioStore(db, tenant).list(app.id)).map((s) => [s.id, s]));
      for (const c of rows.sort((a, b) => a.scenarioId.localeCompare(b.scenarioId, undefined, { numeric: true }))) {
        const s = scenarios.get(c.scenarioId);
        out(`\n=== ${c.scenarioId} [${c.status}] ===`);
        if (s) out(`Steps:    ${s.steps}\nExpected: ${s.expected}`);
        if (c.note) out(`Note:     ${c.note}`);
        out(`--- code ---\n${c.code}`);
      }
    });

  for (const [verb, status] of [['approve', 'approved'], ['reject', 'rejected']] as const) {
    program
      .command(`${verb} <app>`)
      .description(`${verb === 'approve' ? 'Approve' : 'Reject'} compiled tests after reading them`)
      .option('--ids <list>', 'case IDs', list)
      .option('--all-pending', 'every test still waiting for review')
      .option('--by <name>', 'who is approving', os.userInfo().username)
      .action(async (name: string, o) => {
        if (!o.ids && !o.allPending) throw new Error(`Say which tests: --ids AR-01,AR-02 or --all-pending.`);
        const { app, tenant } = await findApp(name);
        const n = await new CompiledTestStore(db, tenant).setStatus(app.id, o.allPending ? 'all_pending' : o.ids, status, o.by);
        out(`${n} test(s) ${status}.`);
      });
  }

  // ---- status ----------------------------------------------------------
  program.command('status <app>').action(async (name: string) => {
    const { app, tenant } = await findApp(name);
    const scenarios = await new ScenarioStore(db, tenant).list(app.id);
    const compiled = await new CompiledTestStore(db, tenant).currentFor(app.id);
    const count = (s: string) => [...compiled.values()].filter((c) => c.status === s).length;
    out(`${app.name}: ${scenarios.length} cases, ${compiled.size} compiled (${count('approved')} approved, ${count('pending_review')} waiting, ${count('rejected')} rejected), ${scenarios.length - compiled.size} not compiled.`);
  });

  // ---- run / report ----------------------------------------------------
  program
    .command('run <app>')
    .description('Run approved tests and write a report')
    .option('--ids <list>', 'only these case IDs', list)
    .option('--section <list>', 'only sections or ID prefixes containing these words, e.g. smoke,AUTH', list)
    .option('--include-pending', 'also run tests nobody has approved yet (trial runs only)')
    .option('--seed <file>', 'JSON seed plan to prepare test data first')
    .option('--concurrency <n>', 'browsers at once. Cases that change data (create, edit, delete) still run one at a time, after the rest', posInt, 1)
    .option('--headed', 'show the browser window (this is the default)')
    .option('--headless', 'hide the browser window (some apps refuse to sign in this way)')
    .option('--timeout-seconds <n>', 'longest a single case may take', posInt, 120)
    .action(async (name: string, o) => {
      const { app, tenant } = await findApp(name);
      let seedPlan: unknown;
      if (o.seed) seedPlan = JSON.parse(await (await import('node:fs/promises')).readFile(o.seed, 'utf8'));
      const evidenceDir = path.join(dataDir, 'evidence');
      const notCompiledLines: string[] = [];
      const result = await runApplication({
        db, vault, tenantId: tenant, applicationId: app.id, evidenceDir,
        ids: o.ids, sections: o.section, includePending: o.includePending, seedPlan,
        inbox: inbox(), concurrency: o.concurrency, scenarioTimeoutMs: o.timeoutSeconds * 1000, headless: Boolean(o.headless) && !o.headed, ...browserOpts(),
        onResult: (r) => {
          // Cases that have no compiled test yet are only counted, so real results are not buried.
          const line = `${r.scenarioId.padEnd(12)} ${r.status.toUpperCase().padEnd(13)} ${r.status === 'pass' ? '' : r.message.slice(0, 900)}`;
          if (r.status === 'not_run' && /No compiled test yet/.test(r.message)) { notCompiledLines.push(line); return; }
          out(line);
        },
      });
      for (const l of result.seedLog) out(`seed: ${l}`);
      const files = await writeReports(db, tenant, result.runId, path.join(dataDir, 'reports'), app.name);
      const c = result.summary.counts;
      if (notCompiledLines.length > 10) out(`\n${notCompiledLines.length} case(s) have no compiled test yet and were not run.`);
      else for (const l of notCompiledLines) out(l);
      if (result.parallel.workers > 1) out(`\nRan with ${result.parallel.workers} browsers at once.${result.parallel.alone.length ? ` ${result.parallel.alone.length} case(s) change data and ran one at a time: ${result.parallel.alone.slice(0, 12).join(', ')}${result.parallel.alone.length > 12 ? ', …' : ''}.` : ''}`);
      out(`\nPass ${c.pass}, Fail ${c.fail}, Blocked ${c.blocked}, Needs review ${c.needs_review}, Not run ${c.not_run}.`);
      out(`Report: ${files.html}`);
      if (c.fail || c.blocked) process.exitCode = 1;
    });

  program
    .command('dashboard')
    .description('Start the QA dashboard on this computer and open it in your browser')
    .option('--port <n>', 'port to listen on', posInt, 4200)
    .option('--no-open', 'do not open the browser automatically')
    .action(async (o) => {
      const { composeDashboard } = await import('../api/compose.js');
      const port: number = o.port;
      const { app: dash, mailer, publicUrl, scheduler, notifier, billing, reportScheduler, retention } = composeDashboard({ db, vault, config, dataDir, port, inbox, browserOpts });
      // Only this computer can reach it.
      const server = dash.listen(port, config.QA_HOST ?? '127.0.0.1');
      await new Promise<void>((resolve, reject) => {
        server.once('listening', () => resolve());
        server.once('error', reject);
      });
      const url = `http://127.0.0.1:${port}`;
      out(`QA dashboard: ${url}`);
      if (mailer.kind === 'console') out('Email is not set up (RESEND_API_KEY and QA_MAIL_FROM), so sign-up and reset links will be printed in this window instead of emailed.');
      if (publicUrl !== url) out(`Emailed links will point to ${publicUrl}.`);
      scheduler.start();
  notifier.start(); billing.start();
      reportScheduler.start();
      retention.start();
      out('Scheduled runs start by themselves while this window stays open and the computer is awake.');
      out('Leave this window open while you use it. Press Ctrl+C to stop. (The command line cannot be used at the same time.)');
      if (o.open) {
        const { spawn } = await import('node:child_process');
        const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
        try { spawn(cmd as string, args as string[], { stdio: 'ignore', detached: true }).unref(); } catch { /* the address is printed above */ }
      }
      await new Promise<void>((resolve) => {
        const stop = () => { scheduler.stop();
    notifier.stop(); billing.stop(); reportScheduler.stop(); retention.stop(); server.close(); resolve(); };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
    });

  const userCmd = program.command('user').description('People who can sign in to the dashboard');
  userCmd
    .command('list')
    .description('Show everyone and whether they can sign in yet')
    .action(async () => {
      const rows = (
        await db.query<any>(
          `SELECT u.email, u.role, u.password_hash IS NOT NULL AS has_password, u.email_verified_at IS NOT NULL AS verified, u.disabled_at IS NOT NULL AS disabled, t.name AS workspace
             FROM users u JOIN tenants t ON t.id = u.tenant_id ORDER BY t.name, u.email`,
        )
      ).rows;
      if (!rows.length) out('No users yet. Run: npm run bootstrap -- "Deemona" you@example.com');
      for (const r of rows) out(`${String(r.email).padEnd(36)} ${String(r.role).padEnd(8)} ${String(r.workspace).padEnd(20)} ${r.disabled ? 'disabled' : !r.has_password ? 'no password yet' : !r.verified ? 'email not confirmed' : 'can sign in'}`);
    });
  userCmd
    .command('set-password <email>')
    .description('Choose a password for a person (use this once for the owner created by bootstrap)')
    .action(async (emailArg: string) => {
      const { AuthService, AuthError } = await import('../auth/service.js');
      const { ConsoleMailer } = await import('../auth/mailer.js');
      const readSecret = svc.readSecret ?? defaultReadSecret;
      const first = await readSecret('New password (10 or more characters): ');
      const second = await readSecret('Type it again: ');
      if (first !== second) throw new Error('The two passwords are different. Nothing was changed.');
      try {
        await new AuthService(db, new ConsoleMailer(), { publicUrl: 'http://127.0.0.1', allowRegistration: false }).setPasswordByEmail(emailArg, first);
      } catch (e) {
        if (e instanceof AuthError) throw new Error(e.message);
        throw e;
      }
      out(`Password set for ${emailArg}. They can sign in to the dashboard now.`);
    });

  program
    .command('report <app>')
    .description('Rewrite the report for a run (latest by default)')
    .option('--run <id>')
    .action(async (name: string, o) => {
      const { app, tenant } = await findApp(name);
      const runId =
        o.run ??
        (await db.query<{ id: string }>('SELECT id FROM runs WHERE tenant_id = $1 AND application_id = $2 ORDER BY created_at DESC LIMIT 1', [tenant, app.id])).rows[0]?.id;
      if (!runId) throw new Error('This application has no runs yet.');
      const files = await writeReports(db, tenant, runId, path.join(dataDir, 'reports'), app.name);
      out(`Report: ${files.html}`);
    });

  return program;
}

async function defaultReadLine(prompt: string): Promise<string> {
  const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(prompt)).trim();
  } finally {
    rl.close();
  }
}

async function defaultReadSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) throw new Error('A hidden password prompt needs a real terminal. Use --password-env VAR instead.');
  process.stdout.write(prompt);
  return new Promise((resolve) => {
    let buf = '';
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    const onData = (ch: string) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n' || c === '\u0004') {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.off('data', onData);
          process.stdout.write('\n');
          resolve(buf);
          return;
        }
        if (c === '\u0003') process.exit(130);
        if (c === '\u007f' || c === '\b') buf = buf.slice(0, -1);
        else buf += c;
      }
    };
    process.stdin.on('data', onData);
  });
}
