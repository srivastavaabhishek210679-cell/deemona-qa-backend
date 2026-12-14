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
  origin?: 'import' | 'manual' | 'ai' | 'recorder';
  updatedAt?: string;
  createdAt?: string;
  /** Steps as rows, when a person wrote them in the dashboard. */
  stepRows?: StepRow[] | null;
}

export interface StepRow { action: string; data: string; expected: string }

/** The steps text the compiler reads, built from rows. */
export function stepsFromRows(rows: StepRow[]): string {
  return rows
    .map((r, i) => `${i + 1}. ${r.action.trim().replace(/\.?$/, '.')}${r.data.trim() ? ` Test data: ${r.data.trim()}.` : ''}${r.expected.trim() ? ` Expected: ${r.expected.trim().replace(/\.?$/, '.')}` : ''}`)
    .join(' ');
}

export interface Revision {
  id: string;
  title: string;
  section: string;
  steps: string;
  expected: string;
  stepRows: StepRow[] | null;
  sourceHash: string;
  proposedBy: string;
  at: string;
}

export interface CaseInput {
  title: string;
  section: string;
  steps: string;
  expected: string;
  stepRows?: StepRow[] | null;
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
  createdAt: new Date(r.created_at ?? Date.now()).toISOString(),
  stepRows: r.step_rows ?? null,
});

