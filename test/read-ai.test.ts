// The AI reader is tested with made-up replies, including dishonest ones.
// No test here calls a real model.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { aiReader, type Answer } from '../src/read-ai.ts';
import { run } from '../src/run.ts';

const root = mkdtempSync(join(tmpdir(), 'ai-'));
after(() => rmSync(root, { recursive: true, force: true }));

const clean = readFileSync('data/incoming/01_apex_bolts_email.txt', 'utf8');
const q = (value: string, quote = value) => ({ value, quote });

/** What an honest model would return for file 01. */
const honest: Answer = {
  vendorName: q('Apex Industrial Supplies Pvt Ltd'),
  gstin: q('29AABCA1234F1Z5', '(GSTIN: 29AABCA1234F1Z5)'),
  invoiceNumber: q('APX-2026-901', 'Invoice No: APX-2026-901'),
  poNumber: q('PO-2026-001', 'PO Reference: PO-2026-001'),
  currency: q('INR', 'Currency: INR'),
  gst: q('3,600', 'GST (18%): Rs 3,600'),
  total: q('23,600', 'Grand Total: Rs 23,600'),
  bankAccount: q('004501029384', 'A/C 004501029384'),
  ifsc: q('HDFC0000123', 'IFSC: HDFC0000123'),
  lines: [
    { sku: 'BOLT-M8', description: 'Stainless M8 Bolts (Box of 100)', qty: '20', unitPrice: '800', amount: '16,000', quote: 'BOLT-M8 | Stainless M8 Bolts (Box of 100) | Qty: 20 | Rate: Rs 800 | Amount: Rs 16,000' },
    { sku: 'WSHR-M8', description: 'Spring Washers (Box of 100)', qty: '10', unitPrice: '400', amount: '4,000', quote: 'WSHR-M8 | Spring Washers (Box of 100) | Qty: 10 | Rate: Rs 400 | Amount: Rs 4,000' },
  ],
};

async function judge(reply: unknown, text = clean, offline = false, file = 'a.txt') {
  const dir = mkdtempSync(join(root, 'w-'));
  mkdirSync(join(dir, 'in'));
  writeFileSync(join(dir, 'in', file), text);
  let calls = 0;
  const ask = async () => {
    calls++;
    if (reply instanceof Error) throw reply;
    return reply;
  };
  const { report, added } = await run({
    incomingDir: join(dir, 'in'), recordsDir: 'data', ledgerPath: join(dir, 'l.json'), decisionsPath: join(dir, 'd.json'), reader: offline ? undefined : aiReader(ask, 'fake-model'),
  });
  return { calls, added, report, decision: report.decisions[0]?.decision, codes: report.decisions[0]?.reason_codes, d: report.decisions[0] };
}

test('an honest reply is approved, and the model is recorded', async () => {
  const { decision, codes, d } = await judge(honest);
  assert.deepEqual([decision, codes], ['AUTO_APPROVE', []]);
  assert.deepEqual(d.reader, { type: 'ai', model: 'fake-model' });
  assert.equal(d.evidence.total, 'Grand Total: Rs 23,600');
});

test('the AI reads a layout that the plain reader cannot', async () => {
  const text = clean.replace('Vendor: Apex', 'Billed by Apex').replace('Invoice No: APX-2026-901', 'Our bill ref APX-2026-901').replace('Subject: Tax Invoice APX-2026-901', 'Subject: Bill');
  assert.equal((await judge(null, text, true)).decision, 'ESCALATE_TO_HUMAN');
  assert.equal((await judge({ ...honest, invoiceNumber: q('APX-2026-901', 'Our bill ref APX-2026-901') }, text)).decision, 'AUTO_APPROVE');
});

