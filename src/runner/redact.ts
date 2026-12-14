const SENSITIVE_KEYS = 'password|passwd|pwd|token|secret|authorization|api[_-]?key|apikey|session|otp|code';

/** Removes secrets from text that will be stored as evidence (console lines, URLs, messages). */
export function redact(input: string, maxLength = 600): string {
  let s = input;
  // Bearer tokens first, so the generic rule below cannot mask only the word "Bearer".
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');
  // Long opaque strings that look like API keys.
  s = s.replace(/\b(sk|rk|re|qa)_[A-Za-z0-9_-]{16,}\b/g, '$1_[REDACTED]');
  // key=value, key: value, "key":"value"
  s = s.replace(
    new RegExp(`(["']?(?:${SENSITIVE_KEYS})["']?\\s*[:=]\\s*)(["']?)(?!Bearer \\[REDACTED\\])[^\\s"',&}]+`, 'gi'),
    '$1$2[REDACTED]',
  );
  return s.length > maxLength ? `${s.slice(0, maxLength)}…` : s;
}

/** Keeps the address but blanks the value of sensitive query parameters. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    for (const key of [...u.searchParams.keys()]) {
      if (new RegExp(`^(${SENSITIVE_KEYS})$`, 'i').test(key)) u.searchParams.set(key, '[REDACTED]');
    }
    return u.toString();
  } catch {
    return redact(url);
  }
}
