import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgeBatch } from '../src/batch.ts';
import { addPayouts } from '../src/ledger.ts';
import { loadRecords } from '../src/load.ts';
import { buildCase } from '../src/rules.ts';
import type { Fields, LedgerEntry, Records } from '../src/types.ts';

const records = loadRecords('data');
const NOW = '2026-12-29T00:00:00.000Z';

type Invoice = { file: string; number: string; qty?: number; hash?: string; vendor?: 'apex' | 'bharat'; fields?: Partial<Fields> };

/** Bolts from Apex on PO-2026-001 (20 allowed) or cartons from Bharat on PO-2026-003 (500 allowed). */
function invoice({ file, number, qty = 5, hash = file + number, vendor = 'apex', fields = {} }: Invoice, r: Records = records) {
  const v = r.vendors.find((x) => x.vendor_id === (vendor === 'apex' ? 'VND-101' : 'VND-103'))!;
  const po = r.purchaseOrders.find((p) => p.po_number === (vendor === 'apex' ? 'PO-2026-001' : 'PO-2026-003'))!;
  const item = po.items[0];
  const net = qty * item.unit_price;
  const all: Fields = {
    vendorName: v.name, invoiceNumber: number, poNumber: po.po_number, currency: 'INR',
    lines: [{ sku: item.sku, description: item.description, qty, unitPrice: item.unit_price }],
    gst: Math.round(net * 0.18), total: Math.round(net * 1.18), bankAccount: v.bank_account, ifsc: v.ifsc, ...fields,
  };
  return buildCase({ file, sha256: hash, kind: 'email', text: '' }, { fields: all, evidence: {}, problems: [], reader: { type: 'plain-code', model: null } }, r);
}

function run(invoices: Invoice[], ledger: LedgerEntry[] = [], r: Records = records) {
  const { results, newPayouts } = judgeBatch(invoices.map((i) => invoice(i, r)), ledger, r, NOW);
  return {
    decisions: results.map((x) => x.decision),
    codes: results.map((x) => x.checks.flatMap((c) => c.reasons.map((y) => y.code))),
    results,
    newPayouts,
    ledger: addPayouts(ledger, newPayouts, r.pastPayouts),
  };
}

test('an approved invoice gets one payout, to the account on record', () => {
  const { newPayouts } = run([{ file: 'a', number: 'A-1' }]);
  assert.deepEqual(newPayouts, [{
    key: 'VND-101:A1', payout_id: 'PAY-VND-101-A1', vendor_id: 'VND-101', vendor_name: 'Apex Industrial Supplies Pvt Ltd',
    invoice_number: 'A-1', po_number: 'PO-2026-001', amount: 4720, currency: 'INR', bank_account: '004501029384', ifsc: 'HDFC0000123',
    lines: [{ sku: 'BOLT-M8', qty: 5 }], source_file: 'a', source_sha256: 'aA-1', status: 'QUEUED', queued_at: NOW,
  }]);
});

test('with no bank details on the invoice, the payout still goes to the account on record', () => {
  const { newPayouts } = run([{ file: 'a', number: 'A-1', fields: { bankAccount: undefined, ifsc: undefined } }]);
  assert.deepEqual(newPayouts.map((p) => [p.bank_account, p.ifsc]), [['004501029384', 'HDFC0000123']]);
});

test('the same invoice twice in one batch is paid once, however the number is written', () => {
  for (const second of ['BP-2026-0519', 'BP/2026/0519', 'bp 2026 0519']) {
    const { decisions, codes, newPayouts } = run([
      { file: 'a', number: 'BP-2026-0519', vendor: 'bharat', qty: 200 },
      { file: 'b', number: second, vendor: 'bharat', qty: 200 },
    ]);
    assert.deepEqual(decisions, ['AUTO_APPROVE', 'REJECT'], second);
    assert.deepEqual(codes[1], ['DUPLICATE_INVOICE']);
    assert.equal(newPayouts.length, 1);
  }
});

