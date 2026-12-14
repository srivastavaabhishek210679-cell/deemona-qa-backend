import mammoth from 'mammoth';
import { parse } from 'node-html-parser';
import { normalizeSpace, rowsToScenarios, type ParseResult, type ParsedScenario } from './types.js';

/** Reads Word tables. The nearest heading above a table is its section. */
export async function parseDocx(path: string): Promise<ParseResult> {
  const { value: html } = await mammoth.convertToHtml({ path });
  const root = parse(html);
  const warnings: string[] = [];
  const scenarios: ParsedScenario[] = [];
  let section = '';
  for (const node of root.childNodes) {
    const tag = (node as any).rawTagName?.toLowerCase?.();
    if (!tag) continue;
    if (/^h[1-6]$/.test(tag)) {
      section = normalizeSpace(node.text);
    } else if (tag === 'table') {
      const rows = (node as any).querySelectorAll('tr').map((tr: any) =>
        tr.querySelectorAll('th,td').map((c: any) => normalizeSpace(c.text)),
      ) as string[][];
      scenarios.push(...rowsToScenarios(rows, section, warnings));
    }
  }
  return { scenarios, warnings };
}
