import { randomBytes } from 'node:crypto';

export interface ReceivedEmail {
  id: string;
  subject: string;
  from: string;
  to: string[];
  text: string;
  html: string;
  /** Every http(s) link in the message, in order, without duplicates. */
  links: string[];
  /** A one-time code (4 to 8 digits) if the message looks like it carries one. */
  code?: string;
  receivedAt: string;
  /** Sender checks the receiving side recorded, when Resend provides them. */
  authentication?: { spf?: string; dkim?: string; dmarc?: string };
}

export interface WaitOptions {
  /** The address the app was asked to write to. Required, so a test only ever sees its own mail. */
  to: string;
  subject?: RegExp | string;
  timeoutMs?: number;
  /** Only mail received at or after this time counts. Defaults to when this inbox object was created. */
  since?: Date;
}

/** What compiled tests are given as `inbox`. */
export interface Inbox {
  address(tag?: string): string;
  /** True if mail sent to this address would land in the test inbox (it is on the receiving domain). */
  canRead(address: string): boolean;
  waitForEmail(opts: WaitOptions): Promise<ReceivedEmail>;
}

export interface ResendInboxOptions {
  apiKey: string;
  /** Receiving domain, e.g. "qa.example.com" or "abc123.resend.app". */
  domain: string;
  baseUrl?: string;
  pollIntervalMs?: number;
  defaultTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function extractLinks(html: string, text: string): string[] {
  const found: string[] = [];
  const add = (u: string) => {
    const clean = u.replace(/&amp;/g, '&').replace(/[)>.,;:!?'"\]]+$/, '');
    if (/^https?:\/\//i.test(clean) && !found.includes(clean)) found.push(clean);
  };
  for (const m of html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)) add(m[1]!);
  for (const m of text.matchAll(/https?:\/\/[^\s<>"']+/gi)) add(m[0]);
  return found;
}

export function extractCode(text: string): string | undefined {
  const body = text.replace(/\s+/g, ' ');
  const near = /(?:code|otp|passcode|pin|verification)[^0-9]{0,40}\b(\d{4,8})\b/i.exec(body);
  if (near) return near[1];
  const lone = /\b(\d{6})\b/.exec(body);
  return lone?.[1];
}

const stripTags = (html: string) =>
  html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

export class ResendInbox implements Inbox {
  private readonly baseUrl: string;
  private readonly started = new Date(Date.now() - 2000);
  private readonly doFetch: typeof fetch;

  constructor(private readonly o: ResendInboxOptions) {
    this.baseUrl = (o.baseUrl ?? 'https://api.resend.com').replace(/\/$/, '');
    this.doFetch = o.fetchImpl ?? fetch;
  }

  /** A fresh address nobody else is using, e.g. qa-signup-3f9a1c@qa.example.com. */
  address(tag = 'qa'): string {
    const safe = tag.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'qa';
    return `${safe}-${randomBytes(4).toString('hex')}@${this.o.domain}`;
  }

  private async get<T>(path: string): Promise<T> {
    const res = await this.doFetch(`${this.baseUrl}${path}`, {
      headers: { Authorization: `Bearer ${this.o.apiKey}`, Accept: 'application/json' },
    });
    if (res.status === 429) {
      throw Object.assign(new Error('Resend rate limit reached'), { retryable: true });
    }
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).slice(0, 200);
      const hint = res.status === 401 || res.status === 403 ? ' Check RESEND_API_KEY (it needs access to receiving).' : '';
      throw new Error(`Resend returned ${res.status} for ${path.split('?')[0]}: ${body}${hint}`);
    }
    return (await res.json()) as T;
  }

  canRead(address: string): boolean {
    return address.trim().toLowerCase().endsWith(`@${this.o.domain.toLowerCase()}`);
  }

  async waitForEmail(opts: WaitOptions): Promise<ReceivedEmail> {
    if (!opts.to) throw new Error('waitForEmail needs the address to wait for: waitForEmail({ to: inbox.address() }).');
    const target = opts.to.trim().toLowerCase();
    const since = (opts.since ?? this.started).getTime();
    const deadline = Date.now() + (opts.timeoutMs ?? this.o.defaultTimeoutMs ?? 60_000);
    const interval = this.o.pollIntervalMs ?? 2000;
    const subjectOk = (s: string) =>
      !opts.subject ? true : typeof opts.subject === 'string' ? s.toLowerCase().includes(opts.subject.toLowerCase()) : opts.subject.test(s);
    const seen = new Set<string>();
    let lastError = '';

    for (;;) {
      try {
        const list = await this.get<{ data: any[] }>('/emails/receiving?limit=100');
        const matches = (list.data ?? [])
          .filter((e) => !seen.has(e.id))
          .filter((e) => (e.to ?? []).some((t: string) => addressOf(t) === target))
          .filter((e) => new Date(e.created_at).getTime() >= since)
          .filter((e) => subjectOk(e.subject ?? ''))
          .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
        for (const ref of matches) {
          seen.add(ref.id);
          const full = await this.get<any>(`/emails/receiving/${encodeURIComponent(ref.id)}`);
          const html: string = full.html ?? '';
          const text: string = full.text ?? stripTags(html);
          return {
            id: full.id,
            subject: full.subject ?? '',
            from: full.from ?? '',
            to: full.to ?? [],
            text,
            html,
            links: extractLinks(html, text),
            code: extractCode(text),
            receivedAt: full.created_at,
            authentication: full.authentication,
          };
        }
        lastError = '';
      } catch (e) {
        // A rate limit or a network blip should not fail the test; a bad key should.
        if (!(e as any)?.retryable && !/fetch failed|ECONN|ETIMEDOUT/i.test(String((e as Error).message))) throw e;
        lastError = (e as Error).message;
      }
      if (Date.now() + interval > deadline) {
        const what = opts.subject ? ` with subject matching ${String(opts.subject)}` : '';
        throw new Error(
          `No email${what} arrived for ${opts.to} within the time limit.${lastError ? ` Last problem: ${lastError}.` : ''}`,
        );
      }
      await new Promise((r) => setTimeout(r, interval));
    }
  }
}

/** "Name <a@b.c>" -> "a@b.c", lower-cased. */
function addressOf(s: string): string {
  const m = /<([^>]+)>/.exec(s);
  return (m ? m[1]! : s).trim().toLowerCase();
}

/** Used when no Resend key is configured: any test that touches email stops with a clear message. */
export class MissingInbox implements Inbox {
  canRead(): boolean {
    return false;
  }
  address(): string {
    throw new Error('Email testing is not set up. Add RESEND_API_KEY and QA_INBOX_DOMAIN to .env.');
  }
  async waitForEmail(): Promise<ReceivedEmail> {
    return this.address() as never;
  }
}