test('an invoice already in past_payouts.json is rejected', () => {
  const past = { ...records, pastPayouts: [{ payout_id: 'PAY-OLD', vendor_id: 'VND-101', invoice_number: 'a/1', po_number: 'PO-2026-001', amount: 472000 }] };
  const { decisions, results } = run([{ file: 'a', number: 'A-1' }], [], past);
  assert.deepEqual(decisions, ['REJECT']);
  assert.match(JSON.stringify(results[0].checks), /PAY-OLD/);
});

test('two copies in one batch that disagree on amount, PO or bank account are both held, whichever comes first', () => {
  const good = { number: 'A-1' };
  for (const change of [{ qty: 6 }, { fields: { poNumber: 'PO-2026-005' } }, { fields: { bankAccount: '999988887777' } }]) {
    for (const batch of [[{ file: 'a', ...good }, { file: 'b', ...good, ...change }], [{ file: 'a', ...good, ...change }, { file: 'b', ...good }]]) {
      const { decisions, codes, newPayouts } = run(batch);
      assert.deepEqual(decisions, ['ESCALATE_TO_HUMAN', 'ESCALATE_TO_HUMAN'], JSON.stringify(change));
      assert.ok(codes.every((c) => c.includes('REPEAT_WITH_CHANGES')), JSON.stringify(codes));
      assert.deepEqual(newPayouts, []);
    }
  }
});

test('a changed copy of a paid invoice goes to a person, and the paid one stays as it was', () => {
  const first = run([{ file: 'b', number: 'A-1' }]);
  const { decisions, codes } = run([{ file: 'a', number: 'A-1', qty: 6 }, { file: 'b', number: 'A-1' }], first.ledger);
  assert.deepEqual(decisions, ['ESCALATE_TO_HUMAN', 'AUTO_APPROVE']);
  assert.ok(codes[0].includes('REPEAT_WITH_CHANGES'));
});

test('same vendor, PO and total under another number is a possible duplicate', () => {
  const { decisions, codes } = run([{ file: 'a', number: 'A-10' }, { file: 'b', number: 'A-1O' }]);
  assert.deepEqual(decisions, ['AUTO_APPROVE', 'ESCALATE_TO_HUMAN']);
  assert.deepEqual(codes[1], ['POSSIBLE_DUPLICATE']);
});

test('part deliveries on one PO are approved until the ordered quantity is used up', () => {
  const { decisions, codes } = run([{ file: 'a', number: 'A-1', qty: 12 }, { file: 'b', number: 'A-2', qty: 8 }, { file: 'c', number: 'A-3', qty: 1 }]);
  assert.deepEqual(decisions, ['AUTO_APPROVE', 'AUTO_APPROVE', 'ESCALATE_TO_HUMAN']);
  assert.deepEqual(codes[2], ['PO_OVERBILLED']);
});

test('quantity is limited across runs even when the money still fits', () => {
  const first = run([{ file: 'a', number: 'A-1', qty: 10 }]);
  const second = run([{ file: 'b', number: 'A-2', qty: 15 }], first.ledger); // Rs 23,600 in all, but 25 bolts
  assert.deepEqual(second.codes, [['PO_OVERBILLED']]);
});

test('an invoice waiting for a person holds its share of the PO', () => {
  const { decisions, codes } = run([{ file: 'a', number: 'A-1', qty: 20, fields: { ifsc: 'YESB0000111' } }, { file: 'b', number: 'A-2', qty: 5 }]);
  assert.deepEqual(decisions, ['ESCALATE_TO_HUMAN', 'ESCALATE_TO_HUMAN']);
  assert.deepEqual(codes[1], ['PO_OVERBILLED']);
});

test('two copies that disagree hold the larger share of the PO, in every file order', () => {
  const files = [{ number: 'A-931', qty: 5 }, { number: 'A-931', qty: 12 }, { number: 'B-2', qty: 10 }];
  for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    const { newPayouts } = run(order.map((i, at) => ({ file: String(at), ...files[i], hash: `h${i}` })));
    assert.deepEqual(newPayouts, [], order.join());
  }
});

test('a rejected invoice does not use up the PO, so a suspended vendor cannot block a real one', () => {
  const nexgen = { vendorName: 'NexGen Office Interiors', bankAccount: undefined, ifsc: undefined };
  const { decisions } = run([{ file: 'a', number: 'N-1', qty: 20, fields: nexgen }, { file: 'b', number: 'A-1', qty: 10 }]);
  assert.deepEqual(decisions, ['REJECT', 'AUTO_APPROVE']);
});

