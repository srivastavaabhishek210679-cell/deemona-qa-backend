import 'dotenv/config';
import { CommanderError } from 'commander';
import { buildProgram } from '../src/cli/index.js';
import { loadConfig, requireMasterKey } from '../src/config.js';
import { Vault } from '../src/crypto/vault.js';
import { openDb } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';

const config = loadConfig();
const vault = new Vault(requireMasterKey(config));
const db = await openDb(config.DATABASE_URL);
try {
  await migrate(db);
  await buildProgram({ db, vault, config, out: (l) => console.log(l) }).parseAsync(process.argv);
} catch (e) {
  if (e instanceof CommanderError) {
    process.exitCode = e.exitCode;
  } else {
    console.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
} finally {
  await db.close();
}
