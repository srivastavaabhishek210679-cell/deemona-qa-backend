import type { LlmClient } from '../compiler/llm.js';
import type { Report } from './analytics.js';
import { observations } from './analytics.js';

export interface ReportAdvice {
  observations: string[];
  actions: { priority: 'high' | 'medium' | 'low'; text: string }[];
}

/** Recommendations from the aggregated numbers only: no test steps, no messages, no customer data. */
export async function reportAdvice(llm: LlmClient, r: Report): Promise<{ advice: ReportAdvice; inputTokens: number; outputTokens: number }> {
  const facts = {
    period: { from: r.filters.from.slice(0, 10), to: r.filters.to.slice(0, 10) },
    runs: r.kpi.runs, passRate: r.kpi.passRate, previousPassRate: r.kpi.prev.passRate, avgRunSeconds: r.kpi.avgSeconds,
    coverage: { pct: r.coverage.pct, notCovered: r.coverage.notCovered, lowestModules: r.coverage.byModule.filter((m) => m.total >= 3).sort((a, b) => a.pct - b.pct).slice(0, 5).map((m) => ({ module: m.name, pct: m.pct, cases: m.total })) },
    failureProneModules: r.failureProne.slice(0, 6).map((m) => ({ module: m.module, failRate: m.failRate, failed: m.failed })),
    flakyTests: r.flaky.slice(0, 8).map((f) => ({ case: f.caseId, flips: f.flips, passRate: f.passRate })),
    defects: { open: r.defects.open, inProgress: r.defects.inProgress, bySeverity: r.defects.bySeverity },
    testsByType: r.types, environments: r.byEnvironment.map((e) => ({ environment: e.name, runs: e.runs, passRate: e.passRate })),
    computedObservations: observations(r).map((o) => o.text),
  };
  const res = await llm.complete({
    system: 'You are a QA manager reviewing aggregated test metrics. Answer with JSON only.',
    maxTokens: 900,
    messages: [{ role: 'user', content: `Metrics:\n${JSON.stringify(facts)}\n\nReturn JSON: {"observations":["up to 4 short quality observations that follow from the metrics"],"actions":[{"priority":"high|medium|low","text":"a concrete testing priority or action"}]}\nUp to 5 actions, most important first. Only use numbers that appear in the metrics. Do not suggest removing tests or checks.` }],
  });
  const raw = res.text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  let o: any;
  try { o = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); } catch { throw new Error('The AI answer could not be read. Try again.'); }
  const str = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 300) : '');
  return {
    advice: {
      observations: (Array.isArray(o?.observations) ? o.observations : []).map(str).filter(Boolean).slice(0, 4),
      actions: (Array.isArray(o?.actions) ? o.actions : []).map((a: any) => ({ priority: ['high', 'medium', 'low'].includes(a?.priority) ? a.priority : 'medium', text: str(a?.text) })).filter((a: { text: string }) => a.text).slice(0, 5),
    },
    inputTokens: res.inputTokens, outputTokens: res.outputTokens,
  };
}
