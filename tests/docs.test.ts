import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Document, HeadingLevel, Packer, Paragraph, Table, TableCell, TableRow } from 'docx';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseDocument } from '../src/docs/index.js';
import { parseMarkdownText } from '../src/docs/parseMarkdown.js';
import { extractDependencies } from '../src/docs/types.js';

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'qa-docs-'));
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

const byId = (r: { scenarios: { id: string }[] }) => Object.fromEntries(r.scenarios.map((s) => [s.id, s])) as Record<string, any>;

describe('PDF (tester guide layout)', () => {
  it('reads cases from tables, including wrapped IDs, compound IDs and tables that continue on a new page', async () => {
    const r = await parseDocument('tests/fixtures/mini-guide.pdf');
    expect(r.warnings).toEqual([]);
    expect(r.scenarios.map((s) => s.id)).toEqual([
      'AUTH-01', 'AUTH-02', 'AUTH-03', 'AR-01', 'AR-04', 'AR-05',
      'INT-CRM-01', 'INT-CRM-02', 'SMOKE-01', 'SMOKE-02',
    ]);
    const s = byId(r);
    expect(s['AUTH-01'].steps).toBe('Sign up a new company with valid details and accept the terms');
    expect(s['AUTH-01'].expected).toContain('land in the app as Owner');
    expect(s['AUTH-01'].section).toBe('Sign-in and accounts (AUTH)');
    expect(s['INT-CRM-01'].section).toBe('CRM connections (INT-CRM)');
  });

  it('ignores case IDs mentioned in ordinary paragraphs', async () => {
    const r = await parseDocument('tests/fixtures/mini-guide.pdf');
    expect(r.scenarios.find((s) => s.id === 'AUTH-99')).toBeUndefined();
  });

  it('picks up "Depends on" notes', async () => {
    const r = await parseDocument('tests/fixtures/mini-guide.pdf');
    expect(byId(r)['AR-04'].dependsOn).toEqual(['AR-01']);
  });

  it('turns the smoke checklist bullets into SMOKE cases and stops at the next heading', async () => {
    const r = await parseDocument('tests/fixtures/mini-guide.pdf');
    const smoke = r.scenarios.filter((s) => s.section === 'Smoke checklist');
    expect(smoke.map((s) => s.title)).toEqual([
      'The site loads over HTTPS and the health address returns status ok',
      'Sign in as Owner; the dashboard shows real numbers',
    ]);
  });

  it('gives a stable hash that changes only when the wording changes', async () => {
    const a = byId(await parseDocument('tests/fixtures/mini-guide.pdf'));
    const b = byId(await parseDocument('tests/fixtures/mini-guide.pdf'));
    expect(a['AR-01'].sourceHash).toBe(b['AR-01'].sourceHash);
    expect(a['AR-01'].sourceHash).not.toBe(a['AR-05'].sourceHash);
  });
});

const realGuide = process.env.QA_GUIDE_PDF || '/mnt/user-data/uploads/89a59ab5-Deemona_AI_Finance_OS_Testers_Guide.pdf';
(existsSync(realGuide) ? describe : describe.skip)('the real Finance OS tester guide', () => {
  it('finds all 313 cases plus the 12 smoke checks, matching the guide\'s own section totals', async () => {
    const r = await parseDocument(realGuide);
    expect(r.warnings).toEqual([]);
    const cases = r.scenarios.filter((s) => s.section !== 'Smoke checklist');
    expect(cases).toHaveLength(313);
    expect(r.scenarios.filter((s) => s.section === 'Smoke checklist')).toHaveLength(12);
    const count = (prefixes: string[]) => cases.filter((s) => prefixes.some((p) => s.id.startsWith(`${p}-`))).length;
    expect(count(['AUTH', 'ACC', 'AR', 'AP', 'TRS'])).toBe(64);
    expect(count(['TAX', 'PAY', 'PRO', 'INV', 'AST', 'EXP', 'BUD', 'PRJ', 'CMP', 'CRM'])).toBe(74);
    expect(count(['DSH', 'FCS', 'RSK', 'CFO', 'ACT', 'WA', 'MEM'])).toBe(58);
    expect(count(['RPT', 'AUT', 'EVT', 'EML', 'WFL'])).toBe(39);
    expect(count(['INT'])).toBe(44);
    expect(count(['SEC', 'PRF', 'REL'])).toBe(34);
    expect(cases.every((s) => s.steps.length > 5 && s.expected.length > 3)).toBe(true);
  }, 60_000);
});

