import 'dotenv/config';
import path from 'node:path';
import { composeDashboard } from './api/compose.js';
import { loadConfig, requireMasterKey } from './config.js';
import { openDb } from './db/index.js';
import { migrate } from './db/migrate.js';
import { Vault } from './crypto/vault.js';
import { MissingInbox, ResendInbox } from './inbox/resendInbox.js';

/** Starts the dashboard for a host such as Render: `npm start`. Everything comes from environment settings. */
async function main() {
  const cfg = loadConfig();
  const vault = new Vault(requireMasterKey(cfg));
  const db = await openDb(cfg.DATABASE_URL);
  const applied = await migrate(db);
  if (applied.length) console.log(`Applied migrations: ${applied.join(', ')}`);

  const { app, mailer, publicUrl, liveRecorder, scheduler, notifier, billing, reportScheduler, retention, integrations } = composeDashboard({
    db, vault, config: cfg, dataDir: process.env.QA_DATA_DIR ?? './qa-data', port: cfg.PORT,
    inbox: () => (cfg.RESEND_API_KEY && cfg.QA_INBOX_DOMAIN ? new ResendInbox({ apiKey: cfg.RESEND_API_KEY, domain: cfg.QA_INBOX_DOMAIN }) : new MissingInbox()),
    browserOpts: () => ({ chromePath: cfg.QA_CHROME_PATH, noSandbox: Boolean(cfg.QA_NO_SANDBOX) }),
  });
  const host = cfg.QA_HOST ?? '127.0.0.1';
  const server = app.listen(cfg.PORT, host, () => {
    console.log(`Deemona QA dashboard listening on ${host}:${cfg.PORT} (public address ${publicUrl}, email via ${mailer.kind})`);
  });
  // Scheduled runs and scheduled report emails. Before this, a hosted copy never started its schedules.
  scheduler.start();
  notifier.start(); billing.start();
  reportScheduler.start();
  retention.start();
  const stopSync = integrations.startTimer();

  const shutdown = async () => {
    scheduler.stop();
    notifier.stop(); billing.stop();
    reportScheduler.stop();
    retention.stop();
    stopSync();
    server.close();
    await liveRecorder.shutdown();
    await db.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
