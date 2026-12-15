import ExcelJS from 'exceljs';
import { z } from 'zod';
import type { Report } from './analytics.js';
import { observations } from './analytics.js';

export const REPORT_TYPES = ['full', 'execution', 'coverage', 'trend', 'regression', 'custom'] as const;
export type ReportType = (typeof REPORT_TYPES)[number];
export const REPORT_TITLE: Record<ReportType, string> = {
  full: 'Quality report', execution: 'Execution summary', coverage: 'Coverage report', trend: 'Trend analysis', regression: 'Regression report', custom: 'Custom report',
};

export const GROUP_BY = ['application', 'module', 'environment', 'suite', 'person', 'release', 'day', 'week'] as const;
export const METRICS = ['runs', 'results', 'passRate', 'failedRuns', 'avgSeconds', 'cases', 'coverage', 'failed', 'failRate', 'defects', 'pass', 'fail', 'blocked'] as const;
export const customDef = z.object({
  name: z.string().trim().max(80).default('Custom report'),
  groupBy: z.enum(GROUP_BY),
  metrics: z.array(z.enum(METRICS)).min(1).max(METRICS.length),
});
export type CustomDef = z.infer<typeof customDef>;
const METRIC_LABEL: Record<string, string> = {
  runs: 'Runs', results: 'Case results', passRate: 'Pass rate %', failedRuns: 'Runs with failures', avgSeconds: 'Avg run time (s)', cases: 'Test cases', coverage: 'Coverage %',
  failed: 'Failed results', failRate: 'Fail rate %', defects: 'Defects', pass: 'Passed', fail: 'Failed', blocked: 'Blocked',
};
const GROUP_LABEL: Record<string, string> = { application: 'Application', module: 'Module', environment: 'Environment', suite: 'Suite', person: 'Started by', release: 'Run / release', day: 'Day', week: 'Week starting' };

/** Rows for a custom report: one per group, with the chosen columns. */
export function customRows(r: Report, d: CustomDef): { columns: { key: string; label: string }[]; rows: Record<string, string | number | null>[] } {
  let src: Record<string, any>[];
  if (d.groupBy === 'application') src = r.byApplication;
  else if (d.groupBy === 'person') src = r.byPerson;
  else if (d.groupBy === 'release') src = r.byRelease;
  else if (d.groupBy === 'suite') src = r.bySuite;
  else if (d.groupBy === 'environment') src = r.byEnvironment;
  else if (d.groupBy === 'module') src = r.byModule;
  else {
    const days = r.days.map((x) => ({ name: x.day, runs: x.runs, pass: x.pass, fail: x.fail, blocked: x.blocked, results: x.pass + x.fail + x.blocked, passRate: x.passRate }));
    if (d.groupBy === 'day') src = days;
    else {
      const m = new Map<string, any>();
      for (const x of days) {
        const dt = new Date(x.name + 'T00:00:00Z'); dt.setUTCDate(dt.getUTCDate() - ((dt.getUTCDay() + 6) % 7));
        const k = dt.toISOString().slice(0, 10);
        const w = m.get(k) ?? { name: k, runs: 0, pass: 0, fail: 0, blocked: 0, results: 0, passRate: null };
        w.runs += x.runs; w.pass += x.pass; w.fail += x.fail; w.blocked += x.blocked; w.results += x.results;
        m.set(k, w);
      }
      src = [...m.values()].map((w) => ({ ...w, passRate: w.results ? Math.round((w.pass / w.results) * 1000) / 10 : null }));
    }
  }
  const columns = [{ key: 'name', label: GROUP_LABEL[d.groupBy]! }, ...d.metrics.map((k) => ({ key: k, label: METRIC_LABEL[k]! }))];
  return { columns, rows: src.map((x) => Object.fromEntries(columns.map((c) => [c.key, x[c.key] ?? null]))) };
}

const REGRESSION_SUITES = new Set(['all', 'type:regression', 'tag:regression', 'rerun']);

