import type { LlmClient } from './llm.js';

/** Something the evidence shows for certain. Worked out here, never by the AI. */
export interface Fact {
  kind: 'step' | 'error' | 'http' | 'console' | 'heal' | 'timeout' | 'assertion' | 'locator';
  text: string;
}

export interface StepRow { title: string; status: 'pass' | 'fail' | 'not_run'; ms: number; error?: string }

export interface AnalysisInput {
  caseId: string;
  title: string;
  status: string;
  message: string;
  steps: StepRow[];
  /** What each written step expects, in order. */
  expected: { action: string; expected: string }[];
  expectedResult: string;
  console: string;
  network: string;
  notes: string[];
  code: string;
}

export interface AiAnalysis {
  probableCause: { summary: string; category: 'application_defect' | 'test_issue' | 'environment' | 'test_data' | 'unknown'; confidence: 'low' | 'medium' | 'high'; reasoning: string };
  recommendations: string[];
  regressionSuggestions: string[];
  defect: { title: string; description: string; severity: 'S1' | 'S2' | 'S3' | 'S4' };
  /** Where the problem most likely is. */
  area?: 'configuration' | 'api_service' | 'test_data' | 'ui_validation' | 'environment' | 'test_logic' | 'other';
  /** 0 to 100. */
  confidencePct?: number;
  contributingFactors?: string[];
  /** Concrete corrective steps for the team, in order. */
  recommendedFix?: string[];
  risk?: 'low' | 'medium' | 'high' | 'critical';
  /** Who should hear about it. */
  notify?: ('development' | 'qa' | 'release')[];
}

