import type { Db } from '../db/index.js';
import { sectionSchemas, SECTIONS, type Section, type SectionValue } from './schema.js';

/** Reads one section, filling in defaults. A stored value that no longer fits falls back to the defaults. */
export async function getSection<S extends Section>(db: Db, tenantId: string, s: S): Promise<SectionValue<S>> {
  const r = (await db.query(`SELECT body FROM org_settings WHERE tenant_id = $1 AND section = $2`, [tenantId, s])).rows[0] as any;
  const p = sectionSchemas[s].safeParse(r?.body ?? {});
  return (p.success ? p.data : sectionSchemas[s].parse({})) as SectionValue<S>;
}

export async function getAll(db: Db, tenantId: string): Promise<{ [K in Section]: SectionValue<K> }> {
  const rows = (await db.query(`SELECT section, body FROM org_settings WHERE tenant_id = $1`, [tenantId])).rows as any[];
  const by = new Map(rows.map((r) => [r.section as string, r.body]));
  const out: Record<string, unknown> = {};
  for (const s of SECTIONS) {
    const p = sectionSchemas[s].safeParse(by.get(s) ?? {});
    out[s] = p.success ? p.data : sectionSchemas[s].parse({});
  }
  return out as { [K in Section]: SectionValue<K> };
}

export async function putSection<S extends Section>(db: Db, tenantId: string, s: S, value: SectionValue<S>, by: string): Promise<void> {
  await db.query(`INSERT INTO org_settings (tenant_id, section, body, updated_by, updated_at) VALUES ($1,$2,$3,$4,now())
    ON CONFLICT (tenant_id, section) DO UPDATE SET body = EXCLUDED.body, updated_by = EXCLUDED.updated_by, updated_at = now()`, [tenantId, s, JSON.stringify(value), by]);
}

/** The keys whose values differ, for the audit log. */
export function changedKeys(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}
