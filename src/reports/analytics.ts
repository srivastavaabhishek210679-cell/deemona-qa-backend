import type { Db } from '../db/index.js';

/** What a report covers. Every report, export and scheduled email goes through these. */
export interface ReportFilters {
  app?: string | null;
  /** The applications the viewer may see (application-level access); null or missing means all. */
  apps?: string[] | null;
  /** A run's suite, e.g. "all", "type:regression", "tag:smoke". */
  suite?: string | null;
  environment?: string | null;
  /** Email of the person who started the runs (team-wise reports). */
  person?: string | null;
  /** Part of the run name, e.g. "2.4" (release-wise reports). */
  release?: string | null;
  from: Date;
  to: Date;
  /** Minutes east of UTC, for daily buckets. */
  offset?: number;
}

const DAY = 86_400_000;
const pct1 = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : 0);

interface RunRow {
  id: string; seq: number; application_id: string; app_name: string; name: string; suite: string; environment: string; triggered_by: string; trigger: string;
  status: string; created_at: Date; started_at: Date | null; finished_at: Date | null; pass: number; fail: number; blocked: number; not_run: number;
}

async function loadRuns(db: Db, tenantId: string, f: ReportFilters, from: Date, to: Date): Promise<RunRow[]> {
  const { rows } = await db.query(
    `SELECT * FROM (
       SELECT r.id, ROW_NUMBER() OVER (ORDER BY r.created_at, r.id)::int AS seq, r.application_id, a.name AS app_name, r.name, r.suite,
              COALESCE(NULLIF(r.environment, ''), a.environment) AS environment, r.triggered_by, r.trigger, r.status, r.created_at, r.started_at, r.finished_at,
              COALESCE(c.pass, 0)::int AS pass, COALESCE(c.fail, 0)::int AS fail, COALESCE(c.blocked, 0)::int AS blocked, COALESCE(c.not_run, 0)::int AS not_run
         FROM runs r JOIN applications a ON a.id = r.application_id
         LEFT JOIN (SELECT run_id, count(*) FILTER (WHERE status = 'pass') AS pass, count(*) FILTER (WHERE status = 'fail') AS fail,
                           count(*) FILTER (WHERE status IN ('blocked','needs_review')) AS blocked, count(*) FILTER (WHERE status = 'not_run') AS not_run
                      FROM run_results WHERE tenant_id = $1 GROUP BY run_id) c ON c.run_id = r.id
        WHERE r.tenant_id = $1) x
      WHERE created_at >= $2 AND created_at < $3
        AND ($4::uuid IS NULL OR application_id = $4::uuid)
        AND ($5::text IS NULL OR suite = $5 OR ($5 = 'all' AND suite = ''))
        AND ($6::text IS NULL OR environment = $6)
        AND ($7::text IS NULL OR triggered_by = $7)
        AND ($8::text IS NULL OR name ILIKE '%' || $8 || '%')
        AND ($9::uuid[] IS NULL OR application_id = ANY($9::uuid[]))
      ORDER BY created_at DESC LIMIT 20000`,
    [tenantId, from, to, f.app ?? null, f.suite || null, f.environment || null, f.person || null, f.release || null, f.apps ?? null],
  );
  return rows as RunRow[];
}

const outcome = (r: RunRow) => (r.status === 'running' || r.status === 'queued' ? 'in_progress' : r.fail ? 'failed' : r.blocked ? 'blocked' : r.status === 'completed' && r.pass ? 'passed' : 'other');
const seconds = (r: RunRow) => (r.started_at && r.finished_at ? (new Date(r.finished_at).getTime() - new Date(r.started_at).getTime()) / 1000 : null);

