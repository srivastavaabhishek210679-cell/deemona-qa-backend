import type { Db } from '../db/index.js';
import type { StoredScenario } from '../scenarios/store.js';
import { scan } from './validate.js';

/** What kind of problem a failed run message describes. Only some can be fixed by changing the test. */
export type FailureClass = 'locator' | 'assertion' | 'app_error' | 'other';

export function classifyFailure(message: string): FailureClass {
  const m = message.replace(/\u001b\[[0-9;]*m/g, '');
  // The steps worked but the app misbehaved: no change to the test can fix that.
  if (/server error\(s\)|Console showed \d+ error/i.test(m)) return 'app_error';
  // A check compared a real value with the expected one and they differ.
  if (/Expected( string| pattern| substring| value)?:/i.test(m) && /Received( string| value)?:/i.test(m)) return 'assertion';
  if (/not found|waiting for|strict mode violation|Timeout \d+ms exceeded|element\(s\) not found|toBeVisible|toHaveCount|toHaveURL/i.test(m)) return 'locator';
  return 'other';
}

/** Selectors that point at "the page" rather than at something particular. */
const GENERIC = /^(body|html|main|div|span|p|a|li|ul|table|tr|td|form|section|header|footer|nav|\*)$/i;

export const NOT_REPAIRABLE: Record<'app_error' | 'assertion', string> = {
  app_error: 'The steps worked but the app returned an error. That is a problem in the app, not in the test, so changing the test would only hide it. Fix the app and run again.',
  assertion: 'A check found a different value from the one the case expects. That is either a real bug or an intended change. I do not change what a test checks on my own. If the change is intended, edit the case text in the document, import it again and write the test again.',
};

const stripAnsi = (t: string) => t.replace(/\u001b\[[0-9;]*m/g, '');

export function repairRequest(r: { scenario: StoredScenario; code: string; failure: string; snapshot?: string; siteMap?: string; previous?: { code: string; problem: string } }): string {
  return [
    `Test case ${r.scenario.id}: ${r.scenario.title}`,
    `Steps: ${r.scenario.steps}`,
    `Expected: ${r.scenario.expected}`,
    '',
    'This test used to work and now fails, most likely because the application\'s pages changed (a renamed button, a moved field, a new page path, an extra step before the page you need).',
    '',
    'Current test code:',
    r.code,
    '',
    'How it fails now:',
    stripAnsi(r.failure).slice(0, 1500),
    r.snapshot ? `\nThe page at the point of failure, as an accessibility tree:\n${r.snapshot.slice(0, 6000)}` : '',
    r.siteMap ? `\nSite map of the app:\n${r.siteMap.slice(0, 4000)}` : '',
    r.previous ? `\nYour previous attempt:\n${r.previous.code}\nIt still failed: ${stripAnsi(r.previous.problem).slice(0, 1000)}` : '',
    '',
    'Change ONLY how the test finds elements or gets to the page, so it works with the page as it is now. The checks must keep proving exactly the same thing: do not remove, weaken or reword any expect(...), and do not change expected values.',
    'If the failure shows that the application itself is wrong (a server error, a wrong number), do not change the test. Reply with one line: APP_PROBLEM: <what is wrong>.',
    'Otherwise reply with the complete corrected test body only.',
  ].filter((l) => l !== '').join('\n');
}

/** The literal values that checks compare against, e.g. toHaveText('Paid') gives "Paid". */
export function checkedValues(code: string): string[] {
  const out: string[] = [];
  for (const stmt of code.match(/\bexpect\b[^;]*;?/g) ?? []) {
    for (const m of stmt.matchAll(/\.\s*to[A-Z]\w*\s*\(([^;]*)\)\s*;?\s*$/g)) {
      for (const s of scan(m[1]!).strings) if (s.trim().length > 1) out.push(s);
    }
  }
  return out;
}

/** Reasons a proposed fix weakens the test. Empty means it keeps every check. */
export function weakened(oldCode: string, newCode: string): string[] {
  const problems: string[] = [];
  const count = (c: string) => (scan(c).code.match(/\bexpect\s*\(/g) ?? []).length;
  if (count(newCode) < count(oldCode)) problems.push(`it has fewer checks (${count(newCode)}) than before (${count(oldCode)})`);
  // A check that looked for something specific must not be swapped for one that looks at nothing in particular.
  const specific = (c: string) => (c.match(/\bexpect\b[^;]*;?/g) ?? []).filter((stmt) => { const sc = scan(stmt); return sc.strings.some((x) => x.trim() && !GENERIC.test(x.trim())) || /\/r\//.test(sc.code); }).length;
  if (specific(newCode) < specific(oldCode)) problems.push('a check on specific text now checks nothing specific');
  const have = new Set(scan(newCode).strings);
  const lost = [...new Set(checkedValues(oldCode))].filter((v) => !have.has(v));
  if (lost.length) problems.push(`it no longer checks for ${lost.slice(0, 3).map((v) => `"${v}"`).join(', ')}`);
  return problems;
}

export interface RepairProposal {
  id: string;
  scenarioId: string;
  sourceHash: string;
  oldCode: string;
  newCode: string;
  failure: string;
  verified: boolean;
  model: string;
  attempts: number;
  note: string;
  status: 'pending' | 'applied' | 'dismissed';
  createdAt: string;
}

const fromRow = (r: any): RepairProposal => ({
  id: r.id, scenarioId: r.scenario_external_id, sourceHash: r.source_hash, oldCode: r.old_code, newCode: r.new_code,
  failure: r.failure, verified: r.verified, model: r.model, attempts: r.attempts, note: r.note, status: r.status,
  createdAt: new Date(r.created_at).toISOString(),
});

export class RepairStore {
  constructor(private readonly db: Db, private readonly tenantId: string) {}

  /** Saves a proposal and retires any older one still waiting for the same case. */
  async create(applicationId: string, p: { scenarioId: string; sourceHash: string; oldCode: string; newCode: string; failure: string; verified: boolean; model: string; attempts: number; note: string }): Promise<string> {
    await this.db.query(
      `UPDATE repair_proposals SET status = 'dismissed', decided_by = 'replaced', decided_at = now()
        WHERE tenant_id = $1 AND application_id = $2 AND scenario_external_id = $3 AND status = 'pending'`,
      [this.tenantId, applicationId, p.scenarioId],
    );
    const { rows } = await this.db.query(
      `INSERT INTO repair_proposals (tenant_id, application_id, scenario_external_id, source_hash, old_code, new_code, failure, verified, model, attempts, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [this.tenantId, applicationId, p.scenarioId, p.sourceHash, p.oldCode, p.newCode, p.failure.slice(0, 2000), p.verified, p.model, p.attempts, p.note.slice(0, 600)],
    );
    return rows[0]!.id as string;
  }

  async pendingFor(applicationId: string, scenarioId: string): Promise<RepairProposal | null> {
    const { rows } = await this.db.query(
      `SELECT * FROM repair_proposals WHERE tenant_id = $1 AND application_id = $2 AND scenario_external_id = $3 AND status = 'pending'
        ORDER BY created_at DESC LIMIT 1`,
      [this.tenantId, applicationId, scenarioId],
    );
    return rows[0] ? fromRow(rows[0]) : null;
  }

  async get(applicationId: string, id: string): Promise<RepairProposal | null> {
    const { rows } = await this.db.query(
      'SELECT * FROM repair_proposals WHERE tenant_id = $1 AND application_id = $2 AND id = $3',
      [this.tenantId, applicationId, id],
    );
    return rows[0] ? fromRow(rows[0]) : null;
  }

  /** Marks a pending proposal decided. False if it was already decided. */
  async decide(id: string, status: 'applied' | 'dismissed', by: string): Promise<boolean> {
    const { rows } = await this.db.query(
      `UPDATE repair_proposals SET status = $3, decided_by = $4, decided_at = now()
        WHERE tenant_id = $1 AND id = $2 AND status = 'pending' RETURNING id`,
      [this.tenantId, id, status, by],
    );
    return rows.length > 0;
  }
}
