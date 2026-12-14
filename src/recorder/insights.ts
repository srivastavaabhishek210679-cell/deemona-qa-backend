import type { LlmClient } from '../compiler/llm.js';
import type { Insights } from './live.js';
import type { RecStep } from './steps.js';

const TYPES = ['functional', 'ui', 'integration', 'regression', 'security', 'api', 'other'];
const PRIOS = ['critical', 'high', 'medium', 'low'];

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** A guess without the AI: good enough to save, and the person edits it anyway. */
export function basicInsights(steps: RecStep[], appName: string): Insights {
  const acts = steps.filter((s) => s.kind !== 'goto' && s.kind !== 'wait');
  const words = steps.map((s) => `${s.label} ${s.detail}`).join(' ').toLowerCase();
  const login = /log ?in|sign ?in|password/.test(words);
  let module = 'General';
  for (const s of steps) {
    const p = s.kind === 'goto' || s.kind === 'wait' ? s.detail : '';
    const seg = p ? (() => { try { return new URL(p).pathname.split('/').filter(Boolean)[0] ?? ''; } catch { return ''; } })() : '';
    if (seg && !/^\d+$/.test(seg)) { module = cap(seg.replace(/[-_]+/g, ' ')); }
  }
  if (login && module === 'General') module = 'Authentication';
  const clicks = steps.filter((s) => s.kind === 'click' && s.target?.role === 'button').map((s) => s.target!.name).filter(Boolean);
  const title = login ? `Verify user can sign in and reach ${module === 'Authentication' ? 'the dashboard' : module}` : clicks.length ? `Verify ${clicks[clicks.length - 1]} in ${module}` : `Verify the ${module} flow`;
  const finalUrl = [...steps].reverse().find((s) => s.kind === 'wait' || s.kind === 'goto')?.detail ?? '';
  const assertions: Insights['assertions'] = [];
  try { const p = new URL(finalUrl).pathname; if (p && p !== '/') assertions.push({ by: 'url', value: p }); } catch { /* no address */ }
  return {
    interactions: acts.length,
    journeys: [{ name: login ? 'Login flow' : `${module} flow`, steps: steps.map((s) => s.id) }],
    assertions,
    testCase: {
      title: title.slice(0, 120), module, testType: 'functional', priority: login ? 'high' : 'medium',
      description: `Recorded flow in ${appName}: ${acts.length} interaction${acts.length === 1 ? '' : 's'}.`,
      expected: assertions.length ? `The flow completes and the page address contains ${assertions[0]!.value}.` : 'The flow completes without errors.',
    },
    model: null,
  };
}

/**
 * Asks the AI to name the journeys, suggest checks and describe the test case. Only the step list
 * is sent; typed sensitive values are already "***".
 */
export async function aiInsights(llm: LlmClient, steps: RecStep[], appName: string, pageTitle: string): Promise<Insights> {
  const list = steps.map((s) => `${s.id}. ${s.label}${s.detail ? ` (${s.detail})` : ''}`).join('\n');
  const res = await llm.complete({
    system: 'You are a senior QA engineer reviewing a recorded browser session. Answer with JSON only, no prose.',
    maxTokens: 1500,
    messages: [{
      role: 'user',
      content: `Application: ${appName}\nLast page title: ${pageTitle || 'unknown'}\nRecorded steps (sensitive values are masked as ***):\n${list}\n\n` +
        `Return JSON: {"journeys":[{"name":"short name, e.g. Login flow","steps":[step numbers]}],` +
        `"assertions":[{"by":"text"|"url","value":"exact visible text or address part that proves the flow worked"}],` +
        `"testCase":{"title":"Verify ... (max 100 chars)","module":"one or two words","testType":"${TYPES.join('|')}","priority":"${PRIOS.join('|')}",` +
        `"description":"one sentence","expected":"the expected result"}}\n` +
        'Suggest at most 4 assertions, only things a person would see after the steps (page headings, confirmation messages, the address). Do not invent data.',
    }],
  });
  const raw = res.text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const start = raw.indexOf('{');
  let obj: any;
  try { obj = JSON.parse(raw.slice(start, raw.lastIndexOf('}') + 1)); } catch { throw new Error('The AI answer could not be read. Try again.'); }
  const base = basicInsights(steps, appName);
  const ids = new Set(steps.map((s) => s.id));
  const str = (v: unknown, n: number, d: string) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : d);
  const tc = obj?.testCase ?? {};
  const journeys: Insights['journeys'] = (Array.isArray(obj?.journeys) ? obj.journeys : []).slice(0, 6)
    .map((j: any) => ({ name: str(j?.name, 60, 'Flow'), steps: (Array.isArray(j?.steps) ? j.steps : []).map(Number).filter((n: number) => ids.has(n)) }))
    .filter((j: { steps: number[] }) => j.steps.length);
  return {
    interactions: base.interactions,
    journeys: journeys.length ? journeys : base.journeys,
    assertions: (Array.isArray(obj?.assertions) ? obj.assertions : []).slice(0, 4)
      .map((a: any) => ({ by: a?.by === 'url' ? 'url' as const : 'text' as const, value: str(a?.value, 120, '') }))
      .filter((a: { value: string }) => a.value && !/\*\*\*/.test(a.value)),
    testCase: {
      title: str(tc.title, 120, base.testCase.title), module: str(tc.module, 80, base.testCase.module),
      testType: TYPES.includes(tc.testType) ? tc.testType : 'functional', priority: PRIOS.includes(tc.priority) ? tc.priority : base.testCase.priority,
      description: str(tc.description, 600, base.testCase.description), expected: str(tc.expected, 600, base.testCase.expected),
    },
    model: llm.model,
    tokens: { input: res.inputTokens, output: res.outputTokens },
  };
}
