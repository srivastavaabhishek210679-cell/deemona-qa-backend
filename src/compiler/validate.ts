/**
 * Static checks on AI-written test code before it is stored or run.
 *
 * This is a guard against mistakes and obvious misuse, NOT a security sandbox: code that passes is
 * still run with the full power of the QA server's Node process. A real sandbox (separate container
 * per tenant) is a stage 2 requirement before running tests written by anyone but you.
 */

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

export const CONTEXT_NAMES = [
  'page', 'context', 'request', 'baseUrl', 'logins', 'login', 'apiLogin', 'visual', 'inbox', 'expect', 'needsReview', 'vars', 'signal', 'step',
] as const;

const FORBIDDEN = [
  'import', 'require', 'process', 'child_process', 'fs', 'os', 'net', 'http', 'https', 'eval', 'Function',
  'AsyncFunction', 'globalThis', 'global', 'constructor', '__proto__', 'prototype', 'module', 'exports',
  '__dirname', '__filename', 'Buffer', 'fetch', 'XMLHttpRequest', 'WebSocket', 'Deno', 'Bun', 'worker_threads',
  'vm', 'Reflect', 'Proxy', 'WebAssembly', 'setInterval',
];
const FORBIDDEN_SET = new Set(FORBIDDEN);

/** Strips Markdown code fences the model sometimes adds. */
export function extractCode(raw: string): string {
  const fenced = /```(?:[a-zA-Z]*)\n([\s\S]*?)```/.exec(raw);
  return (fenced ? fenced[1]! : raw).trim();
}

interface Scan {
  code: string; // the source with string/comment contents blanked
  strings: string[]; // the contents of each string literal
}

const REGEX_PREV = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);

/** Splits source into code (strings and comments blanked) and the list of string contents. */
export function scan(src: string): Scan {
  let out = '';
  const strings: string[] = [];
  const templateStack: number[] = []; // brace depth at which each template expression opened
  let depth = 0;
  let i = 0;
  let lastSig = ''; // last significant (non-space) char, to tell regex from division

  const readString = (quote: string) => {
    let s = '';
    i++;
    while (i < src.length && src[i] !== quote) {
      if (src[i] === '\\') {
        s += src[i + 1] ?? '';
        i += 2;
      } else {
        s += src[i++];
      }
    }
    i++;
    strings.push(s);
    out += `${quote}${quote}`;
    lastSig = quote;
  };

  const readTemplate = () => {
    // Called with src[i] just after the opening backtick or just after a closing "}" of an expression.
    let s = '';
    while (i < src.length) {
      const c = src[i]!;
      if (c === '\\') {
        s += src[i + 1] ?? '';
        i += 2;
      } else if (c === '`') {
        i++;
        strings.push(s);
        out += '``';
        lastSig = '`';
        return;
      } else if (c === '$' && src[i + 1] === '{') {
        strings.push(s);
        s = '';
        i += 2;
        templateStack.push(depth);
        out += '${';
        depth++;
        lastSig = '{';
        return; // go back to normal scanning; the matching "}" resumes the template
      } else {
        s += c;
        i++;
      }
    }
  };

  while (i < src.length) {
    const c = src[i]!;
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === '/' && n === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 2;
    } else if (c === '"' || c === "'") {
      readString(c);
    } else if (c === '`') {
      i++;
      readTemplate();
    } else if (c === '/' && (lastSig === '' || REGEX_PREV.has(lastSig) || /\b(return|typeof)$/.test(out.trimEnd()))) {
      // regular-expression literal
      let j = i + 1;
      let inClass = false;
      while (j < src.length) {
        const d = src[j]!;
        if (d === '\\') j += 2;
        else if (d === '[') (inClass = true, j++);
        else if (d === ']') (inClass = false, j++);
        else if (d === '/' && !inClass) break;
        else if (d === '\n') break;
        else j++;
      }
      i = j + 1;
      while (i < src.length && /[a-z]/.test(src[i]!)) i++;
      out += '/r/';
      lastSig = '/';
    } else {
      if (c === '{') depth++;
      if (c === '}') {
        depth--;
        if (templateStack.length && templateStack[templateStack.length - 1] === depth) {
          templateStack.pop();
          out += '}';
          i++;
          readTemplate();
          continue;
        }
      }
      out += c;
      if (!/\s/.test(c)) lastSig = c;
      i++;
    }
  }
  return { code: out, strings };
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
}

