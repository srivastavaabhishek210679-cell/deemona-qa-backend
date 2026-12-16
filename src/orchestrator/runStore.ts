import { readFile, stat } from 'node:fs/promises';
import type { Db } from '../db/index.js';
import type { ResultSink, ScenarioResult } from './orchestrator.js';

/** Largest file of each kind copied into the database; bigger ones stay only on disk. */
const KEEP_LIMIT: Record<string, number> = { screenshot: 8 << 20, video: 20 << 20, trace: 12 << 20 };
const MIME: Record<string, string> = { screenshot: 'image/png', video: 'video/webm', trace: 'application/zip' };

/** Reads a screenshot, video or trace so it survives the server's disk being wiped. */
async function readEvidence(kind: string, file: string): Promise<{ data: Buffer; mime: string; size: number } | null> {
  const limit = KEEP_LIMIT[kind];
  if (!limit) return null;
  try {
    const st = await stat(file);
    if (!st.isFile() || st.size > limit) return null;
    return { data: await readFile(file), mime: MIME[kind]!, size: st.size };
  } catch {
    return null;
  }
}

/** What a person or schedule said about a run when starting it. */
export interface RunMeta {
  name?: string;
  /** e.g. "all", "type:functional", "tag:smoke", "module:Invoices", "custom", "rerun". */
  suite?: string;
  /** Email of the person, or "schedule: name". */
  triggeredBy?: string;
  rerunOf?: string;
  /** What was asked for, so the run can be repeated or exported. */
  plan?: { ids?: string[]; sections?: string[]; parallel?: number; video?: boolean; environmentId?: string; browser?: 'chromium' | 'firefox' | 'webkit'; device?: 'desktop' | 'android' | 'ios'; ciRef?: string; /** From a schedule: the slot this run belongs to, and what is left of its retries. */ scheduleRunId?: string; attempt?: number; retriesLeft?: number; /** Keep screenshots and logs with the results (default yes). */ evidence?: boolean };
  /** The environment kind the run uses, when it is not the application's own. */
  environment?: string;
}

/** Saves run progress and results for one tenant. */
export class RunStore {
  constructor(private readonly db: Db, private readonly tenantId: string) {}

  async createRun(applicationId: string, trigger = 'manual', meta: RunMeta = {}): Promise<string> {
    const { rows } = await this.db.query<{ id: string }>(
      `INSERT INTO runs (tenant_id, application_id, trigger, name, suite, environment, triggered_by, rerun_of, plan)
       SELECT $1, a.id, $3, $4, $5, COALESCE(NULLIF($9, ''), a.environment), $6,
              (SELECT id FROM runs WHERE tenant_id = $1 AND id = $7::uuid), $8
         FROM applications a WHERE a.tenant_id = $1 AND a.id = $2
       RETURNING id`,
      [this.tenantId, applicationId, trigger, (meta.name ?? '').slice(0, 120), (meta.suite ?? '').slice(0, 80), (meta.triggeredBy ?? '').slice(0, 200), meta.rerunOf ?? null, JSON.stringify(meta.plan ?? {}), meta.environment ?? ''],
    );
    if (!rows[0]) throw new Error('Application not found for this workspace.');
    return rows[0].id;
  }

  async markStarted(runId: string): Promise<void> {
    await this.db.query(
      `UPDATE runs SET status = 'running', started_at = now() WHERE tenant_id = $1 AND id = $2`,
      [this.tenantId, runId],
    );
  }

  async markFinished(runId: string, status: 'completed' | 'cancelled' | 'failed'): Promise<void> {
    await this.db.query(
      `UPDATE runs SET status = $3, finished_at = now() WHERE tenant_id = $1 AND id = $2`,
      [this.tenantId, runId, status],
    );
  }

  sinkFor(runId: string): ResultSink {
    return {
      record: async (r: ScenarioResult) => {
        await this.db.tx(async (t) => {
          const { rows } = await t.query<{ id: string }>(
            `INSERT INTO run_results
               (tenant_id, run_id, scenario_external_id, status, severity, message, duration_ms, steps)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
             ON CONFLICT (run_id, scenario_external_id) DO UPDATE
               SET status = EXCLUDED.status, severity = EXCLUDED.severity,
                   message = EXCLUDED.message, duration_ms = EXCLUDED.duration_ms, steps = EXCLUDED.steps
             RETURNING id`,
            [this.tenantId, runId, r.scenarioId, r.status, r.severity ?? null, r.message, r.durationMs, r.steps?.length ? JSON.stringify(r.steps) : null],
          );
          const resultId = rows[0]!.id;
          const failedStep = (r.steps ?? []).findIndex((s) => s.status === 'fail');
          for (const e of r.evidence) {
            const file = e.path ? await readEvidence(e.kind, e.path) : null;
            await t.query(
              `INSERT INTO evidence (tenant_id, result_id, kind, path, detail, data, mime, size, step) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
              [this.tenantId, resultId, e.kind, e.path ?? null, e.detail ?? '', file?.data ?? null, file?.mime ?? null, file?.size ?? null,
                e.kind === 'screenshot' && failedStep >= 0 ? failedStep + 1 : null],
            );
          }
        });
      },
    };
  }
}
