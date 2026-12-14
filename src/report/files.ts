import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from '../db/index.js';
import { loadReport, renderHtml, renderMarkdown } from './report.js';

/** Writes the HTML and Markdown report for one run into a folder and returns where they went. */
export async function writeReports(db: Db, tenant: string, runId: string, dir: string, appName: string) {
  const report = await loadReport(db, tenant, runId);
  await mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const base = path.join(dir, `${appName.replace(/[^A-Za-z0-9._-]+/g, '_')}-${stamp}`);
  await writeFile(`${base}.html`, await renderHtml(report));
  await writeFile(`${base}.md`, renderMarkdown(report));
  return { html: path.resolve(`${base}.html`), md: path.resolve(`${base}.md`), report };
}
