import { z } from 'zod';
import { redact } from '../runner/redact.js';

/**
 * A seed plan prepares test data through the application's own API before a run
 * (customers, overdue invoices, vendors and so on). It is declarative JSON, so it is reviewed like
 * a document and never executes code.
 *
 * Placeholders usable in path, headers and body:
 *   {{name}}                 a variable captured earlier (or given in plan.vars)
 *   {{item.field}}           the current element of "each"
 *   {{cred.LABEL.username}}  / {{cred.LABEL.password}}  a stored test login
 *   {{uniq}}                 a short id that is the same for every step of one run key
 *   {{now}}, {{daysAgo:35}}, {{daysFromNow:7}}   dates as YYYY-MM-DD
 *   {{nowIso}}               a full timestamp
 */
const step = z.object({
  name: z.string().min(1),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('POST'),
  path: z.string().regex(/^\//, 'path must start with "/" (it is always relative to the application)'),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.any().optional(),
  /** Repeat the step once per element; use {{item.x}} inside. Captures become arrays when set. */
  each: z.array(z.record(z.string(), z.unknown())).optional(),
  /** Variables to keep from the JSON response: { customerId: "data.id" }. */
  capture: z.record(z.string(), z.string()).optional(),
  /** Statuses that count as success. Default: any 2xx. Add 409 to make a step safe to repeat. */
  okStatus: z.array(z.number().int()).optional(),
});

export const seedPlanSchema = z.object({
  vars: z.record(z.string(), z.string()).optional(),
  steps: z.array(step).min(1),
});

export type SeedPlan = z.infer<typeof seedPlanSchema>;

export interface SeedOptions {
  baseUrl: string;
  logins?: Record<string, { username: string; password: string }>;
  /** Same key, same {{uniq}}. Re-running with the key of an earlier run reuses its names. */
  runKey?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface SeedResult {
  vars: Record<string, unknown>;
  log: string[];
}

const isoDate = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

function lookup(obj: unknown, dotted: string): unknown {
  return dotted.split('.').reduce<unknown>((acc, k) => (acc != null && typeof acc === 'object' ? (acc as any)[k] : undefined), obj);
}

function render(template: string, scope: Record<string, unknown>, uniq: string): string {
  return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_m, expr: string) => {
    if (expr === 'uniq') return uniq;
    if (expr === 'now') return isoDate(0);
    if (expr === 'nowIso') return new Date().toISOString();
    const rel = /^(daysAgo|daysFromNow):(-?\d+)$/.exec(expr);
    if (rel) return isoDate(rel[1] === 'daysAgo' ? -Number(rel[2]) : Number(rel[2]));
    const v = lookup(scope, expr);
    if (v === undefined || v === null) throw new Error(`Seed placeholder {{${expr}}} has no value.`);
    return String(v);
  });
}

function renderDeep(value: unknown, scope: Record<string, unknown>, uniq: string): unknown {
  if (typeof value === 'string') {
    // A value that is exactly one placeholder keeps its type (a number stays a number).
    const whole = /^\{\{\s*([^}]+?)\s*\}\}$/.exec(value);
    if (whole && !/^(uniq|now|nowIso|daysAgo:|daysFromNow:)/.test(whole[1]!)) {
      const v = lookup(scope, whole[1]!);
      if (v !== undefined && v !== null) return v;
    }
    return render(value, scope, uniq);
  }
  if (Array.isArray(value)) return value.map((v) => renderDeep(v, scope, uniq));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, renderDeep(v, scope, uniq)]));
  }
  return value;
}

export async function runSeed(planInput: unknown, o: SeedOptions): Promise<SeedResult> {
  const plan = seedPlanSchema.parse(planInput);
  const doFetch = o.fetchImpl ?? fetch;
  const base = o.baseUrl.replace(/\/$/, '');
  const uniq = (o.runKey ?? Math.random().toString(36).slice(2)).replace(/[^a-z0-9]/gi, '').slice(0, 8).toLowerCase() || 'run';
  const vars: Record<string, unknown> = { ...(plan.vars ?? {}) };
  const log: string[] = [];

  for (const s of plan.steps) {
    const items = s.each ?? [undefined];
    const collected: Record<string, unknown[]> = {};
    for (let idx = 0; idx < items.length; idx++) {
      if (o.signal?.aborted) throw new Error('Seeding was cancelled.');
      const scope = { ...vars, cred: o.logins ?? {}, item: items[idx] ?? {}, index: idx };
      const label = s.each ? `${s.name} [${idx + 1}/${items.length}]` : s.name;
      const path = render(s.path, scope, uniq);
      const headers: Record<string, string> = { Accept: 'application/json' };
      for (const [k, v] of Object.entries(s.headers ?? {})) headers[k] = render(v, scope, uniq);
      let body: string | undefined;
      if (s.body !== undefined && s.method !== 'GET') {
        headers['Content-Type'] ??= 'application/json';
        body = JSON.stringify(renderDeep(s.body, scope, uniq));
      }
      const res = await doFetch(`${base}${path}`, { method: s.method, headers, body, signal: o.signal });
      const text = await res.text();
      const ok = s.okStatus ? s.okStatus.includes(res.status) : res.status >= 200 && res.status < 300;
      if (!ok) {
        throw new Error(`Seed step "${label}" failed: ${s.method} ${path} returned ${res.status}. ${redact(text.slice(0, 200))}`);
      }
      log.push(`${label}: ${s.method} ${path} -> ${res.status}`);
      if (s.capture) {
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          throw new Error(`Seed step "${label}" needed JSON to capture from, but the response was not JSON.`);
        }
        for (const [name, p] of Object.entries(s.capture)) {
          const v = lookup(json, p);
          if (v === undefined) {
            if (s.okStatus?.includes(res.status) && res.status >= 400) continue; // e.g. "already exists" has nothing to capture
            throw new Error(`Seed step "${label}": could not find "${p}" in the response to capture as ${name}.`);
          }
          if (s.each) (collected[name] ??= []).push(v);
          else vars[name] = v;
        }
      }
    }
    for (const [k, arr] of Object.entries(collected)) vars[k] = arr;
  }
  return { vars, log };
}