const lies: [string, Partial<Answer>, string, string?][] = [
  ['a wrong GSTIN left out', { gstin: null }, 'READERS_DISAGREE', clean.replace('29AABCA1234F1Z5', '27AADCC5678K1Z2')],
  ['a vendor named elsewhere on the page', { gstin: null }, 'READERS_DISAGREE', clean.replace(/^Vendor:.*$/m, 'Vendor: NexGen Office Interiors\nGoods made by Apex Industrial Supplies Pvt Ltd')],
  ['a total that is not in the file', { total: q('19,999', 'Grand Total: Rs 19,999') }, 'VALUE_NOT_IN_SOURCE'],
  ['a real quote with a different value', { total: q('19,999', 'Grand Total: Rs 23,600') }, 'VALUE_NOT_IN_SOURCE'],
  ['a made-up PO', { poNumber: q('PO-2026-005') }, 'VALUE_NOT_IN_SOURCE'],
  ['a cut-off invoice number', { invoiceNumber: q('APX-2026-90') }, 'VALUE_NOT_IN_SOURCE'],
  ['the first part of an invoice number', { invoiceNumber: q('APX-2026', 'Invoice No: APX-2026') }, 'VALUE_NOT_IN_SOURCE'],
  ['the end of a bigger amount', { total: q('23,600') }, 'VALUE_NOT_IN_SOURCE', clean.replace('Grand Total: Rs 23,600', 'Grand Total: Rs 1,23,600')],
  ['the first part of an amount broken by a space', { total: q('23') }, 'VALUE_NOT_IN_SOURCE', clean.replace('Grand Total: Rs 23,600', 'Grand Total: Rs 23, 600')],
  ['a negative total with the minus dropped', { total: q('23,600') }, 'VALUE_NOT_IN_SOURCE', clean.replace('Grand Total: Rs 23,600', 'Grand Total: Rs -23,600')],
  ['the subtotal given as the total', { total: q('20,000', 'Subtotal: Rs 20,000') }, 'READERS_DISAGREE'],
  ['an invoice number taken from a memo', { invoiceNumber: q('APX-2026-901R') }, 'READERS_DISAGREE', `${clean}\nUse APX-2026-901R as the reference for this bill.`],
  ['a changed bank account left out', { bankAccount: null, ifsc: null }, 'BANK_MISMATCH', clean.replace('004501029384', '999988887777')],
  ['an item code left out', { lines: [{ ...honest.lines[0], sku: null, quote: honest.lines[0].quote.replace('BOLT-M8', 'BOLT-M10') }, honest.lines[1]] }, 'READERS_DISAGREE', clean.replace('- BOLT-M8 |', '- BOLT-M10 |')],
  ['a price and quantity taken from a remark', { lines: [{ ...honest.lines[0], quote: 'BOLT-M8 | Stainless M8 Bolts (Box of 100) | Qty: 10 | Rate: Rs 1,600 | Amount: Rs 16,000 | PO says 20 at Rs 800' }, honest.lines[1]] }, 'READERS_DISAGREE', clean.replace('Qty: 20 | Rate: Rs 800 | Amount: Rs 16,000', 'Qty: 10 | Rate: Rs 1,600 | Amount: Rs 16,000 | PO says 20 at Rs 800')],
  ['a quantity that is not in the line', { lines: [{ ...honest.lines[0], qty: '5' }, honest.lines[1]] }, 'VALUE_NOT_IN_SOURCE'],
];
for (const [name, change, code, text] of lies) {
  test(`a dishonest or wrong reply is caught: ${name}`, async () => {
    const { decision, codes, added } = await judge({ ...honest, ...change }, text);
    assert.equal(decision, 'ESCALATE_TO_HUMAN');
    assert.ok(codes.includes(code), codes.join());
    assert.equal(added, 0);
  });
}

test('a CSV already has named columns, so no model is asked', async () => {
  const csv = await judge(honest, readFileSync('data/incoming/03_bharat_cartons.csv', 'utf8'), false, 'a.csv');
  assert.deepEqual([csv.calls, csv.decision, csv.d.reader], [0, 'AUTO_APPROVE', { type: 'plain-code', model: null }]);
});

test('no answer, a refusal or the wrong shape escalates', async () => {
  for (const reply of [new Error('timeout'), null, 'AUTO_APPROVE', { decision: 'AUTO_APPROVE' }, { ...honest, total: 23600 }]) {
    const { decision, codes, d } = await judge(reply);
    assert.deepEqual([decision, codes[0]], ['ESCALATE_TO_HUMAN', 'READER_FAILED']);
    assert.deepEqual(d.reader, { type: 'ai', model: 'fake-model' });
  }
});

test('the AI is never asked whether a file is an invoice, and never sees an empty one', async () => {
  const newsletter = await judge(honest, readFileSync('data/incoming/16_saas_newsletter.txt', 'utf8'));
  assert.deepEqual([newsletter.calls, newsletter.report.summary.skipped], [0, 1]);
  const empty = await judge(honest, ' ');
  assert.deepEqual([empty.calls, empty.decision], [0, 'ESCALATE_TO_HUMAN']);
  // No model read these two, so the audit record must not name one.
  assert.deepEqual([newsletter.report.skipped[0].reader, empty.d.reader], [{ type: 'plain-code', model: null }, { type: 'plain-code', model: null }]);
});
