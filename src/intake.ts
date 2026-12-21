import catalog from './intake-questions.json' with { type: 'json' };
import { decryptJson, encryptJson, randomId } from './crypto.ts';
import { type DB, now } from './db.ts';

export type AnswerValue = string | number | boolean | string[];
export type Answers = Record<string, AnswerValue>;

export interface IntakePayload {
  productHandle: string | null;
  variantId: string | null;
  answers: Answers;
  /** Question labels as shown to the customer, for ids the portal's catalog doesn't know. */
  labels: Record<string, string>;
  contact: { email: string | null; name: string | null; phone: string | null };
}

export interface StoredIntake extends IntakePayload {
  id: string;
  createdAt: string;
  orderId: string | null;
}

// ---- validation -------------------------------------------------------------

const str = (v: unknown, max: number): string | null => {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' && typeof v !== 'number') throw new ValidationError('expected a string');
  const s = String(v).trim();
  if (s.length > max) throw new ValidationError(`value longer than ${max} characters`);
  return s || null;
};

export class ValidationError extends Error {}

/** Validates the untrusted JSON body of POST /api/intake. Throws ValidationError. */
export function parseIntakePayload(body: unknown): IntakePayload {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('body must be a JSON object');
  const b = body as Record<string, unknown>;
  const rawAnswers = b.answers;
  if (!rawAnswers || typeof rawAnswers !== 'object' || Array.isArray(rawAnswers)) throw new ValidationError('answers must be an object');
  const entries = Object.entries(rawAnswers as Record<string, unknown>);
  if (entries.length === 0 || entries.length > 200) throw new ValidationError('answers must have 1-200 entries');
  const answers: Answers = {};
  for (const [k, v] of entries) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(k)) throw new ValidationError(`invalid answer key`);
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) answers[k] = v;
    else if (typeof v === 'string') answers[k] = str(v, 5000) ?? '';
    else if (Array.isArray(v) && v.length <= 50 && v.every((x) => typeof x === 'string')) answers[k] = v.map((x) => str(x, 500) ?? '');
    else if (v === null) continue;
    else throw new ValidationError(`invalid value for ${k}`);
  }
  const labels: Record<string, string> = {};
  if (b.labels && typeof b.labels === 'object' && !Array.isArray(b.labels)) {
    for (const [k, v] of Object.entries(b.labels as Record<string, unknown>)) {
      if (k in answers && typeof v === 'string') labels[k] = v.slice(0, 300);
    }
  }
  const contact = (b.contact && typeof b.contact === 'object' ? b.contact : {}) as Record<string, unknown>;
  const variantId = str(b.variantId, 40);
  if (variantId && !/^\d+$/.test(variantId)) throw new ValidationError('variantId must be numeric');
  const productHandle = str(b.productHandle, 200);
  if (productHandle && !/^[a-z0-9-]+$/.test(productHandle)) throw new ValidationError('invalid productHandle');
  return {
    productHandle,
    variantId,
    answers,
    labels,
    contact: { email: str(contact.email, 254), name: str(contact.name, 200), phone: str(contact.phone, 40) },
  };
}

// ---- storage ----------------------------------------------------------------

export function createIntake(db: DB, key: Buffer, payload: IntakePayload): string {
  const id = randomId('in');
  db.prepare('INSERT INTO intakes (id, created_at, product_handle, variant_id, payload_enc) VALUES (?, ?, ?, ?, ?)').run(
    id,
    now(),
    payload.productHandle,
    payload.variantId,
    encryptJson(key, payload, `intake:${id}`),
  );
  return id;
}

export function getIntake(db: DB, key: Buffer, id: string): StoredIntake | null {
  const row = db.prepare('SELECT id, created_at, order_id, payload_enc FROM intakes WHERE id = ?').get(id) as
    | { id: string; created_at: string; order_id: string | null; payload_enc: string }
    | undefined;
  if (!row) return null;
  const payload = decryptJson<IntakePayload>(key, row.payload_enc, `intake:${row.id}`);
  return { ...payload, id: row.id, createdAt: row.created_at, orderId: row.order_id };
}

// ---- presentation & red flags -------------------------------------------------

interface CatalogQuestion {
  id: string;
  label: string;
  type: string;
}
const QUESTIONS: { step: string; q: CatalogQuestion }[] = (catalog as { title: string; q: CatalogQuestion[] }[]).flatMap((s) =>
  s.q.map((q) => ({ step: s.title, q })),
);

export interface AnswerRow {
  id: string;
  step: string;
  label: string;
  value: string;
}

