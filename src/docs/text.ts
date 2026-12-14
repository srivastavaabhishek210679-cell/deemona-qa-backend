// Plain text from a requirements document, for AI Test Generation.
import mammoth from 'mammoth';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import ExcelJS from 'exceljs';
import { cellText } from './parseXlsx.js';

export const MAX_TEXT = 60_000;

export async function documentText(buf: Buffer, ext: string): Promise<string> {
  let text = '';
  if (ext === '.docx') text = (await mammoth.extractRawText({ buffer: buf })).value;
  else if (ext === '.pdf') {
    const doc = await getDocument({ data: new Uint8Array(buf), useSystemFonts: true, isEvalSupported: false } as any).promise;
    const parts: string[] = [];
    for (let p = 1; p <= doc.numPages && parts.join('\n').length < MAX_TEXT; p++) {
      const tc = await (await doc.getPage(p)).getTextContent();
      let line = '';
      let lastY: number | null = null;
      for (const it of tc.items as any[]) {
        if (typeof it.str !== 'string') continue;
        const y = it.transform?.[5];
        if (lastY !== null && Math.abs(y - lastY) > 2) { parts.push(line); line = ''; }
        line += it.str; lastY = y;
      }
      if (line) parts.push(line);
    }
    await (doc as any).destroy?.();
    text = parts.join('\n');
  } else if (ext === '.xlsx') {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as any);
    const lines: string[] = [];
    wb.worksheets.forEach((ws) => ws.eachRow({ includeEmpty: false }, (r) => lines.push((r.values as ExcelJS.CellValue[]).slice(1).map((v) => cellText(v)).filter(Boolean).join(' | '))));
    text = lines.join('\n');
  } else text = buf.toString('utf8');
  return text.replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_TEXT);
}
