// AI Test Generation: turns requirements, user stories or a feature description into draft test cases.
// The result is only a proposal. Saved cases enter the repository as drafts with no test code, and
// follow the normal write -> review -> approve path before anything runs.
import type { LlmClient } from './llm.js';
import { PRIORITIES, TEST_TYPES, type Priority, type TestType } from '../docs/types.js';
import { priceFor } from '../run/jobs.js';

export type Coverage = 'basic' | 'standard' | 'comprehensive';
export interface GenerateSettings {
  text: string;
  instructions?: string;
  types: TestType[];
  coverage: Coverage;
  modules: string[];
  format: 'steps' | 'bdd';
  language: 'english' | 'hindi';
  appName: string;
  existingTitles: string[];
  /** The organization's standing instructions (Settings > AI & Test Generation). */
  orgPrompt?: string;
  /** Most cases one request may return (Settings). */
  maxCases?: number;
}
export interface GenStep { action: string; data: string; expected: string }
export interface GenCase {
  key: string; // stable key inside the batch
  title: string;
  module: string;
  testType: TestType;
  priority: Priority;
  preconditions: string;
  steps: GenStep[];
  expected: string;
  covers: string[];
  duplicateOf?: string;
}
export interface GenResult { requirements: { id: string; text: string }[]; cases: GenCase[]; truncated: boolean }

export const COVERAGE_TARGET: Record<Coverage, [number, number]> = { basic: [4, 8], standard: [8, 16], comprehensive: [16, 30] };

export const GENERATE_SYSTEM = `You are a senior QA engineer. From the requirements a person gives you, you design manual test cases that a tester could follow and that can later be automated.

Answer with ONE JSON object and nothing else (no Markdown fences, no comments):
{"requirements":[{"id":"R1","text":"one testable requirement, short"}],
 "cases":[{"title":"...","module":"...","type":"functional|ui|api|integration|regression|security","priority":"critical|high|medium|low",
   "preconditions":"what must be true first, or empty","steps":[{"action":"...","data":"test data or empty","expected":"what to see after this step, or empty"}],
   "expected":"the overall expected result","covers":["R1"]}]}

Rules:
- First list the separate testable requirements you find (R1, R2...). Every case says which ones it covers.
- Each case tests one thing. Steps are concrete actions in the user interface or API, in order, 2 to 8 steps.
- Include negative and edge cases when coverage asks for them: wrong input, empty fields, limits, permissions, another company's data.
- Never invent real people's data, real passwords, card numbers or secrets. Use placeholders such as <test user email>, <valid password>, "QA Customer 123".
- Use only the test types and modules you are asked for. Put each case in the closest module.
- Priority: critical = blocks the main purpose or security; high = main flows; medium = secondary flows; low = cosmetic.
- Do not repeat a case that the person lists as already existing.`;

export function generatePrompt(s: GenerateSettings): string {
  const [lo0, hi0] = COVERAGE_TARGET[s.coverage];
  const hi = s.maxCases ? Math.min(hi0, s.maxCases) : hi0, lo = Math.min(lo0, hi);
  const cov = s.coverage === 'basic' ? 'Basic: the main happy paths only.' : s.coverage === 'standard' ? 'Standard: happy paths and the important negative cases.' : 'Comprehensive: happy paths, negative cases, boundaries, permissions and edge cases.';
  return [
    `Application: ${s.appName}`,
    `Test types to write: ${s.types.join(', ')}.`,
    `Coverage: ${cov} Write between ${lo} and ${hi} cases in total.`,
    s.modules.length ? `Modules to use: ${s.modules.join(', ')}.` : 'Choose short module names from the requirements (for example Authentication, Dashboard, Billing).',
    s.format === 'bdd' ? 'Write each step action in Given / When / Then form ("Given ...", "When ...", "Then ...").' : 'Write each step as a short imperative action ("Open the sign-in page").',
    s.language === 'hindi' ? 'Write titles, steps and expected results in Hindi (Devanagari). Keep JSON keys, types and priorities in English.' : 'Write in clear, simple English.',
    s.existingTitles.length ? `Cases that already exist (do not repeat them):\n- ${s.existingTitles.slice(0, 120).join('\n- ')}` : '',
    s.orgPrompt?.trim() ? `Standing instructions from the organization:\n${s.orgPrompt.trim().slice(0, 2000)}` : '',
    s.instructions?.trim() ? `Extra instructions from the person:\n${s.instructions.trim().slice(0, 2000)}` : '',
    `Requirements:\n"""\n${s.text.trim()}\n"""`,
  ].filter(Boolean).join('\n\n');
}

