/**
 * Decides which cases are safe to run next to other cases.
 *
 * Several browsers share one test account and one company's data. A case that only looks at pages can run
 * beside others. A case that creates, edits or deletes records could collide with another case doing the same
 * (two cases saving the same customer name, one deleting what another is reading), so those run alone.
 *
 * This is a reading of the case wording and the test code, not a proof. It errs toward "runs alone": a wrong
 * guess costs speed, never a collision.
 */

/** Words in the steps that mean the case changes data. */
const CHANGING_WORDS =
  /\b(create[sd]?|creating|add(s|ed|ing)?|edit(s|ed|ing)?|updat(e|es|ed|ing)|delet(e|es|ed|ing)|remov(e|es|ed|ing)|submit(s|ted|ting)?|sav(e|es|ed|ing)|approv(e|es|ed|ing)|reject(s|ed|ing)?|import(s|ed|ing)?|upload(s|ed|ing)?|invit(e|es|ed|ing)|pay(s|ment|ments)?|refund(s|ed)?|post(s|ed|ing)?|send(s|ing)?|generat(e|es|ed|ing)|record(s|ed|ing)?|transfer(s|red)?|revers(e|es|ed|al)|void(s|ed)?|cancel(s|led|ling)?|reconcil(e|es|ed|ing))\b/i;

/** Verbs that, on a button or link the test clicks, mean the click changes data. */
const CHANGING_CONTROL =
  /create|add|save|delete|remove|submit|approve|reject|import|upload|invite|pay|refund|post|send|generate|record|transfer|reverse|void|cancel|reconcile|confirm|apply|issue/i;

export function isExclusiveCase(steps: string, expected: string, code: string): boolean {
  // Text that only describes a read can still mention "create" (e.g. "the Create button is visible"), so the
  // wording alone is used only when the code is missing. With code, the code decides.
  if (!code) return CHANGING_WORDS.test(`${steps} ${expected}`);

  // A request that is not a read changes data on the server.
  if (/\brequest\s*\.\s*(post|put|patch|delete)\s*\(/.test(code)) return true;
  if (/\.\s*fetch\s*\([^)]*method\s*:\s*['"`](POST|PUT|PATCH|DELETE)/i.test(code)) return true;
  if (/\bsetInputFiles\s*\(/.test(code)) return true;

  // A click on a control whose name says it changes data: getByRole('button', { name: /save/i }).click()
  const clicks = code.match(/(getBy\w+|locator)\s*\([^;]*?\)\s*(\.\s*\w+\([^;]*?\)\s*)*\.\s*click\s*\(/g) ?? [];
  for (const c of clicks) {
    const target = c.replace(/\.\s*click\s*\($/, '');
    if (CHANGING_CONTROL.test(target)) return true;
  }
  return false;
}
