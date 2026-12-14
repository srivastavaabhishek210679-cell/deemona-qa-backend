import type { Db } from '../db/index.js';
import type { ParsedScenario } from '../docs/types.js';

export interface StoredScenario {
  id: string; // external id, e.g. AR-05
  section: string;
  title: string;
  steps: string;
  expected: string;
  dependsOn: string[];
  sourceHash: string;
}

export interface ImportSummary {
  added: string[];
  changed: string[];
  unchanged: number;
  removed: string[];
}

const fromRow = (r: any): StoredScenario => ({
  id: r.external_id,
  section: r.section,
  title: r.title,
  steps: Array.isArray(r.steps) ? r.steps.join(' ') : String(r.steps ?? ''),
  expected: r.expected,
  dependsOn: r.depends_on ?? [],
  sourceHash: r.source_hash,
});

/** Scenarios imported from a document, for one tenant. */
export class ScenarioStore {
  constructor(private readonly db: Db, private readonly tenantId: string) {}

  /**
   * Makes the stored scenarios match the document. Scenarios that vanished from the document are
   * reported, and removed only when removeMissing is set (the default keeps history).
   */
  async importScenarios(
    applicationId: string,
    parsed: ParsedScenario[],
    opts: { removeMissing?: boolean } = {},
  ): Promise<ImportSummary> {
    return this.db.tx(async (t) => {
      const app = await t.query('SELECT 1 FROM applications WHERE tenant_id = $1 AND id = $2', [this.tenantId, applicationId]);
      if (!app.rows[0]) throw new Error('Application not found for this workspace.');
      const existing = new Map(
        (await t.query('SELECT external_id, source_hash FROM scenarios WHERE tenant_id = $1 AND application_id = $2', [
          this.tenantId,
          applicationId,
        ])).rows.map((r: any) => [r.external_id as string, r.source_hash as string]),
      );
      const summary: ImportSummary = { added: [], changed: [], unchanged: 0, removed: [] };
      for (const s of parsed) {
        const before = existing.get(s.id);
        if (before === s.sourceHash) {
          summary.unchanged++;
          continue;
        }
        await t.query(
          `INSERT INTO scenarios (tenant_id, application_id, external_id, section, title, steps, expected, depends_on, source_hash)
           VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9)
           ON CONFLICT (application_id, external_id) DO UPDATE SET
             section = EXCLUDED.section, title = EXCLUDED.title, steps = EXCLUDED.steps,
             expected = EXCLUDED.expected, depends_on = EXCLUDED.depends_on, source_hash = EXCLUDED.source_hash`,
          [this.tenantId, applicationId, s.id, s.section, s.title, JSON.stringify(s.steps), s.expected, s.dependsOn, s.sourceHash],
        );
        (before === undefined ? summary.added : summary.changed).push(s.id);
      }
      const incoming = new Set(parsed.map((s) => s.id));
      summary.removed = [...existing.keys()].filter((id) => !incoming.has(id));
      if (opts.removeMissing && summary.removed.length) {
        await t.query(
          'DELETE FROM scenarios WHERE tenant_id = $1 AND application_id = $2 AND external_id = ANY($3)',
          [this.tenantId, applicationId, summary.removed],
        );
      }
      return summary;
    });
  }

  async list(applicationId: string): Promise<StoredScenario[]> {
    const { rows } = await this.db.query(
      'SELECT * FROM scenarios WHERE tenant_id = $1 AND application_id = $2 ORDER BY created_at, external_id',
      [this.tenantId, applicationId],
    );
    return rows.map(fromRow);
  }
}
