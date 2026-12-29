import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { addPayouts, invoiceKey, loadLedger, saveJson } from '../src/ledger.ts';
import type { LedgerEntry } from '../src/types.ts';

const root = mkdtempSync(join(tmpdir(), 'ledger-'));
after(() => rmSync(root, { recursive: true, force: true }));
const path = () => join(mkdtempSync(join(root, 'w-')), 'payout_ledger.json');

const entry = (over: Partial<LedgerEntry> = {}): LedgerEntry => ({
  key: 'VND-101:APX2026901',
  payout_id: 'PAY-VND-101-APX2026901',
  vendor_id: 'VND-101',
  vendor_name: 'Apex Industrial Supplies Pvt Ltd',
  invoice_number: 'APX-2026-901',
  po_number: 'PO-2026-001',
  amount: 23600,
  currency: 'INR',
  bank_account: '004501029384',
  ifsc: 'HDFC0000123',
  lines: [{ sku: 'BOLT-M8', qty: 20 }],
  source_file: '01.txt',
  source_sha256: 'aaa',
  status: 'QUEUED',
  queued_at: '2026-12-29T00:00:00.000Z',
  ...over,
});

test('the same invoice number gives the same key however it is written', () => {
  const key = invoiceKey('VND-103', 'BP-2026-0519');
  for (const written of ['bp-2026-0519', 'BP/2026/0519', 'BP 2026 0519', 'BP–2026–0519', 'BP.2026_0519.', 'BP-2026-0519']) {
    assert.equal(invoiceKey('VND-103', written), key, written);
  }
});

test('the same number from another vendor is a different invoice', () => {
  assert.notEqual(invoiceKey('VND-101', 'A-1'), invoiceKey('VND-102', 'A-1'));
});

test('a missing ledger starts empty and says so', () => {
  assert.deepEqual(loadLedger(path()), { entries: [], isNew: true });
});

test('what is saved can be loaded again', () => {
  const p = path();
  saveJson(p, [entry()]);
  assert.deepEqual(loadLedger(p), { entries: [entry()], isNew: false });
});

test('a broken ledger stops the run instead of starting empty', () => {
  const p = path();
  for (const bad of ['', '{"half": ', '{}', '[{"key":"x"}]', JSON.stringify([entry(), entry()])]) {
    writeFileSync(p, bad);
    assert.throws(() => loadLedger(p), /ledger/i, bad);
  }
});

test('adding a key that is already there throws', () => {
  assert.throws(() => addPayouts([entry()], [entry({ source_sha256: 'bbb' })], []), /already/);
});

test('one source file can never be paid under two numbers', () => {
  assert.throws(() => addPayouts([entry()], [entry({ key: 'VND-101:OTHER' })], []), /already/);
});

test('a half-written temporary file from a crash is ignored and cleaned up', () => {
  const p = path();
  saveJson(p, [entry()]);
  writeFileSync(`${p}.tmp`, '[{"key": "half');
  assert.equal(loadLedger(p).entries.length, 1);
  saveJson(p, [entry()]);
  assert.equal(existsSync(`${p}.tmp`), false);
  assert.equal(JSON.parse(readFileSync(p, 'utf8')).length, 1);
});

test('the last gate also knows past_payouts.json, and refuses anything but rupees', () => {
  const past = [{ payout_id: 'PAY-2026-8801', vendor_id: 'VND-103', invoice_number: 'BP-2026-0412', po_number: 'PO-2026-006', amount: 2124000 }];
  const payout = (key: string, currency = 'INR') => ({ key, currency }) as LedgerEntry;
  assert.throws(() => addPayouts([], [payout('VND-103:BP20260412')], past), /PAY-2026-8801/);
  assert.throws(() => addPayouts([], [payout('VND-106:ML8821', 'USD')], past), /USD/);
  addPayouts([], [payout('VND-103:BP20260519')], past);
});
