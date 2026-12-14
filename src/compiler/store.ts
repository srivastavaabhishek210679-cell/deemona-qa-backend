import type { Db } from '../db/index.js';

export type CompiledStatus = 'pending_review' | 'approved' | 'rejected';
export type TestKind = 'browser' | 'api' | 'visual';

export interface CompiledTestRow {
  scenarioId: string;
  sourceHash: string;
  code: string;
  model: string;
  attempts: number;
  status: CompiledStatus;
  note: string;
  kind: TestKind;
}

const fromRow = (r: any): CompiledTestRow => ({
  scenarioId: r.scenario_external_id,
  sourceHash: r.source_hash,
  code: r.code,
  model: r.model,
  attempts: r.attempts,
  status: r.status,
  note: r.note,
  kind: (r.kind ?? 'browser') as TestKind,
});

/**
 * Compiled test code for one tenant. A compiled test is only ever used for the exact scenario wording
 * (source_hash) it was written from, so editing the document makes the old code stale automatically.
 */
export class CompiledTestStore {
  constructor(private readonly db: Db, private readonly tenantId: string) {}

  /** Latest compiled test for each scenario whose hash still matches the current scenario. */
  async currentFor(applicationId: string): Promise<Map<string, CompiledTestRow>> {
    const { rows } = await this.db.query(
      `SELECT DISTINCT ON (c.scenario_external_id) c.*
         FROM compiled_tests c
         JOIN scenarios s ON s.application_id = c.application_id
          AND s.external_id = c.scenario_external_id AND s.source_hash = c.source_hash
        WHERE c.tenant_id = $1 AND c.application_id = $2
        ORDER BY c.scenario_external_id, c.created_at DESC`,
      [this.tenantId, applicationId],
    );
    return new Map(rows.map((r) => [r.scenario_external_id as string, fromRow(r)]));
  }

  async save(
    applicationId: string,
    t: { scenarioId: string; sourceHash: string; code: string; model: string; attempts: number; note?: string; kind?: TestKind },
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO compiled_tests (tenant_id, application_id, scenario_external_id, source_hash, code, model, attempts, note, kind)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (application_id, scenario_external_id, source_hash) DO UPDATE SET
         code = EXCLUDED.code, model = EXCLUDED.model, attempts = EXCLUDED.attempts, kind = EXCLUDED.kind,
         note = EXCLUDED.note, status = 'pending_review', approved_by = NULL, approved_at = NULL`,
      [this.tenantId, applicationId, t.scenarioId, t.sourceHash, t.code, t.model, t.attempts, t.note ?? '', t.kind ?? 'browser'],
    );
  }

  /** Approve or reject current compiled tests. Returns how many rows changed. */
  async setStatus(
    applicationId: string,
    ids: string[] | 'all_pending',
    status: 'approved' | 'rejected',
    by: string,
  ): Promise<number> {
    const current = await this.currentFor(applicationId);
    const targets = [...current.values()].filter((c) =>
      ids === 'all_pending' ? c.status === 'pending_review' : ids.includes(c.scenarioId),
    );
    for (const c of targets) {
      await this.db.query(
        `UPDATE compiled_tests SET status = $5, approved_by = $6, approved_at = now()
          WHERE tenant_id = $1 AND application_id = $2 AND scenario_external_id = $3 AND source_hash = $4`,
        [this.tenantId, applicationId, c.scenarioId, c.sourceHash, status, by],
      );
    }
    return targets.length;
  }
}