export function estimateGenerate(s: GenerateSettings, model: string) {
  const inputTokens = Math.ceil((GENERATE_SYSTEM.length + generatePrompt(s).length) / 3.5);
  const [, hi] = COVERAGE_TARGET[s.coverage];
  const outputTokens = Math.round(hi * (s.language === 'hindi' ? 420 : 260) + 300);
  const p = priceFor(model);
  return { inputTokens, outputTokens, usd: p ? Math.round(((inputTokens * p.input + outputTokens * p.output) / 1_000_000) * 100) / 100 : null, model };
}

/** Reads the model's JSON, keeping every complete case even when the answer was cut short. */
export function parseGenerated(text: string, s: Pick<GenerateSettings, 'types' | 'modules' | 'existingTitles' | 'maxCases'>): GenResult {
  let raw = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const start = raw.indexOf('{');
  if (start < 0) throw new Error('The AI did not return any test cases. Try again, or shorten the input.');
  raw = raw.slice(start);
  let obj: any;
  let truncated = false;
  try {
    obj = JSON.parse(raw);
  } catch {
    // Cut at the last complete case and close the arrays.
    truncated = true;
    const at = raw.lastIndexOf('}', raw.lastIndexOf('"covers"'));
    let cut = -1;
    for (let i = raw.length - 1; i > 0; i--) {
      if (raw[i] === '}') { try { obj = JSON.parse(raw.slice(0, i + 1) + ']}'); cut = i; break; } catch { /* keep looking */ } }
    }
    void at;
    if (cut < 0) throw new Error('The AI answer could not be read. Try again with a shorter input or lower coverage.');
  }
  const reqs = (Array.isArray(obj.requirements) ? obj.requirements : []).slice(0, 100)
    .map((r: any, i: number) => ({ id: String(r?.id ?? `R${i + 1}`).slice(0, 10), text: String(r?.text ?? '').slice(0, 300) }))
    .filter((r: any) => r.text);
  const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9ऀ-ॿ]+/g, ' ').trim();
  const existing = new Map(s.existingTitles.map((t) => [norm(t), t]));
  const seen = new Set<string>();
  const cases: GenCase[] = [];
  for (const c of Array.isArray(obj.cases) ? obj.cases.slice(0, 60) : []) {
    if (s.maxCases && cases.length >= s.maxCases) { truncated = true; break; }
    const title = String(c?.title ?? '').trim().slice(0, 120);
    const steps: GenStep[] = (Array.isArray(c?.steps) ? c.steps : []).slice(0, 20).map((x: any) =>
      typeof x === 'string' ? { action: x.slice(0, 500), data: '', expected: '' } : { action: String(x?.action ?? '').slice(0, 500), data: String(x?.data ?? '').slice(0, 300), expected: String(x?.expected ?? '').slice(0, 500) },
    ).filter((x: GenStep) => x.action.trim().length >= 2);
    const expected = String(c?.expected ?? '').trim().slice(0, 3000);
    if (title.length < 3 || !steps.length || expected.length < 3) continue;
    const type = (TEST_TYPES as readonly string[]).includes(String(c?.type)) ? (c.type as TestType) : s.types[0] ?? 'functional';
    const priority = (PRIORITIES as readonly string[]).includes(String(c?.priority)) ? (c.priority as Priority) : 'medium';
    const module = String(c?.module ?? '').trim().slice(0, 80) || s.modules[0] || 'General';
    const n = norm(title);
    const dup = existing.get(n) ?? (seen.has(n) ? title : undefined);
    seen.add(n);
    cases.push({
      key: `g${cases.length + 1}`, title, module, testType: type, priority, preconditions: String(c?.preconditions ?? '').trim().slice(0, 500),
      steps, expected, covers: (Array.isArray(c?.covers) ? c.covers : []).map((x: unknown) => String(x).slice(0, 10)).slice(0, 10), duplicateOf: dup,
    });
  }
  if (!cases.length) throw new Error('The AI returned no usable test cases. Add more detail to the requirements and try again.');
  return { requirements: reqs, cases, truncated };
}

export async function generateCases(llm: LlmClient, s: GenerateSettings) {
  const [, hi] = COVERAGE_TARGET[s.coverage];
  const t0 = Date.now();
  const r = await llm.complete({ system: GENERATE_SYSTEM, messages: [{ role: 'user', content: generatePrompt(s) }], maxTokens: Math.min(16000, hi * (s.language === 'hindi' ? 600 : 380) + 800) });
  return { ...parseGenerated(r.text, s), inputTokens: r.inputTokens, outputTokens: r.outputTokens, ms: Date.now() - t0, model: llm.model };
}

/** Short capital-letter code for IDs, e.g. "Finance OS" -> "FIN", "Authentication" -> "AUTH". */
export function idCode(name: string, max = 4): string {
  const words = name.toUpperCase().replace(/[^A-Z ]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return 'TC';
  const first = words[0]!;
  const code = first.length >= 3 || words.length === 1 ? first.slice(0, max) : words.map((w) => w[0]).join('').slice(0, max);
  return code.length >= 2 ? code : (code + 'X').slice(0, 2);
}
