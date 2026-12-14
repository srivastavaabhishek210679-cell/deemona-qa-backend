import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { extractCode, extractLinks, MissingInbox, ResendInbox } from '../src/inbox/resendInbox.js';

let server: http.Server;
let baseUrl: string;
let emails: any[] = [];
let listCalls = 0;
let status = 200;
const seenAuth: string[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    seenAuth.push(String(req.headers.authorization));
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (status !== 200) return send(status, { message: 'nope' });
    const url = new URL(req.url!, 'http://x');
    if (url.pathname === '/emails/receiving') {
      listCalls++;
      return send(200, { object: 'list', has_more: false, data: emails.map(({ html, text, ...ref }) => ref) });
    }
    const m = /^\/emails\/receiving\/(.+)$/.exec(url.pathname);
    const found = m && emails.find((e) => e.id === decodeURIComponent(m[1]!));
    return found ? send(200, { object: 'email', ...found }) : send(404, { message: 'not found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((r) => server.close(r)));
beforeEach(() => {
  emails = [];
  listCalls = 0;
  status = 200;
  seenAuth.length = 0;
});

const inbox = (extra = {}) =>
  new ResendInbox({ apiKey: 're_test', domain: 'qa.example.com', baseUrl, pollIntervalMs: 20, defaultTimeoutMs: 400, ...extra });

const mail = (over: any) => ({
  id: 'e1', to: ['x@qa.example.com'], from: 'Deemona <no-reply@deemona.com>', subject: 'Verify your email',
  created_at: new Date().toISOString(), html: '', text: '', ...over,
});

describe('ResendInbox', () => {
  it('makes unique addresses on the receiving domain', () => {
    const i = inbox();
    const a = i.address('Sign Up!');
    expect(a).toMatch(/^sign-up-[0-9a-f]{8}@qa\.example\.com$/);
    expect(i.address('Sign Up!')).not.toBe(a);
  });

  it('finds the email for the address, with links and a code, and sends the API key', async () => {
    const i = inbox();
    const to = i.address('verify');
    emails = [mail({ to: [`Test User <${to}>`], html: '<a href="https://app.test/verify?token=abc&amp;x=1">Verify</a>', text: 'Your verification code is 482913.' })];
    const got = await i.waitForEmail({ to, subject: /verify/i });
    expect(got.links).toEqual(['https://app.test/verify?token=abc&x=1']);
    expect(got.code).toBe('482913');
    expect(got.from).toContain('deemona.com');
    expect(seenAuth.every((h) => h === 'Bearer re_test')).toBe(true);
  });

  it('waits until the email arrives', async () => {
    const i = inbox({ defaultTimeoutMs: 2000 });
    const to = i.address();
    setTimeout(() => (emails = [mail({ id: 'late', to: [to], text: 'hello' })]), 150);
    const got = await i.waitForEmail({ to });
    expect(got.id).toBe('late');
    expect(listCalls).toBeGreaterThan(1);
  });

  it('ignores mail for other addresses, other subjects and older mail', async () => {
    const i = inbox();
    const to = i.address();
    emails = [
      mail({ id: 'other', to: ['someone-else@qa.example.com'] }),
      mail({ id: 'wrong-subject', to: [to], subject: 'Newsletter' }),
      mail({ id: 'old', to: [to], created_at: new Date(Date.now() - 3_600_000).toISOString() }),
    ];
    await expect(i.waitForEmail({ to, subject: 'verify' })).rejects.toThrow(/No email .* arrived for/);
  });

  it('returns the newest matching email', async () => {
    const i = inbox();
    const to = i.address();
    emails = [
      mail({ id: 'older', to: [to], created_at: new Date(Date.now() - 1000).toISOString(), text: 'code 111111' }),
      mail({ id: 'newer', to: [to], created_at: new Date().toISOString(), text: 'code 222222' }),
    ];
    expect((await i.waitForEmail({ to })).code).toBe('222222');
  });

  it('fails clearly on a bad key instead of waiting out the timeout', async () => {
    status = 401;
    const t0 = Date.now();
    await expect(inbox({ defaultTimeoutMs: 5000 }).waitForEmail({ to: 'a@qa.example.com' })).rejects.toThrow(/401.*RESEND_API_KEY/);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('requires an address', async () => {
    await expect(inbox().waitForEmail({ to: '' } as any)).rejects.toThrow(/needs the address/);
  });
});

describe('extraction helpers', () => {
  it('collects links from html and text without duplicates or trailing punctuation', () => {
    expect(extractLinks('<a href="https://a.test/x">x</a>', 'See https://a.test/x. Also https://b.test/y)')).toEqual([
      'https://a.test/x', 'https://b.test/y',
    ]);
  });
  it('finds codes near keywords, else a lone 6-digit number', () => {
    expect(extractCode('Your OTP: 4821 expires in 10 minutes')).toBe('4821');
    expect(extractCode('Use 654321 to continue')).toBe('654321');
    expect(extractCode('Invoice 12 for 4500 rupees')).toBeUndefined();
  });
  it('MissingInbox explains what to configure', async () => {
    expect(() => new MissingInbox().address()).toThrow(/RESEND_API_KEY/);
  });
});