test('a payout listed in both the ledger and past_payouts.json counts once', () => {
  const first = run([{ file: 'a', number: 'A-1', qty: 12 }]);
  const settled = { ...records, pastPayouts: [{ payout_id: 'P', vendor_id: 'VND-101', invoice_number: 'A-1', po_number: 'PO-2026-001', amount: 1132800 }] };
  assert.deepEqual(run([{ file: 'b', number: 'A-2', qty: 8 }], first.ledger, settled).decisions, ['AUTO_APPROVE']);
});

test('a second run on the same batch gives the same decisions and adds nothing', () => {
  const batch = [{ file: 'a', number: 'A-1', qty: 12 }, { file: 'b', number: 'A-1', qty: 12 }, { file: 'c', number: 'A-2', qty: 8 }];
  const first = run(batch);
  assert.equal(first.newPayouts.length, 2);
  const second = run(batch, first.ledger);
  assert.deepEqual(second.newPayouts, []);
  assert.deepEqual(second.results.map((r) => r.checks), first.results.map((r) => r.checks));
  assert.deepEqual(second.decisions, first.decisions);
});

test('a renamed or resent copy in a later run is rejected', () => {
  const first = run([{ file: 'a', number: 'A-1', hash: 'h' }]);
  assert.equal(first.ledger.length, 1);
  assert.deepEqual(run([{ file: 'renamed', number: 'A-1', hash: 'h' }], first.ledger).decisions, ['REJECT']);
  assert.deepEqual(run([{ file: 'a', number: 'A-1', hash: 'other' }], first.ledger).decisions, ['REJECT']);
});

test('one file read with two different invoice numbers is never paid twice', () => {
  const first = run([{ file: 'a', number: 'A-1', hash: 'h' }]);
  const second = run([{ file: 'a', number: 'A-9', hash: 'h', qty: 6 }], first.ledger);
  assert.deepEqual(second.decisions, ['ESCALATE_TO_HUMAN']);
  assert.ok(second.codes[0].includes('SAME_FILE_READ_DIFFERENTLY'));
});

test('a paid file that can no longer be read says which payout it already has', () => {
  const first = run([{ file: 'a', number: 'A-1', hash: 'h' }]);
  const second = run([{ file: 'a', number: 'A-1', hash: 'h', fields: { invoiceNumber: undefined } }], first.ledger);
  assert.ok(second.codes[0].includes('SAME_FILE_READ_DIFFERENTLY'));
  assert.deepEqual(second.newPayouts, []);
});

test('a queued payout stays approved when a conflicting copy turns up later; only the copy is held', () => {
  const first = run([{ file: 'b', number: 'A-1' }]);
  const second = run([{ file: 'a', number: 'A-1', qty: 6 }, { file: 'b', number: 'A-1' }], first.ledger);
  assert.deepEqual(second.decisions, ['ESCALATE_TO_HUMAN', 'AUTO_APPROVE']);
  assert.deepEqual(second.newPayouts, []);
});

test('a newcomer that asks too much of the PO is held, and the queued payout next to it stays clean', () => {
  const first = run([{ file: 'b', number: 'A-1', qty: 15 }]);
  const second = run([{ file: 'a', number: 'A-2', qty: 10 }, { file: 'b', number: 'A-1', qty: 15 }], first.ledger);
  assert.deepEqual(second.decisions, ['ESCALATE_TO_HUMAN', 'AUTO_APPROVE']);
  assert.deepEqual(second.codes, [['PO_OVERBILLED'], []]);
});

test('duplicate and PO checks that cannot run block approval', () => {
  assert.deepEqual(run([{ file: 'a', number: 'A-1', fields: { invoiceNumber: undefined } }]).decisions, ['ESCALATE_TO_HUMAN']);
  const { results } = run([{ file: 'a', number: 'A-1', fields: { invoiceNumber: undefined } }]);
  assert.equal(results[0].checks.find((c) => c.rule === 'not_a_duplicate')?.result, 'not_run');
});