/** An Excel workbook for one report type. */
export async function reportWorkbook(r: Report, type: ReportType, meta: { scope: string; custom?: CustomDef }): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Deemona QA';
  const sheet = (name: string, cols: [string, string, number?][], rows: Record<string, unknown>[]) => {
    const ws = wb.addWorksheet(name.slice(0, 31));
    ws.columns = cols.map(([key, header, width]) => ({ key, header, width: width ?? Math.max(12, header.length + 2) }));
    ws.getRow(1).font = { bold: true };
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EFFD' } };
    for (const x of rows) ws.addRow(x);
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    return ws;
  };
  const k = r.kpi;
  const summary = () => {
    const ws = wb.addWorksheet('Summary');
    ws.addRows([
      [REPORT_TITLE[type]], ['Scope', meta.scope], ['Period', `${r.filters.from.slice(0, 10)} to ${r.filters.to.slice(0, 10)}`], ['Generated', new Date().toISOString()], [],
      ['Metric', 'This period', 'Previous period', 'Change'],
      ['Test runs', k.runs, k.prev.runs, k.change.runsPct == null ? '' : `${k.change.runsPct}%`],
      ['Passed runs', `${k.passed} (${k.passedPct}%)`, `${k.prev.passed} (${k.prev.passedPct}%)`, k.change.passedPp == null ? '' : `${k.change.passedPp} pp`],
      ['Runs with failures', `${k.failed} (${k.failedPct}%)`, `${k.prev.failed} (${k.prev.failedPct}%)`, k.change.failedPp == null ? '' : `${k.change.failedPp} pp`],
      ['Blocked runs', `${k.blocked} (${k.blockedPct}%)`, `${k.prev.blocked} (${k.prev.blockedPct}%)`, k.change.blockedPp == null ? '' : `${k.change.blockedPp} pp`],
      ['Average run time (s)', k.avgSeconds ?? '', k.prev.avgSeconds ?? '', k.change.avgSecondsPct == null ? '' : `${k.change.avgSecondsPct}%`],
      ['Overall pass rate', `${k.passRate}%`, `${k.prev.passRate}%`, k.change.passRatePp == null ? '' : `${k.change.passRatePp} pp`],
      ['Coverage', `${r.coverage.pct}% (${r.coverage.covered} of ${r.coverage.total})`], ['Defects raised', r.defects.total], [], ['Observations'],
      ...observations(r).map((o) => [o.text]),
    ]);
    ws.getRow(1).font = { bold: true, size: 14 }; ws.getRow(6).font = { bold: true };
    ws.getColumn(1).width = 26; ws.getColumn(2).width = 28; ws.getColumn(3).width = 22; ws.getColumn(4).width = 12;
  };
  const daily = () => sheet('Daily trend', [['day', 'Day'], ['runs', 'Runs'], ['pass', 'Passed'], ['fail', 'Failed'], ['blocked', 'Blocked'], ['passRate', 'Pass rate %']], r.days);
  const runs = (list = r.runs) => sheet('Runs', [['code', 'Run'], ['name', 'Name', 34], ['application', 'Application', 20], ['suite', 'Suite'], ['environment', 'Environment'], ['triggeredBy', 'Started by', 26], ['at', 'Started', 22], ['seconds', 'Seconds'], ['pass', 'Passed'], ['fail', 'Failed'], ['blocked', 'Blocked'], ['notRun', 'Skipped'], ['outcome', 'Outcome']],
    list.map((x) => ({ ...x, at: new Date(x.at).toISOString(), seconds: x.seconds == null ? '' : Math.round(x.seconds) })));
  const group = (name: string, list: Record<string, unknown>[]) => sheet(name, [['name', 'Name', 34], ['runs', 'Runs'], ['failedRuns', 'Runs with failures'], ['passRate', 'Pass rate %'], ['avgSeconds', 'Avg run time (s)'], ['results', 'Case results']], list);
  const covApp = () => sheet('Coverage by application', [['name', 'Application', 30], ['total', 'Cases'], ['covered', 'With approved test'], ['pct', 'Coverage %']], r.coverage.byApplication);
  const covMod = () => sheet('By module', [['name', 'Module', 34], ['cases', 'Cases'], ['coverage', 'Coverage %'], ['results', 'Results'], ['failed', 'Failed'], ['failRate', 'Fail rate %'], ['defects', 'Defects']], r.byModule);
  const typesS = () => sheet('Tests by type', [['type', 'Type'], ['n', 'Cases']], Object.entries(r.types).map(([type, n]) => ({ type, n })));
  const envS = () => sheet('Environments', [['name', 'Environment'], ['runs', 'Runs'], ['passRate', 'Pass rate %'], ['results', 'Case results']], r.byEnvironment);
  const defectsS = () => sheet('Defects', [['k', 'Measure', 22], ['v', 'Count']], [
    { k: 'Open', v: r.defects.open }, { k: 'In progress', v: r.defects.inProgress }, { k: 'Resolved', v: r.defects.resolved }, { k: 'Closed', v: r.defects.closed }, { k: 'Total', v: r.defects.total },
    ...Object.entries(r.defects.bySeverity).map(([sev, v]) => ({ k: `Severity ${sev}`, v })), ...r.defects.byModule.map((m) => ({ k: `Module: ${m.module}`, v: m.defects }))]);
  const flakyS = () => sheet('Flaky tests', [['application', 'Application', 20], ['caseId', 'Case', 18], ['runs', 'Results'], ['flips', 'Pass/fail changes'], ['passRate', 'Pass rate %']], r.flaky);
  const proneS = () => sheet('Failure-prone modules', [['module', 'Module', 30], ['results', 'Results'], ['failed', 'Failed'], ['failRate', 'Fail rate %']], r.failureProne);

  if (type === 'full') { summary(); daily(); covApp(); covMod(); typesS(); envS(); defectsS(); proneS(); flakyS(); group('Applications', r.byApplication); group('Team', r.byPerson); group('Releases', r.byRelease); runs(); }
  else if (type === 'execution') { summary(); daily(); envS(); group('Applications', r.byApplication); group('Team', r.byPerson); runs(); }
  else if (type === 'coverage') { summary(); covApp(); covMod(); typesS(); }
  else if (type === 'trend') { summary(); daily(); proneS(); flakyS(); group('Releases', r.byRelease); }
  else if (type === 'regression') { summary(); runs(r.runs.filter((x) => REGRESSION_SUITES.has(x.suite))); proneS(); flakyS(); }
  else {
    const c = customRows(r, meta.custom!);
    sheet(meta.custom!.name || 'Custom report', c.columns.map((x) => [x.key, x.label, x.key === 'name' ? 34 : undefined] as [string, string, number?]), c.rows);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