const REAL_MATCHERS = new Set([
  // Playwright
  'toBeAttached','toBeChecked','toBeDisabled','toBeEditable','toBeEmpty','toBeEnabled','toBeFocused','toBeHidden',
  'toBeInViewport','toBeVisible','toContainText','toHaveAccessibleDescription','toHaveAccessibleName','toHaveAttribute',
  'toHaveClass','toHaveCount','toHaveCSS','toHaveId','toHaveJSProperty','toHaveText','toHaveValue','toHaveValues',
  'toHaveTitle','toHaveURL','toBeOK','toMatchAriaSnapshot','toPass',
  // generic
  'toBe','toEqual','toStrictEqual','toContain','toContainEqual','toHaveLength','toHaveProperty','toMatch','toMatchObject',
  'toBeGreaterThan','toBeGreaterThanOrEqual','toBeLessThan','toBeLessThanOrEqual','toBeCloseTo','toBeNull','toBeUndefined',
  'toBeNaN','toBeFalsy','toThrow','toBeInstanceOf','toBeTruthy','toBeDefined',
]);

/** Cases that are about pages seen before signing in. Every other test must start by signing in. */
export function isPublicCase(text: string): boolean {
  return /sign.?in|log.?in|sign.?up|register|forgot|reset password|health|https|public|landing|before (signing|logging)/i.test(text);
}

export function needsSecondCompany(text: string): boolean {
  return /company b|other company|another company|second company|tenant/i.test(text);
}

export interface ValidateOptions {
  /** What the test is: browser steps (default), direct API calls, or a screenshot comparison. */
  kind?: 'browser' | 'api' | 'visual';
  /** The test must call login(...). Set for cases that are not about the sign-in or public pages. */
  requireLogin?: boolean;
  /** The case is about a second company, so a B account must be signed in (login('B-...')). */
  requireSecondCompany?: boolean;
  /** needsReview() is for "as designed" cases and things a machine cannot judge. Otherwise a failure must fail. */
  allowNeedsReview?: boolean;
}

/** Cases whose wording says a person must judge the outcome. */
export function wantsHumanJudgement(text: string): boolean {
  return /as designed|blocked or warned|warned|by design|spam|inbox placement|phone|handset|on a real device|looks right|visual|e-?mail|mailbox|inbox/i.test(text);
}

