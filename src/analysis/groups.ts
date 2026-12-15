import { createHash } from 'node:crypto';
import { errorType } from '../compiler/failureAnalysis.js';

/** Where a failure most likely sits. Worked out from the evidence; the AI's view is used when there is one. */
export type Area = 'configuration' | 'api_service' | 'test_data' | 'ui_validation' | 'environment' | 'test_logic' | 'other';
export const AREAS: Area[] = ['configuration', 'api_service', 'test_data', 'ui_validation', 'environment', 'test_logic', 'other'];
export const AREA_LABEL: Record<Area, string> = {
  configuration: 'Configuration issue', api_service: 'API / Service error', test_data: 'Data issue', ui_validation: 'UI / Validation',
  environment: 'Environment', test_logic: 'Test logic', other: 'Other',
};

export interface FailureInput { message: string; network: string; console?: string }

/** An address with its ids taken out, so /invoices/123 and /invoices/456 count as the same place. */
export function normalisePath(url: string): string {
  let p = url;
  try { p = new URL(url).pathname; } catch { p = url.split('?')[0] ?? url; }
  return p.replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '/:id').replace(/\/\d+(?=\/|$)/g, '/:id').replace(/\/[A-Za-z0-9_-]{20,}(?=\/|$)/g, '/:id').slice(0, 120);
}

/** The first server error (5xx) in the network evidence, as "POST /api/auth/reset". */
export function serverError(network: string): { status: number; endpoint: string } | null {
  for (const l of network.split('\n')) {
    const m = /^(5\d\d) ([A-Z]+) (\S+)/.exec(l.trim());
    if (m) return { status: Number(m[1]), endpoint: `${m[2]} ${normalisePath(m[3]!)}` };
  }
  return null;
}

/** What a failed step was looking for, e.g. getByText(/reset link sent/i) → reset link sent. */
export function locatorTarget(message: string): string {
  const m = /(getBy\w+|locator)\(\s*(?:['"`/])([^'"`/)]{1,80})/.exec(message);
  return m ? `${m[1]}: ${m[2]!.trim().toLowerCase()}` : '';
}

/** Words of a message without numbers, ids and quotes, for comparing failures. */
export function tokens(message: string): Set<string> {
  const t = message.toLowerCase().replace(/https?:\/\/\S+/g, (u) => normalisePath(u)).replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/g, ' ').replace(/\d+(ms|s)?\b/g, ' ')
    .split(/[^a-z:/_-]+/).filter((w) => w.length > 2 && !['the', 'and', 'for', 'with', 'was', 'not'].includes(w));
  return new Set(t);
}

/** How alike two failures are, 0 to 100. */
export function similarity(a: FailureInput, b: FailureInput): number {
  const sa = serverError(a.network), sb = serverError(b.network);
  const ta = tokens(a.message), tb = tokens(b.message);
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  const union = ta.size + tb.size - inter;
  let score = union ? inter / union : 0;
  if (errorType(a.message) === errorType(b.message)) score = score * 0.8 + 0.2;
  if (sa && sb && sa.endpoint === sb.endpoint) score = Math.max(score, 0.9);
  const la = locatorTarget(a.message), lb = locatorTarget(b.message);
  if (la && la === lb) score = Math.max(score, 0.85);
  return Math.round(Math.min(1, score) * 100);
}

/** One key per kind of failure: the same error type at the same endpoint or element. */
export function signature(f: FailureInput): { key: string; label: string; errorType: string; endpoint: string; target: string } {
  const type = errorType(f.message);
  const se = serverError(f.network);
  const target = locatorTarget(f.message);
  const first = (f.message.split('\n').find((l) => l.trim()) ?? '').toLowerCase().replace(/\d+/g, '#').replace(/["'`].*?["'`]/g, '"…"').slice(0, 90);
  const basis = se ? `http|${se.endpoint}` : target ? `loc|${type}|${target}` : `msg|${type}|${first}`;
  const key = createHash('sha1').update(basis).digest('hex').slice(0, 12);
  const label = se ? `${se.status} from ${se.endpoint}` : target ? `${type}: ${target.replace(/^\w+: /, '')}` : `${type}${first ? `: ${first.slice(0, 60)}` : ''}`;
  return { key, label, errorType: type, endpoint: se?.endpoint ?? '', target };
}

/** The area from the evidence alone. */
export function areaFromEvidence(f: FailureInput): Area {
  const t = errorType(f.message);
  if (serverError(f.network) || /^FAILED /m.test(f.network)) return 'api_service';
  if (t === 'Sign-in failed' || /missing|not configured|api key|smtp|environment variable|credential/i.test(f.message)) return 'configuration';
  if (t === 'Network error' || (t === 'Timeout' && !/locator|getBy/i.test(f.message))) return 'environment';
  if (/already exists|duplicate|no data|seed|test data/i.test(f.message)) return 'test_data';
  if (t === 'Element not found' || t === 'Assertion failure' || t === 'More than one element matched') return 'ui_validation';
  return 'other';
}

/** The AI's area when it gave one, otherwise the evidence's. */
export function areaOf(f: FailureInput, ai?: { area?: string; probableCause?: { category?: string } } | null): Area {
  if (ai?.area && (AREAS as string[]).includes(ai.area)) return ai.area as Area;
  if (ai?.probableCause?.category === 'test_data') return 'test_data';
  if (ai?.probableCause?.category === 'environment') return 'environment';
  if (ai?.probableCause?.category === 'test_issue') return 'test_logic';
  return areaFromEvidence(f);
}

/** The AI's confidence as a number, for old answers that only said low, medium or high. */
export function confidencePct(ai: { confidencePct?: number; probableCause?: { confidence?: string } } | null | undefined): number | null {
  if (!ai) return null;
  if (typeof ai.confidencePct === 'number' && ai.confidencePct >= 0 && ai.confidencePct <= 100) return Math.round(ai.confidencePct);
  return { low: 40, medium: 70, high: 90 }[ai.probableCause?.confidence ?? ''] ?? null;
}
