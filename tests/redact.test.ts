import { describe, expect, it } from 'vitest';
import { redact, redactUrl } from '../src/runner/redact.js';

describe('redact', () => {
  it('hides passwords and tokens in key=value and JSON forms', () => {
    expect(redact('login failed password=Hunter2&user=bob')).not.toContain('Hunter2');
    expect(redact('{"password":"Hunter2","email":"a@b.c"}')).not.toContain('Hunter2');
    expect(redact('token: abc123xyz')).not.toContain('abc123xyz');
  });
  it('hides bearer tokens and key-shaped strings', () => {
    expect(redact('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig')).not.toContain('eyJhbGci');
    expect(redact('using sk_live_abcdefghijklmnop1234')).not.toContain('abcdefghijklmnop1234');
    expect(redact('key re_abcdefghijklmnop1234')).not.toContain('abcdefghijklmnop1234');
  });
  it('leaves ordinary text alone and truncates long text', () => {
    expect(redact('Total GST payable is Rs 2.50 L')).toBe('Total GST payable is Rs 2.50 L');
    expect(redact('x'.repeat(1000), 50).length).toBeLessThanOrEqual(51);
  });
  it('blanks sensitive query parameters but keeps the rest of the URL', () => {
    const out = redactUrl('https://app.example.com/reset?token=abc123&lang=en');
    expect(out).not.toContain('abc123');
    expect(out).toContain('lang=en');
    expect(out).toContain('/reset');
  });
});
