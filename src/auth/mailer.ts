export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  /** Files sent with the message, e.g. a scheduled report. */
  attachments?: { filename: string; content: Buffer }[];
}

export interface Mailer {
  send(m: MailMessage): Promise<void>;
  /** For the start-up message: where mail really goes. */
  readonly kind: 'resend' | 'console' | 'memory';
}

/** Sends through Resend. The sender domain must be verified in Resend. */
export class ResendMailer implements Mailer {
  readonly kind = 'resend' as const;
  constructor(private readonly o: { apiKey: string; from: string; fetchImpl?: typeof fetch }) {}
  async send(m: MailMessage): Promise<void> {
    const res = await (this.o.fetchImpl ?? fetch)('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.o.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: this.o.from, to: [m.to], subject: m.subject, text: m.text, html: m.html,
        ...(m.attachments?.length ? { attachments: m.attachments.map((a) => ({ filename: a.filename, content: a.content.toString('base64') })) } : {}) }),
    });
    if (!res.ok) throw new Error(`Resend refused the email (HTTP ${res.status}). Check RESEND_API_KEY and that QA_MAIL_FROM uses a domain verified in Resend.`);
  }
}

/** For a computer where email is not set up: the message, with its link, is printed in the terminal. */
export class ConsoleMailer implements Mailer {
  readonly kind = 'console' as const;
  constructor(private readonly log: (line: string) => void = console.log) {}
  async send(m: MailMessage): Promise<void> {
    this.log(`\n--- Email (not sent: no mail service is set up) ---\nTo: ${m.to}\nSubject: ${m.subject}\n\n${m.text}${m.attachments?.length ? `\nAttached: ${m.attachments.map((a) => a.filename).join(', ')}` : ''}\n---------------------------------------------------\n`);
  }
}

/** For tests. */
export class MemoryMailer implements Mailer {
  readonly kind = 'memory' as const;
  sent: MailMessage[] = [];
  async send(m: MailMessage) {
    this.sent.push(m);
  }
  /** The first link in the most recent message to this address. */
  lastLink(to: string): string | undefined {
    const m = [...this.sent].reverse().find((x) => x.to === to);
    return m && /https?:\/\/[^\s<>"']+/.exec(m.text)?.[0];
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** A plain, accessible message with one button-like link. */
export function simpleMail(to: string, subject: string, intro: string, linkText: string, link: string, outro: string): MailMessage {
  return {
    to,
    subject,
    text: `${intro}\n\n${linkText}:\n${link}\n\n${outro}\n\nDeemona QA`,
    html: `<div style="font:15px/1.5 system-ui,Segoe UI,Arial,sans-serif;color:#1b2430;max-width:520px"><p>${esc(intro)}</p><p><a href="${esc(link)}" style="display:inline-block;background:#2457d6;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">${esc(linkText)}</a></p><p style="color:#6b7686;font-size:13px">If the button does not work, copy this address into your browser:<br>${esc(link)}</p><p style="color:#6b7686;font-size:13px">${esc(outro)}</p><p style="color:#6b7686;font-size:13px">Deemona QA</p></div>`,
  };
}
