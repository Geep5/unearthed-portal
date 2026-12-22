// Provider-agnostic transactional email: Resend when RESEND_API_KEY is set, otherwise a dry-run logger.
import { BUSINESS_TZ } from './clock.ts';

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
  private readonly from: string;

  constructor(opts: { from: string }) {
    this.from = opts.from;
  }

  async send(msg: EmailMessage): Promise<{ id: string | null }> {
    this.sent.push(msg);
    console.log(`[email:dry-run] from=${JSON.stringify(this.from)} to=${msg.to} subject=${JSON.stringify(msg.subject)}\n${msg.text}\n`);
    return { id: null };
  }
}

// ---- formatting ------------------------------------------------------------------

export function formatMoney(m: { amount: string; currencyCode: string }): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: m.currencyCode }).format(Number(m.amount));
}

/** "Saturday, December 27" in the business's time zone (customer-facing deadlines). */
export const formatDay = (iso: string) =>
  new Date(iso).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: BUSINESS_TZ });

// ---- customer templates ----------------------------------------------------------
// Plain and warm; no medical claims. Only the first name and order number are personalised.

const SUPPORT = 'hello@unearthed-wellness.com';
const SIGN_OFF = `Warmly,\nThe Unearthed Wellness team`;

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

function render(paragraphs: string[]): { text: string; html: string } {
  return {
    text: paragraphs.join('\n\n'),
    html: `<div style="font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#2b2b28;max-width:560px">${paragraphs
      .map(
        (p) =>
          `<p>${escapeHtml(p)
            .replace(/\n/g, '<br>')
            .replace(/https?:\/\/[^\s<]+/g, (url) => `<a href="${url}">${url}</a>`)
            .replace(SUPPORT, `<a href="mailto:${SUPPORT}">${SUPPORT}</a>`)}</p>`,
      )
      .join('')}</div>`,
  };
}

const hi = (firstName: string | null) => `Hi ${firstName || 'there'},`;

export interface ZelleDetails {
  recipient: string;
  displayName: string;
  /** Formatted amount due, e.g. "$149.00". */
  amount: string;
  /** ISO time the payment window closes. */
  dueAt: string;
  windowDays: number;
}

function zelleBlock(orderName: string, z: ZelleDetails): string {
  return `Amount: ${z.amount}\nSend by Zelle to: ${z.recipient} (${z.displayName})\nMemo: ${orderName}`;
}

/** Card mode: payment was taken at checkout and the pharmacy order is already placed. */
export function approvalEmail(to: string, firstName: string | null, orderName: string): EmailMessage {
  return {
    to,
    subject: `Your Unearthed Wellness order ${orderName} is approved`,
    ...render([
      hi(firstName),
      `Good news: a licensed provider has reviewed your health questionnaire for order ${orderName}, and your order has been approved.`,
      `It is now being prepared by our partner pharmacy. We'll email you a tracking number as soon as it ships.`,
      `If you have any questions in the meantime, just reply to this email or write to us at ${SUPPORT}.`,
      SIGN_OFF,
    ]),
  };
}

/** Zelle mode: approved, now waiting for the customer's payment. */
export function approvalZelleEmail(to: string, firstName: string | null, orderName: string, z: ZelleDetails): EmailMessage {
  const due = formatDay(z.dueAt);
  return {
    to,
    subject: `Your Unearthed Wellness order ${orderName} is approved: how to pay`,
    ...render([
      hi(firstName),
      `Good news: a licensed provider has reviewed your health questionnaire for order ${orderName}, and your order has been approved.`,
      `To complete your order, please send ${z.amount} by Zelle within ${z.windowDays} days (by ${due}):`,
      zelleBlock(orderName, z),
      `Please put your order number, ${orderName}, in the Zelle memo so we can match your payment. In your banking app, choose Zelle and send to ${z.recipient}; the recipient shows as ${z.displayName}.`,
      `Your order ships after we confirm your payment. We'll email you when it's received, and again with a tracking number once your order ships.`,
      `If we haven't received payment by ${due}, the order will be cancelled automatically and you won't be charged.`,
      `Questions? Just reply to this email or write to us at ${SUPPORT}.`,
      SIGN_OFF,
    ]),
  };
}

