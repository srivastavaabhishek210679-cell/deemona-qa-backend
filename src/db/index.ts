import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

/**
 * Minimal database interface so the same code runs on embedded Postgres
 * (PGlite, for local development and tests) and on a real Postgres server
 * (Neon, Render, etc.) in production.
 */
export interface Db {
  query<T = Record<string, any>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /** Run several statements with no parameters (used by migrations). */
  exec(sql: string): Promise<void>;
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

class PgliteDb implements Db {
  constructor(private readonly pg: PGlite | any) {}

  async query<T>(sql: string, params: unknown[] = []) {
    const res = await this.pg.query(sql, params);
    return { rows: res.rows as T[] };
  }
  async exec(sql: string) {
    await this.pg.exec(sql);
  }
  async tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    return this.pg.transaction(async (t: any) => fn(new PgliteDb(t)));
  }
  async close() {
    if (typeof this.pg.close === 'function') await this.pg.close();
  }
}

class PgDb implements Db {
  constructor(private readonly client: pg.Pool | pg.PoolClient, private readonly owned: boolean) {}

  async query<T>(sql: string, params: unknown[] = []) {
    const res = await this.client.query(sql, params as any[]);
    return { rows: res.rows as T[] };
  }
  async exec(sql: string) {
    await this.client.query(sql);
  }
  async tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    const pool = this.client as pg.Pool;
    const conn = await pool.connect();
    try {
      await conn.query('BEGIN');
      const out = await fn(new PgDb(conn, false));
      await conn.query('COMMIT');
      return out;
    } catch (err) {
      await conn.query('ROLLBACK');
      throw err;
    } finally {
      conn.release();
    }
  }
  async close() {
    if (this.owned) await (this.client as pg.Pool).end();
  }
}

/** Embedded Postgres. Pass a directory to persist, or nothing for in-memory. */
export async function openPglite(dataDir?: string): Promise<Db> {
  const instance = dataDir ? new PGlite(dataDir) : new PGlite();
  await instance.waitReady;
  return new PgliteDb(instance);
}

export function openPostgres(connectionString: string): Db {
  const pool = new pg.Pool({ connectionString, max: 10 });
  return new PgDb(pool, true);
}

export async function openDb(databaseUrl: string | undefined, localDir = './pgdata'): Promise<Db> {
  return databaseUrl ? openPostgres(databaseUrl) : openPglite(localDir);
}
