import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { readFile } from 'node:fs/promises';
import { findColumns, normalizeSpace, rowsToScenarios, type ParseResult, type ParsedScenario } from './types.js';

export const cellText = (v: ExcelJS.CellValue): string => {
  if (v == null) return '';
  if (typeof v === 'object') {
    if ('richText' in v) return v.richText.map((r) => r.text).join('');
    if ('text' in v) return String((v as any).text);
    if ('result' in v) return String((v as any).result ?? '');
    return '';
  }
  return String(v);
};

/** Opens a workbook, working around files whose internal links exceljs cannot follow. */
export async function loadWorkbook(path: string): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.readFile(path);
  } catch {
    // Some generators write links between parts as absolute paths
    // ("/xl/tables/table1.xml"), which exceljs cannot follow. Make them relative
    // and leave out cell comments, which are not needed here.
    const zip = await JSZip.loadAsync(await readFile(path));
    for (const name of Object.keys(zip.files)) {
      if (/^xl\/worksheets\/_rels\/.+\.rels$/.test(name)) {
        const xml = await zip.file(name)!.async('string');
        zip.file(
          name,
          xml
            .replace(/<Relationship\b[^>]*\/(?:comments|vmlDrawing)"[^>]*\/>/g, '') // comments are not needed
            .replace(/Target="\/xl\//g, 'Target="../'),
        );
      }
    }
    await wb.xlsx.load((await zip.generateAsync({ type: 'nodebuffer' })) as any);
  }
  return wb;
}

/** Reads each worksheet that has ID, Steps and Expected columns. The sheet name is the section. */
export async function parseXlsx(path: string): Promise<ParseResult> {
  const wb = await loadWorkbook(path);
  const warnings: string[] = [];
  const scenarios: ParsedScenario[] = [];
  for (const ws of wb.worksheets) {
    const rows: string[][] = [];
    ws.eachRow({ includeEmpty: false }, (row) => {
      const values = (row.values as ExcelJS.CellValue[]).slice(1); // exceljs is 1-based
      rows.push(values.map((v) => normalizeSpace(cellText(v))));
    });
    // The header may not be the first row (title rows are common).
    const headerAt = rows.findIndex((r) => findColumns(r) !== null);
    if (headerAt < 0) {
      if (rows.length) warnings.push(`Sheet "${ws.name}" has no ID / Steps / Expected columns; skipped.`);
      continue;
    }
    scenarios.push(...rowsToScenarios(rows.slice(headerAt), ws.name, warnings));
  }
  return { scenarios, warnings };
}
