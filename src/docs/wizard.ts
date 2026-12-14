// The import wizard: read every table in a file, map its columns to case fields, then check each row.
import ExcelJS from 'exceljs';
import mammoth from 'mammoth';
import { parse } from 'node-html-parser';
import { readFile } from 'node:fs/promises';
import { loadWorkbook, cellText } from './parseXlsx.js';
import { parsePdf } from './parsePdf.js';
import {
  CASE_ID, extractDependencies, makeScenario, normalizeSpace, toPriority, toTags, toTestType, type ParsedScenario,
} from './types.js';

export const FIELDS = ['id', 'title', 'module', 'steps', 'expected', 'preconditions', 'testData', 'priority', 'testType', 'tags'] as const;
export type Field = (typeof FIELDS)[number];
export const REQUIRED: Field[] = ['id', 'steps', 'expected'];
/** Field -> header text of the column it comes from ('' = not mapped). By name, so one mapping fits several tables. */
export type Mapping = Partial<Record<Field, string>>;

export interface SourceTable { name: string; section: string; header: string[]; rows: string[][] }
export interface ReadFile { kind: 'tables' | 'text'; tables: SourceTable[]; textScenarios?: ParsedScenario[]; warnings: string[] }

const SYNONYMS: Record<Field, string[]> = {
  id: ['id', 'case id', 'test id', 'test case id', 'tc id', 'tc no', 'tc #', 'scenario id', 'test case no', 'test case number', 'case no', 'key', 'test key'],
  title: ['title', 'case description', 'test case title', 'test case name', 'name', 'summary', 'test title', 'description', 'test case', 'scenario', 'test scenario'],
  module: ['module', 'feature', 'area', 'section', 'component', 'folder', 'suite', 'functional area', 'epic'],
  steps: ['steps', 'step', 'test steps', 'procedure', 'action', 'actions', 'step description', 'test procedure', 'steps to reproduce', 'step action'],
  expected: ['expected', 'expected result', 'expected results', 'expected outcome', 'expected behaviour', 'expected behavior', 'expected output'],
  preconditions: ['preconditions', 'precondition', 'pre-conditions', 'pre-condition', 'prerequisites', 'prerequisite', 'setup'],
  testData: ['test data', 'data', 'input data', 'inputs', 'test input'],
  priority: ['priority', 'prio', 'importance'],
  testType: ['test type', 'type', 'category', 'test category', 'testing type'],
  tags: ['tags', 'tag', 'labels', 'label', 'keywords'],
};
const clean = (h: string) => h.trim().toLowerCase().replace(/[*:]/g, '').replace(/\s+/g, ' ').trim();

/** Best guess for each field from header names. Each column is used once. */
export function autoMap(header: string[]): Mapping {
  const lower = header.map(clean);
  const used = new Set<number>();
  const out: Mapping = {};
  // Exact names first, then "contains" (e.g. "Expected Result (UI)").
  for (const pass of ['exact', 'contains'] as const) {
    for (const f of FIELDS) {
      if (out[f]) continue;
      const i = lower.findIndex((h, k) => !used.has(k) && h && (pass === 'exact' ? SYNONYMS[f].includes(h) : SYNONYMS[f].some((s) => s.length > 3 && h.includes(s))));
      if (i >= 0) { out[f] = header[i]!; used.add(i); }
    }
  }
  // "Test Scenario" is a title only when there is no better title column.
  return out;
}

export function headerSignature(header: string[]): string {
  return header.map(clean).filter(Boolean).join('|');
}

function detectHeader(rows: string[][]): number {
  const scored = rows.slice(0, 15).map((r, i) => {
    const m = autoMap(r);
    return { i, n: Object.keys(m).length + (m.id ? 2 : 0) + (m.steps ? 1 : 0) + (m.expected ? 1 : 0) };
  });
  const best = scored.sort((a, b) => b.n - a.n)[0];
  return best && best.n >= 3 ? best.i : rows.findIndex((r) => r.filter(Boolean).length >= 2);
}

function toTable(name: string, section: string, raw: string[][]): SourceTable | null {
  const rows = raw.map((r) => r.map((c) => normalizeSpace(c ?? ''))).filter((r) => r.some(Boolean));
  if (rows.length < 2) return null;
  const h = Math.max(0, detectHeader(rows));
  const header = rows[h]!.map((c, i) => c || `Column ${i + 1}`);
  // Two columns with the same name would be ambiguous in a by-name mapping.
  const seen = new Map<string, number>();
  const uniq = header.map((c) => { const n = (seen.get(c) ?? 0) + 1; seen.set(c, n); return n > 1 ? `${c} (${n})` : c; });
  return { name, section, header: uniq, rows: rows.slice(h + 1) };
}

