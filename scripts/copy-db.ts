// Copies everything from your local database (./pgdata) to a Postgres server such as Neon.
//
//   $env:TARGET_DATABASE_URL = "<the Neon connection string>"   (PowerShell)
//   npm run copy-db
//
// The target must be empty. Nothing in the local database is changed.
// Stored test logins are encrypted with QA_MASTER_KEY: use the SAME key on the server.
import 'dotenv/config';
import { openPglite, openPostgres, type Db } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';

interface Col { column_name: string; data_type: string; udt_name: string }

/** Tables in an order where every table comes after the tables it refers to. */
export async function tableOrder(db: Db): Promise<string[]> {
  const tables = (await db.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'schema_migrations'`,
  )).rows.map((r) => r.table_name);
  const fks = (await db.query<{ child: string; parent: string }>(
    `SELECT c.relname AS child, p.relname AS parent
       FROM pg_constraint k
       JOIN pg_class c ON c.oid = k.conrelid
       JOIN pg_class p ON p.oid = k.confrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE k.contype = 'f' AND n.nspname = 'public'`,
  )).rows.filter((r) => r.child !== r.parent);
  const left = new Set(tables);
  const order: string[] = [];
  while (left.size) {
    const ready = [...left].filter((t) => fks.every((f) => f.child !== t || !left.has(f.parent)));
    if (!ready.length) throw new Error('Tables refer to each other in a circle: ' + [...left].join(', '));
    for (const t of ready.sort()) { order.push(t); left.delete(t); }
  }
  return order;
}

const q = (name: string) => '"' + name.replace(/"/g, '""') + '"';

export async function copyDatabase(src: Db, dst: Db, log: (m: string) => void = () => {}): Promise<Record<string, number>> {
  await migrate(src);
  await migrate(dst);
  const order = await tableOrder(src);
  for (const t of order) {
    const n = Number((await dst.query<{ n: string }>(`SELECT count(*) AS n FROM ${q(t)}`)).rows[0]!.n);
    if (n > 0) throw new Error(`The target database is not empty (table "${t}" has ${n} rows). Use a new, empty database.`);
  }
  const counts: Record<string, number> = {};
  await dst.tx(async (tx) => {
    for (const t of order) {
      const cols = (await src.query<Col>(
        `SELECT column_name, data_type, udt_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`, [t])).rows;
      const names = cols.map((c) => q(c.column_name)).join(', ');
      const marks = cols.map((_, i) => `$${i + 1}`).join(', ');
      const rows = (await src.query<Record<string, unknown>>(`SELECT ${names} FROM ${q(t)}`)).rows;
      for (const row of rows) {
        const vals = cols.map((c) => {
          const v = row[c.column_name];
          if (v == null) return null;
          if (c.udt_name === 'bytea') return Buffer.from(v as Uint8Array);
          if (c.udt_name === 'json' || c.udt_name === 'jsonb') return JSON.stringify(v);
          return v;
        });
        await tx.query(`INSERT INTO ${q(t)} (${names}) VALUES (${marks})`, vals);
      }
      counts[t] = rows.length;
      log(`${t}: ${rows.length} rows`);
    }
  });
  // Checks: every table has as many rows in the target as in the source.
  for (const t of order) {
    const n = Number((await dst.query<{ n: string }>(`SELECT count(*) AS n FROM ${q(t)}`)).rows[0]!.n);
    if (n !== counts[t]) throw new Error(`Row count differs for "${t}": ${counts[t]} copied, ${n} found.`);
  }
  return counts;
}

if (import.meta.url === new URL(process.argv[1] ?? '', 'file://').href || process.argv[1]?.endsWith('copy-db.ts')) {
  const target = process.env.TARGET_DATABASE_URL;
  if (!target) {
    console.error('Set TARGET_DATABASE_URL to the Postgres (Neon) connection string first.');
    process.exit(1);
  }
  const from = process.env.SOURCE_PGDATA ?? './pgdata';
  const src = await openPglite(from);
  const dst = openPostgres(target);
  try {
    const counts = await copyDatabase(src, dst, (m) => console.log(m));
    console.log(`\nDone. ${Object.values(counts).reduce((a, b) => a + b, 0)} rows copied from ${from}.`);
  } catch (e) {
    console.error('\nCopy failed, nothing was kept in the target: ' + (e as Error).message);
    process.exitCode = 1;
  } finally {
    await src.close();
    await dst.close();
  }
}