export function validateTestCode(raw: string, opts: ValidateOptions = {}): ValidationResult {
  const code = extractCode(raw);
  const errors: string[] = [];
  if (!code) return { ok: false, errors: ['The code is empty.'] };

  const { code: bare, strings } = scan(code);

  const words = new Set(bare.match(/[A-Za-z_$][\w$]*/g) ?? []);
  for (const f of FORBIDDEN) {
    if (words.has(f)) errors.push(`"${f}" is not allowed in a test. Use only the provided helpers.`);
  }
  for (const s of strings) {
    if (FORBIDDEN_SET.has(s.trim())) errors.push(`The string "${s}" is not allowed (it could be used to reach restricted features).`);
  }
  // Only a bare test(...) / describe(...) wrapper counts; regex.test(x) and similar method calls are fine.
  if (/(?<![.\w$])(test|describe|it)\s*(\(|\.(describe|step|only|skip|use|fixme|slow)\b)/.test(bare)) {
    errors.push('Do not wrap the code in test(...) or describe(...). Write the steps directly; they run as the body of the test.');
  }
  if (!/\bexpect\s*\(/.test(bare) && !/\bneedsReview\s*\(/.test(bare)) {
    errors.push('The test checks nothing. Add at least one expect(...) for the Expected result, or needsReview(...) for an "as designed" case.');
  }
  if (/\b(page|context)\s*\.\s*(on|once|addListener)\s*\(/.test(bare)) {
    errors.push('Do not add page.on(...) listeners. The runner already records console errors and server errors and fails the case by itself.');
  }
  if (/\.\s*catch\s*\(/.test(bare)) {
    errors.push('Do not use .catch(...). Swallowing an error makes a failing test pass. Let the error fail the test.');
  }
  if (/\.\s*(toBeTruthy|toBeDefined)\s*\(/.test(bare)) {
    errors.push('toBeTruthy()/toBeDefined() prove nothing. Check a real value: toBeVisible(), toHaveText(...), toHaveURL(...), toBe(<expected value>).');
  }
  if (/\bif\s*\(.*\b(isVisible|isHidden|isEnabled|isChecked)\s*\(/.test(bare)) {
    errors.push('Do not skip steps with if (await x.isVisible()). Every step must run: use await expect(x).toBeVisible() and then act on it.');
  }
  if (!opts.allowNeedsReview && /\bneedsReview\s*\(/.test(bare)) {
    errors.push('needsReview(...) is only for cases the guide marks "as designed" or that a machine cannot judge. For this case, report a wrong outcome as a failure with expect(...).');
  }
  for (const m of bare.matchAll(/\.\s*(to[A-Z]\w*)\s*\(/g)) {
    if (!REAL_MATCHERS.has(m[1]!)) errors.push(`.${m[1]}(...) is not a real check and would crash. Use a real one such as toBeVisible, toHaveText, toHaveURL, toBe, toEqual, toBeOK, toContainText.`);
  }
  if (/\.\s*toContain\s*\(\s*\/r\//.test(bare)) {
    errors.push('toContain(/regex/) is invalid for a string. Use toMatch(/regex/).');
  }
  if (/\bwaitForNavigation\s*\(/.test(bare)) {
    errors.push('waitForNavigation() hangs in single-page apps. Wait for a visible element or use expect(page).toHaveURL(...).');
  }
  if (/\bif\s*\(.*\bawait\b/.test(bare) || /\bif\s*\(.*\.count\s*\(/.test(bare) || /\bawait\b[^;\n]*\.count\s*\([^)]*\)\s*(<|<=|===?)\s*\d/.test(bare) || /\bif\s*\(\s*\w+\s*(<|<=|===?|>|>=)\s*\d+\s*\)/.test(bare)) {
    errors.push('Do not branch on what the page shows (if (await ...), if (rowCount <= 1)). Every run must do the same steps; create the data you need first.');
  }
  // A value that is read from the page and then never used cannot be part of a check.
  for (const m of bare.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=/g)) {
    const name = m[1]!;
    const uses = bare.match(new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}(?![\\w$])`, 'g'))?.length ?? 0;
    if (uses <= 1) errors.push(`The variable "${name}" is read but never used. If it was meant for a comparison, assert it with expect(...).`);
  }
  // An address made with inbox.address() only helps if it is given to the app.
  for (const m of bare.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*inbox\s*\.\s*address\s*\(/g)) {
    const v = m[1]!;
    if (!new RegExp(`\\.\\s*(fill|type|pressSequentially)\\s*\\([^;]*\\b${v}\\b`).test(bare)) {
      errors.push(`The test address "${v}" is never typed into the app, so the app can never send mail to it. Fill it into the form (sign-up, invite or recipient field) before triggering the send.`);
    }
  }
  if (opts.requireSecondCompany) {
    if (!/\b(?:api)?[lL]ogin\s*\(\s*['"`]A-/.test(code) || !/\b(?:api)?[lL]ogin\s*\(\s*['"`]B-/.test(code)) {
      errors.push("This case is about a second company. First sign in as Company A (login('A-owner')) and create something with a unique name, then sign in as Company B (login('B-owner')). If no B account is stored yet, add it with: qa cred set <app> B-owner.");
    } else if (!/toHaveCount\(\s*0\s*\)|\.not\.(toBeVisible|toContainText|toHaveText|toContain|toEqual|toContainEqual)\(|toHaveLength\(\s*0\s*\)/.test(bare) && !(opts.kind === 'api' && /toBe\(\s*(403|404)\s*\)/.test(bare))) {
      errors.push("A second-company case must prove the other company's data is hidden: after signing in as B, assert that the unique name created as A is absent (for example expect(page.getByText(name)).toHaveCount(0)).");
    }
  }

  if (opts.requireLogin && opts.kind === 'api' && !/\bapiLogin\s*\(/.test(bare)) {
    errors.push("The test must start with const api = await apiLogin('<label>') so its requests are signed in. Use request only for public endpoints.");
  } else if (opts.requireLogin && opts.kind !== 'api' && !/\blogin\s*\(/.test(bare)) {
    errors.push("The test must start with await login('<label>') before opening pages that need an account.");
  }
  if (opts.kind === 'api') {
    if (/\bpage\s*\./.test(bare)) errors.push('An API test must not use the browser page. Call the endpoints with the api object from apiLogin(...) (api.get, api.post...).');
    if (!/\.\s*status\s*\(\s*\)|\.\s*ok\s*\(\s*\)|toBeOK\s*\(/.test(bare)) errors.push('Check the response status, for example expect(res.status()).toBe(200).');
    if (!/\.\s*(json|text)\s*\(\s*\)/.test(bare)) errors.push('Check what the response contains, not just its status: const body = await res.json(); then expect(body.<field>).toBe(<value>).');
  }
  if (opts.kind === 'visual' && !/\bvisual\s*\(/.test(bare)) {
    errors.push("A visual test must call await visual('<short-name>') once the page is ready, to compare it with the approved screenshot.");
  }
  if (/\bwaitForTimeout\s*\(\s*(\d{5,}|[6-9]\d{3})/.test(bare)) {
    errors.push('Avoid long fixed waits. Wait for an element or text instead.');
  }

  if (!errors.length) {
    try {
      new AsyncFunction(...CONTEXT_NAMES, code);
    } catch (e) {
      errors.push(`Syntax error: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/** Turns stored code into a callable test. Call only for code that passed validateTestCode. */
export function buildTestFunction(raw: string): (ctx: Record<string, unknown>) => Promise<void> {
  const code = extractCode(raw);
  const fn = new AsyncFunction(...CONTEXT_NAMES, code);
  return async (ctx) => {
    await fn(...CONTEXT_NAMES.map((n) => ctx[n]));
  };
}