/** Splits CSV text, with quotes, choosing the delimiter (comma, semicolon or tab) from the first line. */
export function parseCsv(text: string): string[][] {
  const t = text.replace(/^﻿/, '');
  const first = t.split(/\r?\n/, 1)[0] ?? '';
  const delim = [',', ';', '\t'].map((d) => [d, first.split(d).length] as const).sort((a, b) => b[1] - a[1])[0]![0];
  const rows: string[][] = [];
  let row: string[] = [], cell = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i]!;
    if (q) {
      if (ch === '"') { if (t[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch;
    } else if (ch === '"' && cell === '') q = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && t[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

export async function readImportFile(path: string, ext: string): Promise<ReadFile> {
  const tables: SourceTable[] = [];
  const warnings: string[] = [];
  if (ext === '.xlsx') {
    const wb = await loadWorkbook(path);
    wb.worksheets.forEach((ws) => {
      const raw: string[][] = [];
      ws.eachRow({ includeEmpty: false }, (row) => raw.push((row.values as ExcelJS.CellValue[]).slice(1).map((v) => cellText(v))));
      const t = toTable(ws.name, ws.name, raw);
      if (t) tables.push(t);
    });
  } else if (ext === '.csv') {
    const t = toTable('CSV', '', parseCsv(await readFile(path, 'utf8')));
    if (t) tables.push(t);
  } else if (ext === '.docx') {
    const { value: html } = await mammoth.convertToHtml({ path });
    let section = '';
    let n = 0;
    for (const node of parse(html).childNodes) {
      const tag = (node as any).rawTagName?.toLowerCase?.();
      if (!tag) continue;
      if (/^h[1-6]$/.test(tag)) section = normalizeSpace(node.text);
      else if (tag === 'table') {
        const raw = (node as any).querySelectorAll('tr').map((tr: any) => tr.querySelectorAll('th,td').map((c: any) => c.text as string)) as string[][];
        const t = toTable(`Table ${++n}${section ? ' · ' + section : ''}`, section, raw);
        if (t) tables.push(t);
      }
    }
  } else if (ext === '.md' || ext === '.markdown') {
    const lines = (await readFile(path, 'utf8')).split(/\r?\n/);
    const split = (l: string) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    const sep = (l: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
    let section = '';
    let n = 0;
    for (let i = 0; i < lines.length; i++) {
      const hd = /^#{1,6}\s+(.*)$/.exec(lines[i]!);
      if (hd) { section = hd[1]!.trim(); continue; }
      if (lines[i]!.includes('|') && i + 1 < lines.length && sep(lines[i + 1]!)) {
        const raw = [split(lines[i]!)];
        let j = i + 2;
        while (j < lines.length && lines[j]!.includes('|') && lines[j]!.trim()) raw.push(split(lines[j++]!));
        const t = toTable(`Table ${++n}${section ? ' · ' + section : ''}`, section, raw);
        if (t) tables.push(t);
        i = j - 1;
      }
    }
  } else if (ext === '.pdf') {
    // PDFs have no reliable columns: the existing reader finds the cases, and there is nothing to map.
    const r = await parsePdf(path);
    return { kind: 'text', tables: [], textScenarios: r.scenarios, warnings: r.warnings };
  } else {
    throw new Error(`Unsupported file type "${ext}".`);
  }
  if (!tables.length) warnings.push('No tables were found in the file.');
  return { kind: 'tables', tables, warnings };
}

export interface CheckedRow {
  row: number; // 1-based row number in its table, after the header
  table: string;
  id: string;
  title: string;
  module: string;
  priority: string;
  testType: string;
  tags: string[];
  expected: string;
  issues: string[];
  status: 'new' | 'update' | 'unchanged' | 'duplicate' | 'invalid';
  scenario?: ParsedScenario;
}

const KEYWORD_TAGS: [RegExp, string][] = [
  [/\b(log ?in|sign ?in|log ?out|sign ?out|otp|2fa)\b/i, 'login'], [/\bpassword\b/i, 'password'], [/\b(pay|payment|razorpay|upi|card)\b/i, 'payment'],
  [/\binvoice/i, 'invoice'], [/\breport/i, 'report'], [/\bexport|download/i, 'export'], [/\bsearch|filter/i, 'search'], [/\bupload|import/i, 'upload'],
  [/\bemail|mail\b/i, 'email'], [/\b(role|permission|access|tenant|isolation|security)\b/i, 'security'], [/\bapi\b/i, 'api'], [/\bmobile|phone|responsive/i, 'mobile'],
];

/** Turns mapped rows into cases and checks each one. `existing` is id -> current wording hash. */
export function checkRows(
  tables: SourceTable[],
  mapping: Mapping,
  existing: Map<string, string>,
  opts: { autoTags?: boolean; skipDuplicates?: boolean } = {},
): CheckedRow[] {
  const out: CheckedRow[] = [];
  const seen = new Set<string>();
  for (const t of tables) {
    const col = (f: Field) => (mapping[f] ? t.header.indexOf(mapping[f]!) : -1);
    const c = Object.fromEntries(FIELDS.map((f) => [f, col(f)])) as Record<Field, number>;
    t.rows.forEach((r, k) => {
      const v = (f: Field) => (c[f] >= 0 ? normalizeSpace(r[c[f]] ?? '') : '');
      if (!r.some((x) => normalizeSpace(x))) return;
      const id = v('id').replace(/\s+/g, '').toUpperCase();
      const issues: string[] = [];
      if (!id) issues.push('No test case ID');
      else if (!CASE_ID.test(id)) issues.push(`ID "${id}" is not in the AUTH-01 / TC-FIN-001 form`);
      if (!v('steps')) issues.push('No steps');
      if (!v('expected')) issues.push('No expected result');
      const extra = [['Preconditions', v('preconditions')], ['Test data', v('testData')]].filter(([, x]) => x).map(([a, x]) => `${a}: ${x}`);
      const steps = extra.length ? `${v('steps')} ${extra.join(' ')}` : v('steps');
      const rec: CheckedRow = {
        row: k + 1, table: t.name, id, title: v('title'), module: v('module') || t.section, priority: '', testType: '', tags: [], expected: v('expected'), issues, status: 'invalid',
      };
      if (!issues.length) {
        const sc = makeScenario(id, v('module') || t.section || 'General', steps, v('expected'), extractDependencies(`${v('steps')} ${v('expected')}`, id), v('title') || undefined);
        if (c.priority >= 0) sc.priority = toPriority(v('priority'));
        if (c.testType >= 0) sc.testType = toTestType(v('testType'));
        if (c.tags >= 0) sc.tags = toTags(v('tags'));
        if (opts.autoTags) {
          const words = `${sc.title} ${sc.section}`;
          const auto = KEYWORD_TAGS.filter(([re]) => re.test(words)).map(([, tag]) => tag);
          sc.tags = [...new Set([...(sc.tags ?? []), ...auto])].slice(0, 12);
        }
        rec.title = sc.title; rec.module = sc.section;
        rec.priority = sc.priority ?? ''; rec.testType = sc.testType ?? ''; rec.tags = sc.tags ?? [];
        rec.scenario = sc;
        if (seen.has(id)) { rec.status = 'duplicate'; rec.issues.push(`ID ${id} appears earlier in the file`); }
        else {
          seen.add(id);
          const before = existing.get(id);
          rec.status = before === undefined ? 'new' : before === sc.sourceHash ? 'unchanged' : 'update';
        }
      } else if (id && seen.has(id)) rec.issues.push(`ID ${id} appears earlier in the file`);
      out.push(rec);
    });
  }
  void opts.skipDuplicates;
  return out;
}

export function scenariosFromText(list: ParsedScenario[], existing: Map<string, string>, opts: { autoTags?: boolean } = {}): CheckedRow[] {
  return list.map((sc, i) => {
    if (opts.autoTags) {
      const auto = KEYWORD_TAGS.filter(([re]) => re.test(`${sc.title} ${sc.section}`)).map(([, t]) => t);
      sc.tags = [...new Set([...(sc.tags ?? []), ...auto])];
    }
    const before = existing.get(sc.id);
    return {
      row: i + 1, table: 'PDF', id: sc.id, title: sc.title, module: sc.section, priority: sc.priority ?? '', testType: sc.testType ?? '', tags: sc.tags ?? [],
      expected: sc.expected, issues: [], status: before === undefined ? 'new' : before === sc.sourceHash ? 'unchanged' : 'update', scenario: sc,
    } as CheckedRow;
  });
}