/** The error type in plain words, from the message the runner recorded. */
export function errorType(message: string): string {
  // An expect() that waited and gave up is an assertion failure, not a timeout of the page.
  if (/expect\(|toBeVisible|toHaveText|toHaveURL|toContainText|Expected|Received/i.test(message)) return 'Assertion failure';
  // An action that gave up waiting for an element did not find it.
  if (/Timeout \d+ms exceeded/i.test(message) && /waiting for (locator|getBy)/i.test(message)) return 'Element not found';
  if (/Timeout \d+ms exceeded|timed out/i.test(message)) return 'Timeout';
  if (/strict mode violation/i.test(message)) return 'More than one element matched';
  if (/no element|not found|waiting for (locator|getBy)/i.test(message)) return 'Element not found';
  if (/net::|ECONNREFUSED|ENOTFOUND|ERR_/i.test(message)) return 'Network error';
  if (/sign.?in|login|log in/i.test(message) && /fail|could not/i.test(message)) return 'Sign-in failed';
  if (!message.trim()) return 'Unknown';
  return 'Test error';
}

export function confirmedFacts(i: AnalysisInput): Fact[] {
  const facts: Fact[] = [];
  const failed = i.steps.findIndex((s) => s.status === 'fail');
  if (failed >= 0) {
    const s = i.steps[failed]!;
    facts.push({ kind: 'step', text: `Step ${failed + 1} "${s.title.replace(/^\d+\.\s*/, '')}" failed after ${(s.ms / 1000).toFixed(1)}s.` });
    const after = Math.max(i.steps.length, i.expected.length) - failed - 1;
    if (after > 0) facts.push({ kind: 'step', text: `${after} later step${after === 1 ? ' was' : 's were'} not executed.` });
  }
  const t = errorType(i.message);
  const first = i.message.split('\n').find((l) => l.trim()) ?? '';
  if (i.status !== 'pass' && first) facts.push({ kind: t === 'Timeout' ? 'timeout' : t === 'Assertion failure' ? 'assertion' : t === 'Element not found' ? 'locator' : 'error', text: `${t}: ${first.slice(0, 300)}` });
  for (const l of i.network.split('\n').filter((x) => /^5\d\d /.test(x)).slice(0, 5)) facts.push({ kind: 'http', text: `The server answered ${l}` });
  for (const l of i.network.split('\n').filter((x) => /^4\d\d /.test(x) && !/favicon/i.test(x)).slice(0, 3)) facts.push({ kind: 'http', text: `The server refused ${l}` });
  for (const l of i.network.split('\n').filter((x) => /^FAILED /.test(x)).slice(0, 3)) facts.push({ kind: 'http', text: `A request did not complete: ${l.replace(/^FAILED /, '')}` });
  for (const l of i.console.split('\n').filter(Boolean).slice(0, 3)) facts.push({ kind: 'console', text: `The page logged an error: ${l.slice(0, 240)}` });
  for (const n of i.notes.filter((x) => /close match|healed|no longer matches/i.test(x)).slice(0, 2)) facts.push({ kind: 'heal', text: n.slice(0, 240) });
  return facts;
}

const AREA_KEYS = ['configuration', 'api_service', 'test_data', 'ui_validation', 'environment', 'test_logic', 'other'];
const CATS = ['application_defect', 'test_issue', 'environment', 'test_data', 'unknown'] as const;
const CONF = ['low', 'medium', 'high'] as const;
const SEV = ['S1', 'S2', 'S3', 'S4'] as const;

export async function analyseFailure(llm: LlmClient, i: AnalysisInput, facts: Fact[]): Promise<{ analysis: AiAnalysis; inputTokens: number; outputTokens: number }> {
  const steps = i.steps.map((s, n) => `${n + 1}. [${s.status}] ${s.title} (${s.ms} ms)${s.error ? ` — ${s.error.slice(0, 300)}` : ''}`).join('\n');
  const exp = i.expected.map((r, n) => `${n + 1}. ${r.action}${r.expected ? ` → expected: ${r.expected}` : ''}`).join('\n');
  const res = await llm.complete({
    system: 'You are a senior QA engineer diagnosing one failed automated browser test. You only explain; you never change the test. Answer with JSON only.',
    maxTokens: 1400,
    messages: [{
      role: 'user',
      content: `Test case ${i.caseId}: ${i.title}\nExpected result: ${i.expectedResult}\n\nWritten steps:\n${exp || '(none)'}\n\nStep results:\n${steps || '(the test reported no steps)'}\n\n` +
        `Error message:\n${i.message.slice(0, 2000)}\n\nConfirmed facts (from the evidence):\n${facts.map((f) => `- ${f.text}`).join('\n') || '- none'}\n\n` +
        `Failed or refused network requests:\n${i.network.slice(0, 2000) || 'none'}\n\nPage console errors:\n${i.console.slice(0, 1500) || 'none'}\n\n` +
        `Page structure at the failure (excerpt):\n${(i.notes.find((n) => n.startsWith('aria:')) ?? 'not captured').slice(0, 3000)}\n\nTest code:\n${i.code.slice(0, 4000)}\n\n` +
        'Return JSON: {"probableCause":{"summary":"one or two sentences","category":"application_defect|test_issue|environment|test_data|unknown","confidence":"low|medium|high","reasoning":"why, citing the facts"},' +
        '"area":"configuration|api_service|test_data|ui_validation|environment|test_logic|other","confidencePct":0-100,"contributingFactors":["up to 4 short facts or likely factors"],' +
        '"recommendedFix":["up to 4 corrective actions for the development or QA team"],"risk":"low|medium|high|critical","notify":["development","qa","release"],' +
        '"recommendations":["up to 4 concrete diagnostic steps"],"regressionSuggestions":["up to 3 tests worth adding or tightening, in words"],' +
        '"defect":{"title":"short defect title","description":"steps to reproduce, expected, actual","severity":"S1|S2|S3|S4"}}\n' +
        'Call it a probable cause, not a certainty, unless the facts prove it. If the evidence points to the test itself (a changed locator, a wrong wait), say test_issue. Do not invent facts. ' +
        'Never recommend weakening or removing an assertion, a sign-in step or a security check to make the test pass.',
    }],
  });
  const raw = res.text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  let o: any;
  try { o = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); } catch { throw new Error('The AI answer could not be read. Try again.'); }
  const str = (v: unknown, n: number, d = '') => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : d);
  const list = (v: unknown, n: number) => (Array.isArray(v) ? v : []).map((x) => str(x, 300)).filter(Boolean).slice(0, n);
  const pc = o?.probableCause ?? {};
  const d = o?.defect ?? {};
  return {
    analysis: {
      probableCause: {
        summary: str(pc.summary, 600, 'The AI could not tell from the evidence.'),
        category: CATS.includes(pc.category) ? pc.category : 'unknown',
        confidence: CONF.includes(pc.confidence) ? pc.confidence : 'low',
        reasoning: str(pc.reasoning, 1000),
      },
      recommendations: list(o?.recommendations, 4),
      regressionSuggestions: list(o?.regressionSuggestions, 3),
      defect: {
        title: str(d.title, 140, `${i.caseId} fails: ${i.title}`.slice(0, 140)),
        description: str(d.description, 3000, i.message.slice(0, 1000)),
        severity: SEV.includes(d.severity) ? d.severity : 'S3',
      },
      area: AREA_KEYS.includes(o?.area) ? o.area : undefined,
      confidencePct: typeof o?.confidencePct === 'number' && o.confidencePct >= 0 && o.confidencePct <= 100 ? Math.round(o.confidencePct) : undefined,
      contributingFactors: list(o?.contributingFactors, 4),
      recommendedFix: list(o?.recommendedFix, 4),
      risk: ['low', 'medium', 'high', 'critical'].includes(o?.risk) ? o.risk : undefined,
      notify: (Array.isArray(o?.notify) ? o.notify : []).filter((x: unknown) => x === 'development' || x === 'qa' || x === 'release').slice(0, 3),
    },
    inputTokens: res.inputTokens,
    outputTokens: res.outputTokens,
  };
}
