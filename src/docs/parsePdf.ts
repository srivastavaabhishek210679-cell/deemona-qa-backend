import { readFile } from 'node:fs/promises';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { CASE_ID, extractDependencies, makeScenario, normalizeSpace, type ParseResult, type ParsedScenario } from './types.js';

interface Item {
  s: string;
  x: number;
  y: number;
  h: number;
}
interface Line {
  y: number;
  x: number; // left edge of the first item
  h: number; // tallest item, used to tell headings from body text
  items: Item[];
}

/** Groups text fragments into visual lines, top to bottom. */
function toLines(items: Item[]): Line[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: Line[] = [];
  for (const it of sorted) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - it.y) <= 2) {
      last.items.push(it);
      last.h = Math.max(last.h, it.h);
    } else {
      lines.push({ y: it.y, x: it.x, h: it.h, items: [it] });
    }
  }
  for (const l of lines) {
    l.items.sort((a, b) => a.x - b.x);
    l.x = l.items[0]!.x;
  }
  return lines;
}

const lineText = (l: Line) => normalizeSpace(l.items.map((i) => i.s).join(' '));

interface Table {
  idX: number;
  stepsX: number;
  expectedX: number;
}

/**
 * Reads a tester's guide laid out as tables with ID, Steps and Expected columns,
 * plus an optional bullet checklist headed "Smoke checklist".
 *
 * PDF text has no real table structure, so columns are found from the x position
 * of the header words on each page, and a new case starts whenever a fragment in
 * the ID column begins with a module code such as "AUTH-". Long IDs wrap onto two
 * lines ("AUTH-" then "01"); those fragments are joined.
 */
export async function parsePdf(path: string): Promise<ParseResult> {
  const data = new Uint8Array(await readFile(path));
  const doc = await getDocument({ data, useSystemFonts: true, verbosity: 0 }).promise;
  const warnings: string[] = [];
  const scenarios: ParsedScenario[] = [];

  let section = '';
  let table: Table | null = null;
  let inSmoke = false;
  let smokeCount = 0;
  let current: { id: string; section: string; steps: string[]; expected: string[] } | null = null;

  const flush = () => {
    if (!current) return;
    const id = current.id.replace(/\s+/g, '');
    if (!CASE_ID.test(id)) {
      warnings.push(`Skipped a case with an unreadable ID "${current.id}" in ${current.section}.`);
    } else {
      const steps = current.steps.join(' ');
      const expected = current.expected.join(' ');
      scenarios.push(makeScenario(id, current.section, steps, expected, extractDependencies(`${steps} ${expected}`, id)));
    }
    current = null;
  };

  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    const items: Item[] = [];
    for (const raw of tc.items as any[]) {
      if (typeof raw.str !== 'string' || !raw.str.trim()) continue;
      items.push({ s: raw.str, x: raw.transform[4], y: raw.transform[5], h: raw.height });
    }
    for (const line of toLines(items)) {
      const text = lineText(line);
      if (/^\d+ \/ \d+$/.test(text)) continue; // page footer

      // A header row starts (or restarts, on a new page) a table.
      const words = line.items.map((i) => i.s.trim());
      if (words.includes('ID') && words.includes('Steps') && words.includes('Expected')) {
        flush();
        table = {
          idX: line.items.find((i) => i.s.trim() === 'ID')!.x,
          stepsX: line.items.find((i) => i.s.trim() === 'Steps')!.x,
          expectedX: line.items.find((i) => i.s.trim() === 'Expected')!.x,
        };
        inSmoke = false;
        continue;
      }

      const isHeading = line.h >= 12.5 && line.items.length === 1 && text.length < 90;
      const leftOfTable = table !== null && line.x < table.idX - 4;
      if (isHeading || (table && leftOfTable)) {
        flush();
        table = null;
        // The big chapter titles (about 16pt) are not sections; sub-headings (about 13pt) are.
        const isChapter = line.h >= 15.5;
        inSmoke = !isChapter && /^Smoke checklist/i.test(text);
        if (!isChapter) section = text;
        continue;
      }

      if (table) {
        const idParts: string[] = [];
        const stepParts: string[] = [];
        const expParts: string[] = [];
        for (const it of line.items) {
          if (it.x < table.stepsX - 6) idParts.push(it.s);
          else if (it.x < table.expectedX - 6) stepParts.push(it.s);
          else expParts.push(it.s);
        }
        const idText = idParts.join('').trim();
        // A long run of text in the ID column is a paragraph, not an ID: the table has ended.
        if (idText.length > 14) {
          flush();
          table = null;
          continue;
        }
        const startsCase = /^[A-Z]{2,8}-/.test(idText);
        // A wrapped ID such as "INT-CRM-" + "01" must not be mistaken for a new case.
        const previousComplete = !current || CASE_ID.test(current.id.replace(/\s+/g, ''));
        if (startsCase && previousComplete) {
          flush();
          current = { id: idText, section, steps: [], expected: [] };
        } else if (current && idText) {
          current.id += idText; // second half of a wrapped ID, e.g. "01"
        }
        if (current) {
          if (stepParts.length) current.steps.push(stepParts.join(' '));
          if (expParts.length) current.expected.push(expParts.join(' '));
        }
        continue;
      }

      if (inSmoke && line.h < 12.5 && text) {
        smokeCount++;
        const id = `SMOKE-${String(smokeCount).padStart(2, '0')}`;
        const item = makeScenario(id, 'Smoke checklist', text, 'Every part of the check holds, with no red Console errors.');
        item.title = text;
        scenarios.push(item);
      }
    }
  }
  flush();

  const seen = new Set<string>();
  for (const s of scenarios) {
    if (seen.has(s.id)) warnings.push(`Duplicate case ID ${s.id}.`);
    seen.add(s.id);
  }
  for (const s of scenarios) {
    if (!s.steps) warnings.push(`${s.id} has no steps text.`);
    if (!s.expected) warnings.push(`${s.id} has no expected-result text.`);
  }
  return { scenarios, warnings };
}
