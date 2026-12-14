import type { Db } from '../db/index.js';
import { makeScenario, extractDependencies, type ParsedScenario, type Priority, type TestType } from '../docs/types.js';

export interface StoredScenario {
  id: string; // external id, e.g. AR-05
  section: string;
  title: string;
  steps: string;
  expected: string;
  dependsOn: string[];
  sourceHash: string;
  // Repository fields: always set when read from the database.
  priority?: Priority;
  testType?: TestType;
  tags?: string[];
  origin?: 'import' | 'manual';
  updatedAt?: string;
}

export interface CaseInput {
  title: string;
  section: string;
  steps: string;
  expected: string;
  priority?: Priority;
  testType?: TestType;
  tags?: string[];
}

export interface CaseVersion {
  version: number;
  change: string;
  changedBy: string;
  title: string;
  section: string;
  steps: string;
  expected: string;
  priority: string;
  testType: string;
  tags: string[];
  sourceHash: string;
  at: string;
}

export class CaseExistsError extends Error {}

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
  priority: (r.priority ?? 'medium') as Priority,
  testType: (r.test_type ?? 'functional') as TestType,
  tags: r.tags ?? [],
  origin: r.origin ?? 'import',
  updatedAt: new Date(r.updated_at ?? r.created_at ?? Date.now()).toISOString(),
});