export function paymentReminderEmail(to: string, firstName: string | null, orderName: string, z: ZelleDetails): EmailMessage {
  const due = formatDay(z.dueAt);
  return {
    to,
    subject: `Reminder: payment for your Unearthed Wellness order ${orderName}`,
    ...render([
      hi(firstName),
      `A quick reminder: your order ${orderName} has been approved and is waiting for payment. Please send ${z.amount} by Zelle by ${due}:`,
      zelleBlock(orderName, z),
      `Please include your order number, ${orderName}, in the Zelle memo. Your order ships after we confirm your payment; if we haven't received it by ${due}, the order will be cancelled and you won't be charged.`,
      `Already sent it? Thank you, there's nothing more to do. We'll email you as soon as it's confirmed.`,
      `Questions? Just reply to this email or write to us at ${SUPPORT}.`,
      SIGN_OFF,
    ]),
  };
}

export function paymentReceivedEmail(to: string, firstName: string | null, orderName: string, amount: string): EmailMessage {
  return {
    to,
    subject: `Payment received for your Unearthed Wellness order ${orderName}`,
    ...render([
      hi(firstName),
      `Thank you, we've received your payment of ${amount} for order ${orderName}. We're preparing your order now with our partner pharmacy, and we'll email you a tracking number as soon as it ships.`,
      `Questions? Just reply to this email or write to us at ${SUPPORT}.`,
      SIGN_OFF,
    ]),
  };
}

export function paymentExpiredEmail(to: string, firstName: string | null, orderName: string, windowDays: number, storeUrl: string): EmailMessage {
  return {
    to,
    subject: `Your Unearthed Wellness order ${orderName} has been cancelled`,
    ...render([
      hi(firstName),
      `We didn't receive a payment for order ${orderName} within ${windowDays} days of its approval, so we've cancelled the order. You have not been charged.`,
      `If you'd still like to go ahead, you're welcome to place a new order at ${storeUrl}. You'll complete a short health questionnaire again so a provider can review it.`,
      `If you did send a payment, please reply to this email with your Zelle confirmation and we'll sort it out right away.`,
      SIGN_OFF,
    ]),
  };
}

/** `refunded`: the order had been paid (card mode). Otherwise nothing was collected, so the email doesn't mention refunds. */
export function denialEmail(to: string, firstName: string | null, orderName: string, refunded: boolean): EmailMessage {
  return {
    to,
    subject: `An update on your Unearthed Wellness order ${orderName}`,
    ...render([
      hi(firstName),
      `Thank you for completing your health questionnaire. A licensed provider has carefully reviewed your answers for order ${orderName}, and has decided this treatment isn't appropriate for you right now.`,
      refunded
        ? `We have cancelled your order and issued a full refund to your original payment method. Depending on your bank, it may take 5 to 10 business days to appear.`
        : `We have cancelled your order. No payment was collected, so you won't be charged anything.`,
      `We know this may be disappointing. If you have questions, or your health situation changes, please contact us at ${SUPPORT}. We're glad to help.`,
      SIGN_OFF,
    ]),
  };
}

// ---- staff notifications -----------------------------------------------------------
// These may land in a regular Gmail inbox: order number, product and a portal link only. Never the customer's name,
// contact details, questionnaire answers or any clinical note.

export function newCaseNotification(to: string, c: { orderName: string; products: string; caseUrl: string }): EmailMessage {
  return {
    to,
    subject: 'New questionnaire to review',
    ...render([`Order: ${c.orderName}\nProduct: ${c.products}`, `Review it in the portal: ${c.caseUrl}`]),
  };
}

export function regenProblemNotification(to: string, c: { orderName: string; status: string; caseUrl: string }): EmailMessage {
  return {
    to,
    subject: `Pharmacy ${c.status} order ${c.orderName}`,
    ...render([
      `Regen ${c.status} the pharmacy order for ${c.orderName}.`,
      `Open the case for the reason and next steps: ${c.caseUrl}`,
    ]),
  };
}

export function digestNotification(to: string, cases: { orderName: string; waiting: string; caseUrl: string }[]): EmailMessage {
  return {
    to,
    subject: `${cases.length} ${cases.length === 1 ? 'case has' : 'cases have'} been waiting over 24 hours`,
    ...render([
      `These cases have been waiting for staff action for more than 24 hours:`,
      cases.map((c) => `${c.orderName} · ${c.waiting} · ${c.caseUrl}`).join('\n'),
    ]),
  };
}
