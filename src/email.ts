// Provider-agnostic transactional email: Resend when RESEND_API_KEY is set, otherwise a dry-run logger.

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  readonly name: string;
  send(msg: EmailMessage): Promise<{ id: string | null }>;
}

export class ResendMailer implements Mailer {
  readonly name = 'resend';
  private readonly apiKey: string;
  private readonly from: string;
  private readonly replyTo: string;

  constructor(opts: { apiKey: string; from: string; replyTo: string }) {
    this.apiKey = opts.apiKey;
    this.from = opts.from;
    this.replyTo = opts.replyTo;
  }

  async send(msg: EmailMessage): Promise<{ id: string | null }> {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: this.from, to: [msg.to], reply_to: this.replyTo, subject: msg.subject, text: msg.text, html: msg.html }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
    if (!res.ok) throw new Error(`Resend HTTP ${res.status}: ${body.message ?? 'send failed'}`);
    return { id: body.id ?? null };
  }
}

export class LogMailer implements Mailer {
  readonly name = 'log';
  readonly sent: EmailMessage[] = [];

  async send(msg: EmailMessage): Promise<{ id: string | null }> {
    this.sent.push(msg);
    console.log(`[email:dry-run] to=${msg.to} subject=${JSON.stringify(msg.subject)}\n${msg.text}\n`);
    return { id: null };
  }
}

// ---- templates -------------------------------------------------------------------
// Plain and warm; no medical claims. Only the first name and order number are personalised.

const SUPPORT = 'hello@unearthed-wellness.com';

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

function render(paragraphs: string[]): { text: string; html: string } {
  return {
    text: paragraphs.join('\n\n'),
    html: `<div style="font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#2b2b28;max-width:560px">${paragraphs
      .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>').replace(SUPPORT, `<a href="mailto:${SUPPORT}">${SUPPORT}</a>`)}</p>`)
      .join('')}</div>`,
  };
}

export function approvalEmail(to: string, firstName: string | null, orderName: string): EmailMessage {
  return {
    to,
    subject: `Your Unearthed Wellness order ${orderName} is approved`,
    ...render([
      `Hi ${firstName || 'there'},`,
      `Good news: a licensed provider has reviewed your health questionnaire for order ${orderName}, and your order has been approved.`,
      `It is now being prepared by our partner pharmacy. We'll email you a tracking number as soon as it ships.`,
      `If you have any questions in the meantime, just reply to this email or write to us at ${SUPPORT}.`,
      `Warmly,\nThe Unearthed Wellness team`,
    ]),
  };
}

export function denialEmail(to: string, firstName: string | null, orderName: string): EmailMessage {
  return {
    to,
    subject: `An update on your Unearthed Wellness order ${orderName}`,
    ...render([
      `Hi ${firstName || 'there'},`,
      `Thank you for completing your health questionnaire. A licensed provider has carefully reviewed your answers for order ${orderName}, and has decided this treatment isn't appropriate for you right now.`,
      `We have cancelled your order and issued a full refund to your original payment method. Depending on your bank, it may take 5 to 10 business days to appear.`,
      `We know this may be disappointing. If you have questions, or your health situation changes, please contact us at ${SUPPORT}. We're glad to help.`,
      `Warmly,\nThe Unearthed Wellness team`,
    ]),
  };
}
