import { createHash } from 'node:crypto';

/** One test case from a scenario document, in a format-independent shape. */
export interface ParsedScenario {
  id: string; // e.g. "AUTH-01"
  section: string; // e.g. "Sign-in and accounts (AUTH)"
  title: string; // short label derived from the steps
  steps: string;
  expected: string;
  dependsOn: string[];
  sourceHash: string;
}

export interface ParseResult {
  scenarios: ParsedScenario[];
  warnings: string[];
}

// Module code, optional sub-module (INT-CRM-01), then a number.
export const CASE_ID = /^[A-Z]{2,8}(-[A-Z]{2,8})?-\d{1,3}$/;

export function normalizeSpace(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

export function makeScenario(
  id: string,
  section: string,
  steps: string,
  expected: string,
  dependsOn: string[] = [],
  title?: string,
): ParsedScenario {
  const cleanSteps = normalizeSpace(steps);
  const cleanExpected = normalizeSpace(expected);
  const firstSentence = cleanSteps.split(/(?<=\.)\s/)[0] ?? cleanSteps;
  const title_ = firstSentence.length > 90 ? `${firstSentence.slice(0, 87)}…` : firstSentence;
  return {
    id,
    section,
    title: title ? normalizeSpace(title).slice(0, 120) : title_,
    steps: cleanSteps,
    expected: cleanExpected,
    dependsOn,
    // The hash is what tells the compiler a scenario's wording has changed.
    sourceHash: createHash('sha256').update(`${id}\n${cleanSteps}\n${cleanExpected}`).digest('hex').slice(0, 16),
  };
}

/** Finds the columns for ID, Steps and Expected in a header row. Returns indexes or null. */
export function findColumns(header: string[]): {
  id: number;
  steps: number;
  expected: number;
  title: number;
  module: number;
  preconditions: number;
  testData: number;
} | null {
  const lower = header.map((h) => h.trim().toLowerCase());
  const id = lower.findIndex((h) => ['id', 'case id', 'test id', 'test case id', 'tc id', 'scenario id'].includes(h));
  const steps = lower.findIndex((h) => ['steps', 'step', 'test steps', 'procedure', 'action', 'actions'].includes(h));
  const expected = lower.findIndex((h) =>
    ['expected', 'expected result', 'expected results', 'expected outcome'].includes(h),
  );
  const at = (names: string[]) => lower.findIndex((h) => names.includes(h));
  return id >= 0 && steps >= 0 && expected >= 0
    ? {
        id,
        steps,
        expected,
        title: at(['case description', 'title', 'test case title', 'test case name', 'name', 'summary']),
        module: at(['module', 'feature', 'area', 'section']),
        preconditions: at(['preconditions', 'precondition', 'pre-conditions', 'prerequisites']),
        testData: at(['test data', 'data']),
      }
    : null;
}

/** Shared by every table-based format: turns header + rows into scenarios. */
export function rowsToScenarios(
  rows: string[][],
  section: string,
  warnings: string[],
): ParsedScenario[] {
  const out: ParsedScenario[] = [];
  const header = rows[0];
  const cols = header ? findColumns(header) : null;
  if (!cols) return out;
  for (const row of rows.slice(1)) {
    const id = normalizeSpace(row[cols.id] ?? '').replace(/\s+/g, '');
    if (!CASE_ID.test(id)) {
      if (id) warnings.push(`Skipped a row whose ID "${id}" does not look like a case ID.`);
      continue;
    }
    const rawSteps = row[cols.steps] ?? '';
    const expected = row[cols.expected] ?? '';
    // Optional columns used by common test-case templates: what must be true
    // first and which data to use are part of the case, so they go with the steps.
    const extra = [
      cols.preconditions >= 0 ? ['Preconditions', row[cols.preconditions]] : null,
      cols.testData >= 0 ? ['Test data', row[cols.testData]] : null,
    ]
      .filter((e): e is string[] => !!e && !!normalizeSpace(e[1] ?? ''))
      .map(([k, v]) => `${k}: ${normalizeSpace(v!)}`);
    const steps = extra.length ? `${rawSteps} ${extra.join(' ')}` : rawSteps;
    const title = cols.title >= 0 ? row[cols.title] : undefined;
    const mod = cols.module >= 0 ? normalizeSpace(row[cols.module] ?? '') : '';
    out.push(
      makeScenario(id, mod || section, steps, expected, extractDependencies(`${rawSteps} ${expected}`, id), title),
    );
  }
  return out;
}

/** Looks for "Depends on: AR-01, AR-02" style notes in the steps or expected text. */
export function extractDependencies(text: string, ownId: string): string[] {
  const m = /depends on[:\s]+((?:[A-Z]{2,8}(?:-[A-Z]{2,8})?-\d{1,3}[,\s]*(?:and\s+)?)+)/i.exec(text);
  if (!m) return [];
  return [...new Set(m[1]!.match(/[A-Z]{2,8}(?:-[A-Z]{2,8})?-\d{1,3}/g) ?? [])].filter((d) => d !== ownId);
}
