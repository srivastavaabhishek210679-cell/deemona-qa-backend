import { readFile } from 'node:fs/promises';
import { rowsToScenarios, type ParseResult, type ParsedScenario } from './types.js';

const splitRow = (line: string): string[] =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());

const isSeparator = (line: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);

/** Reads pipe tables under Markdown headings. The nearest heading above a table is its section. */
export function parseMarkdownText(text: string): ParseResult {
  const warnings: string[] = [];
  const scenarios: ParsedScenario[] = [];
  const lines = text.split(/\r?\n/);
  let section = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      section = heading[1]!.trim();
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && isSeparator(lines[i + 1]!)) {
      const rows = [splitRow(line)];
      let j = i + 2;
      while (j < lines.length && lines[j]!.includes('|') && lines[j]!.trim() !== '') {
        rows.push(splitRow(lines[j]!));
        j++;
      }
      scenarios.push(...rowsToScenarios(rows, section, warnings));
      i = j - 1;
    }
  }
  return { scenarios, warnings };
}

export async function parseMarkdown(path: string): Promise<ParseResult> {
  return parseMarkdownText(await readFile(path, 'utf8'));
}