function kpis(runs: RunRow[]) {
  const done = runs.map(seconds).filter((x): x is number => x != null && x >= 0);
  const res = runs.reduce((a, r) => ({ pass: a.pass + r.pass, fail: a.fail + r.fail, blocked: a.blocked + r.blocked }), { pass: 0, fail: 0, blocked: 0 });
  const decided = res.pass + res.fail + res.blocked;
  return {
    runs: runs.length,
    passed: runs.filter((r) => outcome(r) === 'passed').length,
    failed: runs.filter((r) => outcome(r) === 'failed').length,
    blocked: runs.filter((r) => outcome(r) === 'blocked').length,
    avgSeconds: done.length ? Math.round(done.reduce((a, b) => a + b, 0) / done.length) : null,
    passRate: pct1(res.pass, decided),
    results: { ...res, total: decided },
  };
}

export type Report = Awaited<ReturnType<typeof buildReport>>;

export async function buildReport(db: Db, tenantId: string, f: ReportFilters) {
  const span = Math.max(DAY, f.to.getTime() - f.from.getTime());
  const prevFrom = new Date(f.from.getTime() - span);
  const [runs, prevRuns] = await Promise.all([loadRuns(db, tenantId, f, f.from, f.to), loadRuns(db, tenantId, f, prevFrom, f.from)]);
  const k = kpis(runs), p = kpis(prevRuns);
  const share = (n: number, d: number) => pct1(n, d);
  const kpi = {
    ...k,
    passedPct: share(k.passed, k.runs), failedPct: share(k.failed, k.runs), blockedPct: share(k.blocked, k.runs),
    prev: { ...p, passedPct: share(p.passed, p.runs), failedPct: share(p.failed, p.runs), blockedPct: share(p.blocked, p.runs) },
    change: {
      runsPct: p.runs ? Math.round(((k.runs - p.runs) / p.runs) * 1000) / 10 : null,
      passedPp: p.runs ? Math.round((share(k.passed, k.runs) - share(p.passed, p.runs)) * 10) / 10 : null,
      failedPp: p.runs ? Math.round((share(k.failed, k.runs) - share(p.failed, p.runs)) * 10) / 10 : null,
      blockedPp: p.runs ? Math.round((share(k.blocked, k.runs) - share(p.blocked, p.runs)) * 10) / 10 : null,
      avgSecondsPct: p.avgSeconds && k.avgSeconds != null ? Math.round(((k.avgSeconds - p.avgSeconds) / p.avgSeconds) * 1000) / 10 : null,
      passRatePp: p.results.total ? Math.round((k.passRate - p.passRate) * 10) / 10 : null,
    },
  };

  // Case results of these runs, with each case's module and type.
  const ids = runs.map((r) => r.id);
  const results = ids.length ? (await db.query(
    `SELECT rr.run_id, rr.scenario_external_id AS case_id, rr.status, rr.created_at, r.application_id, COALESCE(s.section, '') AS module, COALESCE(s.test_type, 'functional') AS test_type
       FROM run_results rr JOIN runs r ON r.id = rr.run_id
       LEFT JOIN scenarios s ON s.application_id = r.application_id AND s.external_id = rr.scenario_external_id
      WHERE rr.tenant_id = $1 AND rr.run_id = ANY($2::uuid[]) ORDER BY rr.created_at`, [tenantId, ids])).rows as any[] : [];

  // Daily trend.
  const off = (f.offset ?? 0) * 60_000;
  const dayKey = (d: Date) => new Date(new Date(d).getTime() + off).toISOString().slice(0, 10);
  const days: { day: string; pass: number; fail: number; blocked: number; runs: number; passRate: number | null }[] = [];
  const nDays = Math.min(366, Math.ceil(span / DAY));
  const start = new Date(f.to.getTime() + off - nDays * DAY);
  const byDay = new Map<string, (typeof days)[number]>();
  for (let i = 1; i <= nDays; i++) {
    const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + i)).toISOString().slice(0, 10);
    const row = { day: d, pass: 0, fail: 0, blocked: 0, runs: 0, passRate: null as number | null };
    days.push(row); byDay.set(d, row);
  }
  for (const x of results) {
    const d = byDay.get(dayKey(x.created_at));
    if (!d) continue;
    if (x.status === 'pass') d.pass++; else if (x.status === 'fail') d.fail++; else if (x.status === 'blocked' || x.status === 'needs_review') d.blocked++;
  }
  for (const r of runs) { const d = byDay.get(dayKey(r.created_at)); if (d) d.runs++; }
  for (const d of days) { const t = d.pass + d.fail + d.blocked; d.passRate = t ? pct1(d.pass, t) : null; }

  // Coverage: a case is covered when its current test is approved.
  const cases = (await db.query(
    `WITH cur AS (
       SELECT DISTINCT ON (c.application_id, c.scenario_external_id) c.application_id, c.scenario_external_id, c.status
         FROM compiled_tests c JOIN scenarios s ON s.application_id = c.application_id AND s.external_id = c.scenario_external_id AND s.source_hash = c.source_hash
        WHERE c.tenant_id = $1 ORDER BY c.application_id, c.scenario_external_id, c.created_at DESC)
     SELECT s.application_id, a.name AS app_name, s.external_id, COALESCE(NULLIF(s.section, ''), 'General') AS module, s.test_type, COALESCE(cur.status = 'approved', false) AS covered
       FROM scenarios s JOIN applications a ON a.id = s.application_id
       LEFT JOIN cur ON cur.application_id = s.application_id AND cur.scenario_external_id = s.external_id
      WHERE s.tenant_id = $1 AND a.status <> 'archived' AND ($2::uuid IS NULL OR s.application_id = $2::uuid) AND ($3::uuid[] IS NULL OR s.application_id = ANY($3::uuid[]))`, [tenantId, f.app ?? null, f.apps ?? null])).rows as any[];
  const covered = cases.filter((c) => c.covered).length;
  const groupCov = (key: (c: any) => string) => {
    const m = new Map<string, { name: string; total: number; covered: number }>();
    for (const c of cases) { const n = key(c); const g = m.get(n) ?? { name: n, total: 0, covered: 0 }; g.total++; if (c.covered) g.covered++; m.set(n, g); }
    return [...m.values()].map((g) => ({ ...g, pct: pct1(g.covered, g.total) })).sort((a, b) => b.total - a.total);
  };
  const coverage = {
    total: cases.length, covered, notCovered: cases.length - covered, pct: pct1(covered, cases.length),
    byApplication: groupCov((c) => c.app_name), byModule: groupCov((c) => (f.app ? c.module : `${c.app_name} › ${c.module}`)).slice(0, 60),
  };

  // Tests by type (all cases in scope) and execution by environment (results of these runs).
  const types: Record<string, number> = {};
  for (const c of cases) types[c.test_type] = (types[c.test_type] ?? 0) + 1;
  const envRuns: Record<string, { runs: number; results: number }> = {};
  for (const r of runs) { const e = envRuns[r.environment] ?? { runs: 0, results: 0 }; e.runs++; e.results += r.pass + r.fail + r.blocked + r.not_run; envRuns[r.environment] = e; }

  // Defects raised in the period.
  const defects = (await db.query(
    `SELECT d.status, d.severity, d.application_id, COALESCE(NULLIF(s.section, ''), 'General') AS module, d.created_at
       FROM defects d LEFT JOIN scenarios s ON s.application_id = d.application_id AND s.external_id = d.scenario_external_id
      WHERE d.tenant_id = $1 AND d.created_at >= $2 AND d.created_at < $3 AND ($4::uuid IS NULL OR d.application_id = $4::uuid) AND ($5::uuid[] IS NULL OR d.application_id = ANY($5::uuid[]))`,
    [tenantId, f.from, f.to, f.app ?? null, f.apps ?? null])).rows as any[];
  const dcount = (pred: (d: any) => boolean) => defects.filter(pred).length;
  const defectSummary = {
    total: defects.length, open: dcount((d) => d.status === 'open'), inProgress: dcount((d) => d.status === 'in_progress'),
    resolved: dcount((d) => d.status === 'fixed'), closed: dcount((d) => d.status === 'closed' || d.status === 'wont_fix'),
    bySeverity: Object.fromEntries(['S1', 'S2', 'S3', 'S4'].map((s) => [s, dcount((d) => d.severity === s)])),
    byModule: Object.entries(defects.reduce((m: Record<string, number>, d) => ({ ...m, [d.module]: (m[d.module] ?? 0) + 1 }), {})).map(([module, n]) => ({ module, defects: Number(n) })).sort((a, b) => b.defects - a.defects).slice(0, 10),
  };

  // Failure-prone modules and flaky cases.
  const modMap = new Map<string, { module: string; results: number; failed: number }>();
  const caseSeq = new Map<string, string[]>();
  for (const x of results) {
    if (x.status === 'not_run') continue;
    const m = modMap.get(x.module || 'General') ?? { module: x.module || 'General', results: 0, failed: 0 };
    m.results++; if (x.status !== 'pass') m.failed++;
    modMap.set(m.module, m);
    const key = `${x.application_id}|${x.case_id}`;
    caseSeq.set(key, [...(caseSeq.get(key) ?? []), x.status === 'pass' ? 'P' : 'F']);
  }
  const failureProne = [...modMap.values()].filter((m) => m.failed).map((m) => ({ ...m, failRate: pct1(m.failed, m.results) })).sort((a, b) => b.failed - a.failed || b.failRate - a.failRate).slice(0, 10);
  const appNames = new Map(runs.map((r) => [r.application_id, r.app_name]));
  const flaky = [...caseSeq].map(([key, seq]) => {
    let flips = 0;
    for (let i = 1; i < seq.length; i++) if (seq[i] !== seq[i - 1]) flips++;
    const [appId, caseId] = key.split('|') as [string, string];
    return { appId, application: appNames.get(appId) ?? '', caseId, runs: seq.length, flips, passRate: pct1(seq.filter((s) => s === 'P').length, seq.length) };
  }).filter((c) => c.flips >= 2 && c.passRate > 0 && c.passRate < 100).sort((a, b) => b.flips - a.flips).slice(0, 20);

  // Application-, team- and release-wise.
  const groupRuns = (key: (r: RunRow) => string) => {
    const m = new Map<string, RunRow[]>();
    for (const r of runs) { const n = key(r) || '—'; m.set(n, [...(m.get(n) ?? []), r]); }
    return [...m].map(([name, list]) => { const kk = kpis(list); return { name, runs: kk.runs, failedRuns: kk.failed, passRate: kk.passRate, avgSeconds: kk.avgSeconds, results: kk.results.total }; }).sort((a, b) => b.runs - a.runs);
  };
  const byApplication = groupRuns((r) => r.app_name).map((a) => ({ ...a, coverage: coverage.byApplication.find((c) => c.name === a.name)?.pct ?? null }));
  const byPerson = groupRuns((r) => r.triggered_by || (r.trigger.startsWith('schedule') ? 'Schedules' : r.trigger)).slice(0, 30);
  const byRelease = groupRuns((r) => r.name).slice(0, 30);
  const bySuite = groupRuns((r) => r.suite || 'all');
  const byEnvironment = groupRuns((r) => r.environment);
  const covMod = groupCov((c) => c.module);
  const byModule = [...new Set([...covMod.map((m) => m.name), ...modMap.keys()])].map((m) => {
    const cv = covMod.find((x) => x.name === m); const rs = modMap.get(m);
    return { name: m, cases: cv?.total ?? 0, coverage: cv ? cv.pct : null, results: rs?.results ?? 0, failed: rs?.failed ?? 0, failRate: rs ? pct1(rs.failed, rs.results) : null, defects: defectSummary.byModule.find((d) => d.module === m)?.defects ?? 0 };
  }).sort((a, b) => b.results - a.results || b.cases - a.cases);

  return {
    filters: { ...f, from: f.from.toISOString(), to: f.to.toISOString() },
    kpi, days, coverage, types, environments: envRuns, defects: defectSummary, failureProne, flaky, byApplication, byPerson, byRelease, bySuite, byEnvironment, byModule,
    runs: runs.slice(0, 500).map((r) => ({ id: r.id, code: 'RUN-' + String(r.seq).padStart(4, '0'), name: r.name || r.app_name, application: r.app_name, suite: r.suite || 'all', environment: r.environment,
      triggeredBy: r.triggered_by || r.trigger, at: r.created_at, seconds: seconds(r), pass: r.pass, fail: r.fail, blocked: r.blocked, notRun: r.not_run, outcome: outcome(r) })),
  };
}

