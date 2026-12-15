import type { Db } from '../db/index.js';
import { audit } from '../access/audit.js';
import { getSection } from './store.js';

/**
 * Applies each workspace's retention policy: removes the stored screenshots, videos and traces of
 * old results (the results themselves stay), and deletes runs older than the run limit. The audit
 * log is never removed. Every clean-up that removes something is written to the audit log.
 */
export async function applyRetention(db: Db, now = new Date(), only?: string): Promise<{ tenantId: string; evidence: number; runs: number }[]> {
  const tenants = (await db.query(`SELECT tenant_id FROM org_settings WHERE section = 'retention' AND ($1::uuid IS NULL OR tenant_id = $1::uuid)`, [only ?? null])).rows as { tenant_id: string }[];
  const out = [];
  for (const { tenant_id: t } of tenants) {
    const r = await getSection(db, t, 'retention');
    let evidence = 0, runs = 0;
    if (r.evidenceDays > 0) {
      const cut = new Date(now.getTime() - r.evidenceDays * 86_400_000);
      evidence = (await db.query(`UPDATE evidence SET data = NULL, size = 0 WHERE tenant_id = $1 AND data IS NOT NULL AND kind IN ('screenshot','video','trace') AND created_at < $2 RETURNING id`, [t, cut])).rows.length;
    }
    if (r.runDays > 0) {
      const cut = new Date(now.getTime() - r.runDays * 86_400_000);
      runs = (await db.query(`DELETE FROM runs WHERE tenant_id = $1 AND status IN ('completed','cancelled','failed') AND created_at < $2 RETURNING id`, [t, cut])).rows.length;
    }
    if (evidence || runs) await audit(db, t, 'system', 'retention.cleaned', 'data retention', { evidence, runs, evidenceDays: r.evidenceDays, runDays: r.runDays });
    out.push({ tenantId: t, evidence, runs });
  }
  return out;
}

export class RetentionScheduler {
  private timer?: ReturnType<typeof setInterval>;
  constructor(private readonly db: Db) {}
  start(everyMs = 6 * 3600_000): void {
    if (this.timer) return;
    const go = () => void applyRetention(this.db).catch((e) => console.error('Retention clean-up failed:', e instanceof Error ? e.message : e));
    setTimeout(go, 60_000).unref?.();
    this.timer = setInterval(go, everyMs);
    this.timer.unref?.();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }
}
