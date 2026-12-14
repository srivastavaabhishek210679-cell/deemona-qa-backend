import 'dotenv/config';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';
import { TenantAdmin } from '../src/registry/service.js';

// Usage: npm run bootstrap -- "Deemona" owner@example.com
const [name, email] = process.argv.slice(2);
if (!name || !email) {
  console.error('Usage: npm run bootstrap -- "<workspace name>" <owner email>');
  process.exit(1);
}

const cfg = loadConfig();
const db = await openDb(cfg.DATABASE_URL);
await migrate(db);
const { tenantId, token } = await new TenantAdmin(db).createTenant(name, email);
console.log(`Workspace created: ${name} (${tenantId})`);
console.log('Owner API token (shown once, store it safely):');
console.log(token);
await db.close();
