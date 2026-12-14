import path from 'node:path';
import { parseDocx } from './parseDocx.js';
import { parseMarkdown } from './parseMarkdown.js';
import { parsePdf } from './parsePdf.js';
import { parseXlsx } from './parseXlsx.js';
import type { ParseResult } from './types.js';

export * from './types.js';

/** Picks the right reader from the file extension and checks the result for duplicate IDs. */
export async function parseDocument(file: string): Promise<ParseResult> {
  const ext = path.extname(file).toLowerCase();
  let result: ParseResult;
  switch (ext) {
    case '.pdf':
      result = await parsePdf(file);
      break;
    case '.docx':
      result = await parseDocx(file);
      break;
    case '.xlsx':
      result = await parseXlsx(file);
      break;
    case '.md':
    case '.markdown':
      result = await parseMarkdown(file);
      break;
    default:
      throw new Error(`Unsupported document type "${ext}". Use .pdf, .docx, .xlsx or .md.`);
  }
  const seen = new Set<string>();
  const unique = [];
  for (const s of result.scenarios) {
    if (seen.has(s.id)) {
      result.warnings.push(`Duplicate case ID ${s.id}; the later copy was ignored.`);
      continue;
    }
    seen.add(s.id);
    unique.push(s);
  }
  const known = new Set(unique.map((s) => s.id));
  for (const s of unique) {
    for (const d of s.dependsOn) {
      if (!known.has(d)) result.warnings.push(`${s.id} depends on ${d}, which is not in the document.`);
    }
    s.dependsOn = s.dependsOn.filter((d) => known.has(d));
  }
  return { scenarios: unique, warnings: result.warnings };
}