const revFromRow = (r: any): Revision => ({
  id: r.id, title: r.title, section: r.section, steps: r.steps, expected: r.expected, stepRows: r.step_rows ?? null,
  sourceHash: r.source_hash, proposedBy: r.proposed_by, at: new Date(r.created_at).toISOString(),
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
    if (input.stepRows && input.stepRows.length) input = { ...input, steps: stepsFromRows(input.stepRows) };
    const sc = makeScenario(id, input.section, input.steps, input.expected, extractDependencies(`${input.steps} ${input.expected}`, id), input.title);
    return sc;
  }

  /** A case typed in the dashboard rather than imported. */
  async create(applicationId: string, id: string, input: CaseInput, by: string, change = 'created', origin: 'manual' | 'ai' | 'recorder' = 'manual'): Promise<StoredScenario> {
    return this.db.tx(async (t) => {
      const exists = await t.query('SELECT 1 FROM scenarios WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3', [this.tenantId, applicationId, id]);
      if (exists.rows[0]) throw new CaseExistsError(`A case with ID ${id} already exists in this application.`);
      const sc = this.build(id, input);
      await t.query(
        `INSERT INTO scenarios (tenant_id, application_id, external_id, section, title, steps, expected, depends_on, source_hash, priority, test_type, tags, origin, step_rows)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$14,$13::jsonb)`,
        [this.tenantId, applicationId, id, sc.section, sc.title, JSON.stringify(sc.steps), sc.expected, sc.dependsOn, sc.sourceHash,
          input.priority ?? 'medium', input.testType ?? 'functional', input.tags ?? [], input.stepRows ? JSON.stringify(input.stepRows) : null, origin],
      );
      await this.addVersion(t, applicationId, id, change, by);
      return fromRow((await t.query('SELECT * FROM scenarios WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3', [this.tenantId, applicationId, id])).rows[0]);
    });
  }

  /**
   * Edits a case. Changing the steps or expected result changes its wording hash, so its current
   * test no longer applies and the case needs a new test (written, reviewed and approved again).
   */
  async update(
    applicationId: string,
    id: string,
    patch: Partial<CaseInput>,
    by: string,
    opts: { protectApproved?: boolean } = {},
  ): Promise<{ scenario: StoredScenario; wordingChanged: boolean; revision?: Revision }> {
    return this.db.tx(async (t) => {
      const cur = (await t.query('SELECT * FROM scenarios WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3', [this.tenantId, applicationId, id])).rows[0];
      if (!cur) throw new Error('Case not found.');
      const c = fromRow(cur);
      const rows = patch.stepRows !== undefined ? patch.stepRows : patch.steps !== undefined ? null : c.stepRows ?? null;
      const next = { title: patch.title ?? c.title, section: patch.section ?? c.section, steps: patch.steps ?? c.steps, expected: patch.expected ?? c.expected, stepRows: rows };
      const sc = this.build(id, next);
      if (opts.protectApproved && sc.sourceHash !== c.sourceHash) {
        // The approved version stays as it is and keeps running. The new wording waits as a revision.
        await t.query(`UPDATE case_revisions SET status = 'superseded', decided_at = now(), decided_by = $4
                        WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3 AND status = 'pending'`, [this.tenantId, applicationId, id, by]);
        const rv = (await t.query(
          `INSERT INTO case_revisions (tenant_id, application_id, external_id, title, section, steps, expected, step_rows, source_hash, proposed_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10) RETURNING *`,
          [this.tenantId, applicationId, id, sc.title, sc.section, sc.steps, sc.expected, rows ? JSON.stringify(rows) : null, sc.sourceHash, by],
        )).rows[0];
        // Fields that do not change the wording still apply at once.
        await t.query(`UPDATE scenarios SET priority = $4, test_type = $5, tags = $6, updated_at = now() WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3`,
          [this.tenantId, applicationId, id, patch.priority ?? c.priority ?? 'medium', patch.testType ?? c.testType ?? 'functional', patch.tags ?? c.tags ?? []]);
        return { scenario: c, wordingChanged: false, revision: revFromRow(rv) };
      }
      const nextPrio = patch.priority ?? c.priority ?? 'medium', nextType = patch.testType ?? c.testType ?? 'functional', nextTags = patch.tags ?? c.tags ?? [];
      const same = sc.title === c.title && sc.section === c.section && sc.sourceHash === c.sourceHash && sc.expected === c.expected
        && JSON.stringify(rows ?? null) === JSON.stringify(c.stepRows ?? null)
        && nextPrio === c.priority && nextType === c.testType && JSON.stringify(nextTags) === JSON.stringify(c.tags ?? []);
      if (same) return { scenario: c, wordingChanged: false };
      await t.query(
        `UPDATE scenarios SET title = $4, section = $5, steps = $6::jsonb, expected = $7, depends_on = $8, source_hash = $9,
                priority = $10, test_type = $11, tags = $12, step_rows = $13::jsonb, updated_at = now()
          WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3`,
        [this.tenantId, applicationId, id, sc.title, sc.section, JSON.stringify(sc.steps), sc.expected, sc.dependsOn, sc.sourceHash,
          patch.priority ?? c.priority ?? 'medium', patch.testType ?? c.testType ?? 'functional', patch.tags ?? c.tags ?? [], rows ? JSON.stringify(rows) : null],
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

  async pendingRevision(applicationId: string, id: string): Promise<Revision | undefined> {
    const { rows } = await this.db.query(
      `SELECT * FROM case_revisions WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3 AND status = 'pending' ORDER BY created_at DESC LIMIT 1`,
      [this.tenantId, applicationId, id],
    );
    return rows[0] ? revFromRow(rows[0]) : undefined;
  }

  /** The case as the revision would make it, for writing its test before it is approved. */
  asScenario(c: StoredScenario, r: Revision): StoredScenario {
    return { ...c, title: r.title, section: r.section, steps: r.steps, expected: r.expected, stepRows: r.stepRows, sourceHash: r.sourceHash };
  }

  /**
   * Approves a revision: the case takes the new wording. When the revision's own test is approved in the
   * same step (approveTest), that test becomes the one that runs; otherwise the case has no test until one
   * is written and approved.
   */
  async decideRevision(applicationId: string, id: string, revisionId: string, decision: 'approved' | 'rejected', by: string,
    approveTest: (t: Tx, hash: string) => Promise<void>): Promise<void> {
    await this.db.tx(async (t) => {
      const r = (await t.query(`SELECT * FROM case_revisions WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3 AND id = $4 AND status = 'pending'`,
        [this.tenantId, applicationId, id, revisionId])).rows[0];
      if (!r) throw new Error('This change was already decided or replaced. Reload the case.');
      await t.query(`UPDATE case_revisions SET status = $2, decided_by = $3, decided_at = now() WHERE id = $1`, [revisionId, decision, by]);
      if (decision === 'rejected') return;
      const rv = revFromRow(r);
      await t.query(
        `UPDATE scenarios SET title = $4, section = $5, steps = $6::jsonb, expected = $7, source_hash = $8, step_rows = $9::jsonb, updated_at = now()
          WHERE tenant_id = $1 AND application_id = $2 AND external_id = $3`,
        [this.tenantId, applicationId, id, rv.title, rv.section, JSON.stringify(rv.steps), rv.expected, rv.sourceHash, rv.stepRows ? JSON.stringify(rv.stepRows) : null],
      );
      await approveTest(t, rv.sourceHash);
      await this.addVersion(t, applicationId, id, 'change approved', by);
    });
  }
}
