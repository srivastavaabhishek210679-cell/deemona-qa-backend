import { readFile } from 'node:fs/promises';
import type { Db } from '../db/index.js';

export interface ReportResult {
  id: string;
  title: string;
  section: string;
  status: 'pass' | 'fail' | 'blocked' | 'not_run' | 'needs_review';
  severity: string | null;
  message: string;
  durationMs: number;
  evidence: { kind: string; path: string | null; detail: string }[];
}

export interface RunReport {
  runId: string;
  application: string;
  baseUrl: string;
  environment: string;
  status: string;
  startedAt: string | null;
  finishedAt: string | null;
  counts: Record<ReportResult['status'], number>;
  total: number;
  passRate: number;
  results: ReportResult[];
}

const ORDER: Record<string, number> = { fail: 0, blocked: 1, needs_review: 2, not_run: 3, pass: 4 };

export async function loadReport(db: Db, tenantId: string, runId: string): Promise<RunReport> {
  const run = (
    await db.query(
      `SELECT r.*, a.name AS app_name, a.base_url, a.environment
         FROM runs r JOIN applications a ON a.id = r.application_id
        WHERE r.tenant_id = $1 AND r.id = $2`,
      [tenantId, runId],
    )
  ).rows[0] as any;
  if (!run) throw new Error('Run not found.');
  const rows = (
    await db.query(
      `SELECT rr.*, s.title, s.section,
              COALESCE((SELECT json_agg(json_build_object('kind', e.kind, 'path', e.path, 'detail', e.detail) ORDER BY e.created_at)
                          FROM evidence e WHERE e.result_id = rr.id), '[]'::json) AS evidence
         FROM run_results rr
         LEFT JOIN scenarios s ON s.application_id = $3 AND s.external_id = rr.scenario_external_id
        WHERE rr.tenant_id = $1 AND rr.run_id = $2`,
      [tenantId, runId, run.application_id],
    )
  ).rows as any[];

  const results: ReportResult[] = rows
    .map((r) => ({
      id: r.scenario_external_id,
      title: r.title ?? '',
      section: r.section ?? '',
      status: r.status,
      severity: r.severity,
      message: r.message,
      durationMs: r.duration_ms,
      evidence: typeof r.evidence === 'string' ? JSON.parse(r.evidence) : r.evidence,
    }))
    .sort((a, b) => ORDER[a.status]! - ORDER[b.status]! || a.id.localeCompare(b.id, undefined, { numeric: true }));

  const counts = { pass: 0, fail: 0, blocked: 0, not_run: 0, needs_review: 0 };
  for (const r of results) counts[r.status]++;
  const judged = counts.pass + counts.fail + counts.blocked;
  return {
    runId,
    application: run.app_name,
    baseUrl: run.base_url,
    environment: run.environment,
    status: run.status,
    startedAt: run.started_at ? new Date(run.started_at).toISOString() : null,
    finishedAt: run.finished_at ? new Date(run.finished_at).toISOString() : null,
    counts,
    total: results.length,
    passRate: judged ? counts.pass / judged : 0,
    results,
  };
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const LABEL: Record<string, string> = { pass: 'Pass', fail: 'Fail', blocked: 'Blocked', not_run: 'Not run', needs_review: 'Needs review' };
const COLOR: Record<string, string> = { pass: '#1a7f37', fail: '#cf222e', blocked: '#9a6700', not_run: '#6e7781', needs_review: '#0969da' };

export function signOffNotes(r: RunReport): string[] {
  const notes: string[] = [];
  const bad = r.results.filter((x) => x.status === 'fail' && (x.severity === 'S1' || x.severity === 'S2'));
  if (bad.length) notes.push(`${bad.length} failure(s) are severity S1/S2 (${bad.map((b) => b.id).join(', ')}). These block sign-off under the guide's criteria.`);
  if (r.counts.fail) notes.push(`${r.counts.fail} case(s) failed.`);
  if (r.counts.blocked) notes.push(`${r.counts.blocked} case(s) were blocked by a failed case they depend on, so they were not judged.`);
  if (r.counts.needs_review) notes.push(`${r.counts.needs_review} case(s) need a person to decide whether the observed behaviour is acceptable.`);
  if (r.counts.not_run) notes.push(`${r.counts.not_run} case(s) did not run (not compiled or not approved yet).`);
  if (!notes.length) notes.push('Every case passed.');
  return notes;
}

export function renderMarkdown(r: RunReport): string {
  const lines = [
    `# Test run: ${r.application} (${r.environment})`,
    '',
    `- Run: ${r.runId}`,
    `- Site: ${r.baseUrl}`,
    `- Started: ${r.startedAt ?? 'n/a'}, finished: ${r.finishedAt ?? 'n/a'}`,
    `- Pass ${r.counts.pass}, Fail ${r.counts.fail}, Blocked ${r.counts.blocked}, Needs review ${r.counts.needs_review}, Not run ${r.counts.not_run} (pass rate ${(r.passRate * 100).toFixed(1)}% of judged cases)`,
    '',
    '## Sign-off notes',
    ...signOffNotes(r).map((n) => `- ${n}`),
    '',
    '## Results needing attention',
  ];
  const attention = r.results.filter((x) => x.status !== 'pass');
  if (!attention.length) lines.push('None.');
  for (const x of attention) {
    lines.push(`- **${x.id}** ${LABEL[x.status]}${x.severity && x.status === 'fail' ? ` (${x.severity})` : ''}: ${x.title}`);
    if (x.message) lines.push(`  - ${x.message.replace(/\n/g, ' ')}`);
  }
  return lines.join('\n') + '\n';
}

/** One self-contained HTML file: failing cases show their screenshot inline. */
export async function renderHtml(r: RunReport, opts: { maxInlineScreenshots?: number } = {}): Promise<string> {
  let inlined = 0;
  const maxInline = opts.maxInlineScreenshots ?? 25;
  const rows: string[] = [];
  for (const x of r.results) {
    let evidenceHtml = '';
    for (const e of x.evidence) {
      if (e.kind === 'screenshot' && e.path && inlined < maxInline && x.status !== 'pass') {
        try {
          const b64 = (await readFile(e.path)).toString('base64');
          evidenceHtml += `<details><summary>Screenshot</summary><img alt="Screenshot for ${esc(x.id)}" src="data:image/png;base64,${b64}"></details>`;
          inlined++;
        } catch {
          evidenceHtml += `<div class="muted">Screenshot file not found: ${esc(e.path)}</div>`;
        }
      } else if (e.kind === 'trace' && e.path) {
        evidenceHtml += `<div class="muted">Trace: <code>${esc(e.path)}</code> (open with <code>npx playwright show-trace</code>)</div>`;
      } else if ((e.kind === 'console' || e.kind === 'network') && e.detail) {
        evidenceHtml += `<details><summary>${e.kind === 'console' ? 'Console errors' : 'Failed requests'}</summary><pre>${esc(e.detail)}</pre></details>`;
      }
    }
    rows.push(`<tr class="${x.status}">
<td><b>${esc(x.id)}</b><div class="muted">${esc(x.section)}</div></td>
<td>${esc(x.title)}${x.message ? `<div class="msg">${esc(x.message)}</div>` : ''}${evidenceHtml}</td>
<td><span class="pill" style="background:${COLOR[x.status]}">${LABEL[x.status]}</span>${x.status === 'fail' && x.severity ? `<div class="muted">${x.severity}</div>` : ''}</td>
<td class="muted">${(x.durationMs / 1000).toFixed(1)}s</td></tr>`);
  }
  const cards = (['pass', 'fail', 'blocked', 'needs_review', 'not_run'] as const)
    .map((s) => `<div class="card"><div class="n" style="color:${COLOR[s]}">${r.counts[s]}</div>${LABEL[s]}</div>`)
    .join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Test run: ${esc(r.application)}</title>
<style>
body{font:14px/1.45 system-ui,Segoe UI,sans-serif;margin:24px auto;max-width:1100px;padding:0 16px;color:#1f2328}
h1{font-size:22px;margin:0 0 4px}.muted{color:#6e7781;font-size:12px}.cards{display:flex;gap:12px;margin:16px 0}
.card{border:1px solid #d0d7de;border-radius:8px;padding:10px 18px;text-align:center}.n{font-size:26px;font-weight:600}
table{border-collapse:collapse;width:100%}td{border-top:1px solid #d0d7de;padding:8px;vertical-align:top}
.pill{color:#fff;border-radius:10px;padding:2px 9px;font-size:12px;white-space:nowrap}.msg{color:#cf222e;margin-top:4px;white-space:pre-wrap}
tr.pass .msg{color:#6e7781}img{max-width:100%;border:1px solid #d0d7de;margin-top:6px}pre{background:#f6f8fa;padding:8px;overflow:auto}
ul{margin:6px 0 16px}
</style></head><body>
<h1>Test run: ${esc(r.application)} <span class="muted">${esc(r.environment)}</span></h1>
<div class="muted">${esc(r.baseUrl)} &middot; run ${esc(r.runId)} &middot; ${esc(r.startedAt ?? '')}</div>
<div class="cards">${cards}</div>
<div>Pass rate <b>${(r.passRate * 100).toFixed(1)}%</b> of judged cases (Pass, Fail, Blocked). Needs review and Not run are not counted.</div>
<h3>Sign-off notes</h3><ul>${signOffNotes(r).map((n) => `<li>${esc(n)}</li>`).join('')}</ul>
<table>${rows.join('\n')}</table>
</body></html>`;
}