describe('Markdown', () => {
  it('reads pipe tables and uses the nearest heading as the section', () => {
    const md = [
      '# Guide', '', '## Receivables (AR)', '',
      '| ID | Steps | Expected |', '|----|-------|----------|',
      '| AR-01 | Create a customer | Saved |', '| AR-02 | Create an invoice | Total is right |', '',
      '## Payables (AP)', '', '| Case ID | Test Steps | Expected Result |', '| --- | --- | --- |',
      '| AP-01 | Create a vendor | Saved |',
    ].join('\n');
    const r = parseMarkdownText(md);
    expect(r.scenarios.map((s) => [s.id, s.section])).toEqual([
      ['AR-01', 'Receivables (AR)'], ['AR-02', 'Receivables (AR)'], ['AP-01', 'Payables (AP)'],
    ]);
  });

  it('ignores tables that are not test cases', () => {
    const r = parseMarkdownText('| Role | Access |\n|---|---|\n| Owner | All |');
    expect(r.scenarios).toEqual([]);
  });
});

describe('Word and Excel', () => {
  it('reads Word tables under headings', async () => {
    const cell = (t: string) => new TableCell({ children: [new Paragraph(t)] });
    const row = (...t: string[]) => new TableRow({ children: t.map(cell) });
    const doc = new Document({
      sections: [{
        children: [
          new Paragraph({ text: 'Accounting (ACC)', heading: HeadingLevel.HEADING_2 }),
          new Table({ rows: [row('ID', 'Steps', 'Expected'), row('ACC-01', 'Add an account', 'Appears in the chart'), row('ACC-02', 'Add a duplicate code', 'Rejected')] }),
        ],
      }],
    });
    const file = path.join(dir, 'guide.docx');
    await writeFile(file, await Packer.toBuffer(doc));
    const r = await parseDocument(file);
    expect(r.scenarios.map((s) => [s.id, s.section, s.expected])).toEqual([
      ['ACC-01', 'Accounting (ACC)', 'Appears in the chart'],
      ['ACC-02', 'Accounting (ACC)', 'Rejected'],
    ]);
  });

  it('reads Excel sheets even when a title row sits above the header, and warns about other sheets', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Receivables');
    ws.addRow(['Finance OS test cases']);
    ws.addRow([]);
    ws.addRow(['ID', 'Steps', 'Expected result']);
    ws.addRow(['AR-01', 'Create a customer', 'Saved']);
    ws.addRow(['AR-02', 'Create an invoice', 'Total is right']);
    wb.addWorksheet('Notes').addRow(['Just some notes']);
    const file = path.join(dir, 'guide.xlsx');
    await wb.xlsx.writeFile(file);
    const r = await parseDocument(file);
    expect(r.scenarios.map((s) => [s.id, s.section])).toEqual([['AR-01', 'Receivables'], ['AR-02', 'Receivables']]);
    expect(r.warnings.join(' ')).toContain('Notes');
  });
});

describe('parseDocument safeguards', () => {
  it('rejects unsupported file types', async () => {
    await expect(parseDocument('guide.txt')).rejects.toThrow('Unsupported document type');
  });

  it('keeps the first of duplicate IDs and warns', async () => {
    const file = path.join(dir, 'dup.md');
    await writeFile(file, '## X\n| ID | Steps | Expected |\n|--|--|--|\n| XX-01 | first | a |\n| XX-01 | second | b |\n');
    const r = await parseDocument(file);
    expect(r.scenarios).toHaveLength(1);
    expect(r.scenarios[0]!.steps).toBe('first');
    expect(r.warnings.join(' ')).toContain('Duplicate case ID XX-01');
  });

  it('drops dependencies on unknown cases and warns', async () => {
    const file = path.join(dir, 'dep.md');
    await writeFile(file, '## X\n| ID | Steps | Expected |\n|--|--|--|\n| XX-01 | Do it. Depends on: XX-09 | ok |\n');
    const r = await parseDocument(file);
    expect(r.scenarios[0]!.dependsOn).toEqual([]);
    expect(r.warnings.join(' ')).toContain('XX-09');
  });

  it('extractDependencies handles lists and ignores the case itself', () => {
    expect(extractDependencies('Depends on: AR-01, AR-02 and INT-CRM-03', 'AR-02')).toEqual(['AR-01', 'INT-CRM-03']);
    expect(extractDependencies('No dependency here', 'AR-02')).toEqual([]);
  });
});