export function formatValue(v: AnswerValue): string {
  if (Array.isArray(v)) return v.join(', ');
  if (v === true) return 'Yes';
  if (v === false) return 'No';
  return String(v);
}

/** Every answer, in questionnaire order; ids unknown to the catalog are appended under "Other". */
export function answerRows(intake: Pick<IntakePayload, 'answers' | 'labels'>): AnswerRow[] {
  const rows: AnswerRow[] = [];
  const seen = new Set<string>();
  for (const { step, q } of QUESTIONS) {
    if (!(q.id in intake.answers)) continue;
    seen.add(q.id);
    rows.push({ id: q.id, step, label: q.label, value: formatValue(intake.answers[q.id]) });
  }
  for (const [id, v] of Object.entries(intake.answers)) {
    if (seen.has(id)) continue;
    rows.push({ id, step: 'Other', label: id === 'bmi' ? 'BMI (calculated)' : (intake.labels[id] ?? id), value: formatValue(v) });
  }
  return rows;
}

export type FlagCategory = 'cancer' | 'pregnancy' | 'under_18' | 'state';
export interface RedFlag {
  category: FlagCategory;
  questionId: string;
  reason: string;
}

const CANCER_TEXT = /\b(cancer|tumou?r|oncolog\w*|chemo\w*|radiation|lymphoma|leuka?emia|melanoma|carcinoma|sarcoma|metasta\w*)\b/i;
const PREGNANCY_TEXT =
  /\b(pregnan\w*|breast ?-?feed\w*|nursing|lactat\w*|conceiv\w*|trying for a baby|ttc|ivf|fertility treatment)\b/i;

export function ageOn(dob: string, today: Date): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dob);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  let age = today.getUTCFullYear() - y;
  if (today.getUTCMonth() + 1 < mo || (today.getUTCMonth() + 1 === mo && today.getUTCDate() < d)) age--;
  return age;
}

/**
 * Highlights answers the medical director should look at. Highlighting only: the director decides.
 * Matches by question wording and answer text, so it keeps working when questions are reworded or added.
 */
export function redFlags(intake: Pick<IntakePayload, 'answers' | 'labels'>, today = new Date()): RedFlag[] {
  const flags: RedFlag[] = [];
  for (const [id, v] of Object.entries(intake.answers)) {
    const label = QUESTIONS.find((x) => x.q.id === id)?.q.label ?? intake.labels[id] ?? id;
    const values = (Array.isArray(v) ? v : [formatValue(v)]).map((x) => x.trim().toLowerCase());
    const affirmative = (x: string) => x === 'yes' || x === 'not sure';
    const yes = values.some(affirmative);
    const text = values.filter((x) => !affirmative(x) && x !== 'no').join(' ');
    if ((yes && CANCER_TEXT.test(label)) || CANCER_TEXT.test(text)) {
      flags.push({ category: 'cancer', questionId: id, reason: `Cancer-related answer: ${label}` });
    }
    if ((yes && PREGNANCY_TEXT.test(label)) || PREGNANCY_TEXT.test(text)) {
      flags.push({ category: 'pregnancy', questionId: id, reason: `Pregnancy, breastfeeding or trying to conceive: ${label}` });
    }
  }
  const dob = intake.answers.dob;
  const age = typeof dob === 'string' ? ageOn(dob, today) : null;
  if (age === null) flags.push({ category: 'under_18', questionId: 'dob', reason: 'Date of birth missing or unreadable' });
  else if (age < 18) flags.push({ category: 'under_18', questionId: 'dob', reason: `Under 18 (age ${age})` });
  return flags;
}

const STATE_CODES: Record<string, string> = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO', connecticut: 'CT', delaware: 'DE',
  'district of columbia': 'DC', florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA',
  kansas: 'KS', kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN',
  mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ',
  'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR',
  pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT',
  vermont: 'VT', virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY',
};

/** Highlights a questionnaire state of residence that differs from the order's ship-to state. */
export function stateMismatch(intake: Pick<IntakePayload, 'answers'>, shipState: string | null): RedFlag | null {
  const answered = typeof intake.answers.state === 'string' ? intake.answers.state.trim() : '';
  if (!answered || !shipState) return null;
  const code = Object.hasOwn(STATE_CODES, answered.toLowerCase()) ? STATE_CODES[answered.toLowerCase()] : answered.toUpperCase();
  return code === shipState.toUpperCase()
    ? null
    : { category: 'state', questionId: 'state', reason: `Lives in ${answered} per the questionnaire, but the order ships to ${shipState}` };
}