type Tx = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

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
    opts: { removeMissing?: boolean; by?: string } = {},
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
          // Same wording: only refresh the repository fields the document carries.
          await t.query(
            `UPDATE scenarios SET section = $4, title = $5,
                    priority = COALESCE($6, priority), test_type = COALESCE($7, test_type), tags = COALESCE($8, tags)
              WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3`,
            [this.tenantId, applicationId, s.id, s.section, s.title, s.priority ?? null, s.testType ?? null, s.tags ?? null],
          );
          summary.unchanged++;
          continue;
        }
        await t.query(
          `INSERT INTO scenarios (tenant_id, application_id, external_id, section, title, steps, expected, depends_on, source_hash, priority, test_type, tags, origin)
           VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,COALESCE($10,'medium'),COALESCE($11,'functional'),COALESCE($12,'{}'::text[]),'import')
           ON CONFLICT (application_id, external_id) DO UPDATE SET
             section = EXCLUDED.section, title = EXCLUDED.title, steps = EXCLUDED.steps,
             expected = EXCLUDED.expected, depends_on = EXCLUDED.depends_on, source_hash = EXCLUDED.source_hash,
             priority = COALESCE($10, scenarios.priority), test_type = COALESCE($11, scenarios.test_type),
             tags = COALESCE($12, scenarios.tags), updated_at = now()`,
          [this.tenantId, applicationId, s.id, s.section, s.title, JSON.stringify(s.steps), s.expected, s.dependsOn, s.sourceHash,
            s.priority ?? null, s.testType ?? null, s.tags ?? null],
        );
        await this.addVersion(t, applicationId, s.id, before === undefined ? 'imported' : 'changed by import', opts.by ?? '');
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

  async get(applicationId: string, id: string): Promise<StoredScenario | undefined> {
    const { rows } = await this.db.query('SELECT * FROM scenarios WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3', [
      this.tenantId, applicationId, id,
    ]);
    return rows[0] ? fromRow(rows[0]) : undefined;
  }

  /** Copies the case as it now stands into its history. */
  private async addVersion(t: Tx, applicationId: string, id: string, change: string, by: string): Promise<void> {
    await t.query(
      `INSERT INTO scenario_versions (tenant_id, application_id, external_id, version, change, changed_by, title, section, steps, expected, priority, test_type, tags, source_hash)
       SELECT s.tenant_id, s.application_id, s.external_id,
              COALESCE((SELECT max(version) FROM scenario_versions v WHERE v.application_id = s.application_id AND v.external_id = s.external_id), 0) + 1,
              $4, $5, s.title, s.section,
              CASE WHEN jsonb_typeof(s.steps) = 'array' THEN (SELECT string_agg(x, ' ') FROM jsonb_array_elements_text(s.steps) x) ELSE s.steps #>> '{}' END,
              s.expected, s.priority, s.test_type, s.tags, s.source_hash
         FROM scenarios s WHERE s.tenant_id = $1 AND s.application_id = $2 AND s.external_id = $3`,
      [this.tenantId, applicationId, id, change, by],
    );
  }

  private build(id: string, input: CaseInput): ParsedScenario {
    const sc = makeScenario(id, input.section, input.steps, input.expected, extractDependencies(`${input.steps} ${input.expected}`, id), input.title);
    return sc;
  }

  /** A case typed in the dashboard rather than imported. */
  async create(applicationId: string, id: string, input: CaseInput, by: string, change = 'created'): Promise<StoredScenario> {
    return this.db.tx(async (t) => {
      const exists = await t.query('SELECT 1 FROM scenarios WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3', [this.tenantId, applicationId, id]);
      if (exists.rows[0]) throw new CaseExistsError(`A case with ID ${id} already exists in this application.`);
      const sc = this.build(id, input);
      await t.query(
        `INSERT INTO scenarios (tenant_id, application_id, external_id, section, title, steps, expected, depends_on, source_hash, priority, test_type, tags, origin)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,'manual')`,
        [this.tenantId, applicationId, id, sc.section, sc.title, JSON.stringify(sc.steps), sc.expected, sc.dependsOn, sc.sourceHash,
          input.priority ?? 'medium', input.testType ?? 'functional', input.tags ?? []],
      );
      await this.addVersion(t, applicationId, id, change, by);
      return fromRow((await t.query('SELECT * FROM scenarios WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3', [this.tenantId, applicationId, id])).rows[0]);
    });
  }

  /**
   * Edits a case. Changing the steps or expected result changes its wording hash, so its current
   * test no longer applies and the case needs a new test (written, reviewed and approved again).
   */
  async update(applicationId: string, id: string, patch: Partial<CaseInput>, by: string): Promise<{ scenario: StoredScenario; wordingChanged: boolean }> {
    return this.db.tx(async (t) => {
      const cur = (await t.query('SELECT * FROM scenarios WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3', [this.tenantId, applicationId, id])).rows[0];
      if (!cur) throw new Error('Case not found.');
      const c = fromRow(cur);
      const next = { title: patch.title ?? c.title, section: patch.section ?? c.section, steps: patch.steps ?? c.steps, expected: patch.expected ?? c.expected };
      const sc = this.build(id, next);
      const nextPrio = patch.priority ?? c.priority ?? 'medium', nextType = patch.testType ?? c.testType ?? 'functional', nextTags = patch.tags ?? c.tags ?? [];
      const same = sc.title === c.title && sc.section === c.section && sc.sourceHash === c.sourceHash && sc.expected === c.expected
        && nextPrio === c.priority && nextType === c.testType && JSON.stringify(nextTags) === JSON.stringify(c.tags ?? []);
      if (same) return { scenario: c, wordingChanged: false };
      await t.query(
        `UPDATE scenarios SET title = $4, section = $5, steps = $6::jsonb, expected = $7, depends_on = $8, source_hash = $9,
                priority = $10, test_type = $11, tags = $12, updated_at = now()
          WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3`,
        [this.tenantId, applicationId, id, sc.title, sc.section, JSON.stringify(sc.steps), sc.expected, sc.dependsOn, sc.sourceHash,
          patch.priority ?? c.priority ?? 'medium', patch.testType ?? c.testType ?? 'functional', patch.tags ?? c.tags ?? []],
      );
      await this.addVersion(t, applicationId, id, 'edited', by);
      const row = (await t.query('SELECT * FROM scenarios WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3', [this.tenantId, applicationId, id])).rows[0];
      return { scenario: fromRow(row), wordingChanged: sc.sourceHash !== c.sourceHash };
    });
  }

  /** Bulk changes to repository fields only (never the wording). Returns how many cases changed. */
  async bulkSet(applicationId: string, ids: string[], set: { priority?: Priority; testType?: TestType; addTags?: string[]; removeTags?: string[] }, by: string): Promise<number> {
    return this.db.tx(async (t) => {
      const r = await t.query(
        `UPDATE scenarios SET priority = COALESCE($4, priority), test_type = COALESCE($5, test_type),
                tags = (SELECT COALESCE(array_agg(DISTINCT x), '{}') FROM unnest(array_cat(tags, $6::text[])) x WHERE NOT (x = ANY($7::text[]))),
                updated_at = now()
          WHERE tenant_id = $1 AND application_id = $2 AND external_id = ANY($3) RETURNING external_id`,
        [this.tenantId, applicationId, ids, set.priority ?? null, set.testType ?? null, set.addTags ?? [], set.removeTags ?? []],
      );
      for (const row of r.rows) await this.addVersion(t, applicationId, row.external_id, 'bulk edit', by);
      return r.rows.length;
    });
  }

  async remove(applicationId: string, ids: string[]): Promise<number> {
    const r = await this.db.query('DELETE FROM scenarios WHERE tenant_id = $1 AND application_id = $2 AND external_id = ANY($3) RETURNING external_id', [
      this.tenantId, applicationId, ids,
    ]);
    return r.rows.length;
  }

  async versions(applicationId: string, id: string): Promise<CaseVersion[]> {
    const { rows } = await this.db.query(
      `SELECT * FROM scenario_versions WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3 ORDER BY version DESC LIMIT 100`,
      [this.tenantId, applicationId, id],
    );
    return rows.map((r: any) => ({
      version: r.version, change: r.change, changedBy: r.changed_by, title: r.title, section: r.section, steps: r.steps, expected: r.expected,
      priority: r.priority, testType: r.test_type, tags: r.tags ?? [], sourceHash: r.source_hash, at: new Date(r.created_at).toISOString(),
    }));
  }
}