/** Plain observations worked out from the numbers. Not AI: each one can be checked in the report. */
export function observations(r: Report): { kind: 'good' | 'bad' | 'info'; text: string }[] {
  const out: { kind: 'good' | 'bad' | 'info'; text: string }[] = [];
  const c = r.kpi.change;
  if (c.passRatePp != null && Math.abs(c.passRatePp) >= 0.5) out.push({ kind: c.passRatePp > 0 ? 'good' : 'bad', text: `Overall pass rate ${c.passRatePp > 0 ? 'improved' : 'dropped'} by ${Math.abs(c.passRatePp)} pp (${r.kpi.prev.passRate}% → ${r.kpi.passRate}%) compared with the previous period.` });
  else if (r.kpi.results.total) out.push({ kind: 'info', text: `Overall pass rate is ${r.kpi.passRate}% across ${r.kpi.results.total.toLocaleString('en-IN')} case results.` });
  if (r.failureProne.length) out.push({ kind: 'bad', text: `Highest failures in ${r.failureProne.slice(0, 2).map((m) => `${m.module} (${m.failRate}% failed)`).join(' and ')}.` });
  if (r.coverage.total) out.push({ kind: r.coverage.pct >= 80 ? 'good' : 'info', text: `Test coverage is ${r.coverage.pct}%: ${r.coverage.notCovered.toLocaleString('en-IN')} of ${r.coverage.total.toLocaleString('en-IN')} cases have no approved test yet.` });
  const lowMod = r.coverage.byModule.filter((m) => m.total >= 3 && m.pct < 50).slice(0, 2);
  if (lowMod.length) out.push({ kind: 'bad', text: `Lowest coverage in ${lowMod.map((m) => `${m.name} (${m.pct}%)`).join(' and ')}.` });
  if (r.flaky.length) out.push({ kind: 'bad', text: `${r.flaky.length} flaky test${r.flaky.length === 1 ? '' : 's'} detected (passing and failing in turn): review and stabilise ${r.flaky.slice(0, 3).map((f) => f.caseId).join(', ')}.` });
  if (r.defects.open + r.defects.inProgress) out.push({ kind: 'info', text: `${r.defects.open + r.defects.inProgress} defect${r.defects.open + r.defects.inProgress === 1 ? ' is' : 's are'} open or in progress (${r.defects.bySeverity.S1 ?? 0} S1, ${r.defects.bySeverity.S2 ?? 0} S2).` });
  if (r.kpi.change.avgSecondsPct != null && Math.abs(r.kpi.change.avgSecondsPct) >= 10) out.push({ kind: r.kpi.change.avgSecondsPct < 0 ? 'good' : 'info', text: `Average run time ${r.kpi.change.avgSecondsPct < 0 ? 'fell' : 'rose'} by ${Math.abs(r.kpi.change.avgSecondsPct)}%.` });
  if (!out.length) out.push({ kind: 'info', text: 'Not enough runs in this period to say much yet.' });
  return out;
}
