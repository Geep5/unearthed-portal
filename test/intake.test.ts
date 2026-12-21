import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { answerRows, parseIntakePayload, redFlags, stateMismatch } from '../src/intake.ts';

const today = new Date('2026-12-21T12:00:00Z');
const base = { state: 'Texas', dob: '1985-06-01', preg: 'No', conditions: ['None of these'], c1: true };
const flags = (answers: Record<string, unknown>) => redFlags(parseIntakePayload({ answers: { ...base, ...answers } }), today);

describe('red flags (highlight only)', () => {
  test('no flags for an unremarkable questionnaire', () => {
    assert.deepEqual(flags({}), []);
  });
  test('cancer: checkbox history, yes/not-sure answers to cancer questions, and free text', () => {
    assert.deepEqual(flags({ conditions: ['Cancer (any type)'] }).map((f) => [f.category, f.questionId]), [['cancer', 'conditions']]);
    assert.equal(flags({ rec_cancer: 'Yes' })[0].category, 'cancer');
    assert.equal(flags({ mtc: 'Not sure' })[0].category, 'cancer');
    assert.equal(flags({ other: 'Finished chemo in 2023' })[0].category, 'cancer');
    assert.deepEqual(flags({ rec_cancer: 'No', mtc: 'No' }), []);
  });
  test('pregnancy, breastfeeding, trying to conceive', () => {
    assert.equal(flags({ preg: 'Yes' })[0].category, 'pregnancy');
    assert.equal(flags({ meds: 'Prenatal vitamins, currently breastfeeding' })[0].category, 'pregnancy');
    assert.equal(flags({ other: 'We are trying to conceive' })[0].category, 'pregnancy');
    assert.deepEqual(flags({ preg: 'Not applicable' }), []);
  });
  test('under 18, by birthday', () => {
    assert.deepEqual(flags({ dob: '2008-12-22' }).map((f) => f.category), ['under_18']);
    assert.deepEqual(flags({ dob: '2008-12-21' }), []);
    assert.equal(flags({ dob: 'garbage' })[0].category, 'under_18');
  });
});

describe('state mismatch', () => {
  test('highlights a questionnaire state that differs from the ship-to state', () => {
    assert.equal(stateMismatch({ answers: { state: 'Texas' } }, 'TX'), null);
    assert.equal(stateMismatch({ answers: { state: 'District of Columbia' } }, 'dc'), null);
    assert.equal(stateMismatch({ answers: { state: 'California' } }, 'TX')?.category, 'state');
    assert.equal(stateMismatch({ answers: {} }, 'TX'), null);
  });
});

describe('intake payload', () => {
  test('rejects malformed input', () => {
    assert.throws(() => parseIntakePayload(null));
    assert.throws(() => parseIntakePayload({ answers: {} }));
    assert.throws(() => parseIntakePayload({ answers: { 'bad key!': 'x' } }));
    assert.throws(() => parseIntakePayload({ answers: { a: { nested: true } } }));
    assert.throws(() => parseIntakePayload({ answers: { a: 'x'.repeat(5001) } }));
    assert.throws(() => parseIntakePayload({ answers: { a: 'x' }, variantId: 'gid://shopify/ProductVariant/1' }));
  });
  test('answers render in questionnaire order with catalog labels; unknown ids use the client label', () => {
    const rows = answerRows(parseIntakePayload({ answers: { weight: 180, state: 'Texas', zz_new: 'x', bmi: 24.1 }, labels: { zz_new: 'A new question' } }));
    assert.deepEqual(
      rows.map((r) => [r.label, r.value]),
      [
        ['What state do you live in?', 'Texas'],
        ['Current weight (lbs)', '180'],
        ['A new question', 'x'],
        ['BMI (calculated)', '24.1'],
      ],
    );
  });
});
