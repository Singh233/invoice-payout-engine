import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listIncoming, loadDocument } from '../src/load.ts';
import { readPlain } from '../src/read-plain.ts';
import type { Document, Fields } from '../src/types.ts';

const DIR = 'data/incoming';
const read = (prefix: string) => readPlain(loadDocument(DIR, listIncoming(DIR).find((f) => f.startsWith(prefix))!));
const readText = (text: string, kind: Document['kind'] = 'email') => readPlain({ file: 'x', sha256: 'x', kind, text });
const original = (prefix: string) => loadDocument(DIR, listIncoming(DIR).find((f) => f.startsWith(prefix))!).text;

// [vendor, invoice, PO, currency, lines as qty@price, GST, total, account, IFSC], money in rupees. Written down by Claude Code from the files, before the reader existed.
const expected: Record<string, [string?, string?, string?, string?, string?, number?, number?, string?, string?]> = {
  '01': ['Apex Industrial Supplies Pvt Ltd', 'APX-2026-901', 'PO-2026-001', 'INR', 'BOLT-M8 20@800, WSHR-M8 10@400', 3600, 23600, '004501029384', 'HDFC0000123'],
  '02': ['CloudScale Infra Solutions', 'CS-2026-4410', 'PO-2026-002', 'INR', 'GPU-NODE-M 1@65000', 11700, 76700, '918273645501', 'ICIC0000456'],
  '03': ['Bharat Packaging & Cartons', 'BP-2026-0519', 'PO-2026-003', 'INR', 'BOX-5PLY 500@45', 4050, 26560, '550011223344', 'SBIN0004321'],
  '04': ['Bharat Packaging & Cartons', 'BP-2026-0519', 'PO-2026-003', 'INR', '5-Ply Corrugated Cartons 500@45', 4050, 26560, '550011223344', 'SBIN0004321'],
  '05': [undefined, 'BP-2026-0412', 'PO-2026-006', 'INR', 'Industrial Packing Tape 30@600', 3240, 21240, '550011223344', 'SBIN0004321'],
  '06': ['SwiftFreight Logistics LLP', 'SF-2026-778', 'PO-2026-004', 'INR', 'BLR to MUM Express Pallet Freight 2@12000', 4320, 28320, '999988887777', 'YESB0000111'],
  '07': ['Apex Industrial Supplies Pvt Ltd', 'APX-2026-912', 'PO-2026-005', 'INR', 'VALVE-2IN 10@1500', 2700, 22700, '004501029384', 'HDFC0000123'],
  '08': ['Apex Industrial Supplies Pvt Ltd', 'APX-2026-915', 'PO-2026-005', 'INR', 'VALVE-2IN 14@1500', 3780, 24780, '004501029384', 'HDFC0000123'],
  '09': ['NexGen Office Interiors', 'NX-2026-112', 'PO-2026-007', 'INR', 'Ergonomic Mesh Chair 3@9000', 4860, 31860, '334455667788', 'HDFC0000999'],
  '10': ['MetricLab Analytics Inc', 'ML-8821', 'PO-2026-008', 'USD', 'MetricLab Team Plan (Quarterly) 1@450', 0, 450, 'US-8844221100', 'SWIFT-CHASUS33'],
  '11': ['CloudScale Infra Solutions', 'CS-2026-4499', 'PO-2026-009', 'INR', 'Archival Storage 1TB 1@10000', 1800, 11800, '918273645501', 'ICIC0000456'],
  '12': ['CloudScale Infra Solutions', 'CS-2026-4501', 'PO-2026-002', 'INR', 'Dedicated Inference Node (Monthly) 1@65000', 11700, 76700, '000011112222', 'EVIL0000999'],
  '13': ['Shady Consulting Services', 'SC-2026-007', 'PO-2026-999', 'INR', 'Strategy Advisory 1@18000', 3240, 21240, '123412341234', 'SBIN0000001'],
  '14': ['SwiftFreight Logistics LLP', 'SF-2026-801', 'PO-2026-010', 'INR', 'FRT-BLR-DEL 1@32000', 5760, 37760, '778899001122', 'UTIB0000789'],
};

const flat = (f: Fields) => [
  f.vendorName, f.invoiceNumber, f.poNumber, f.currency,
  f.lines.map((l) => `${l.sku ?? l.description} ${l.qty}@${l.unitPrice! / 100}`).join(', '),
  f.gst! / 100, f.total! / 100, f.bankAccount, f.ifsc,
];

for (const [prefix, fields] of Object.entries(expected)) {
  test(`file ${prefix}: every field is read exactly`, () => {
    const reading = read(prefix);
    assert.equal(reading.notInvoice, undefined);
    assert.deepEqual(reading.problems, []);
    assert.deepEqual(flat(reading.fields), fields);
  });
}

test('every field that was read keeps the source text it came from', () => {
  for (const prefix of Object.keys(expected)) {
    const { fields, evidence } = read(prefix);
    for (const name of Object.keys(fields) as (keyof Fields)[]) {
      if (fields[name] === undefined || (name === 'lines' && !fields.lines.length)) continue;
      assert.ok(evidence[name], `${prefix} ${name}`);
      for (const line of evidence[name]!.split('\n')) assert.ok(original(prefix).includes(line), `${prefix} ${name}: ${line}`);
    }
  }
});

test('file 15: a blurry scan is unreadable, not "not an invoice", and nothing is guessed', () => {
  const { notInvoice, problems, fields } = read('15');
  assert.equal(notInvoice, undefined);
  assert.deepEqual(problems.map((p) => p.code), ['UNREADABLE']);
  for (const f of ['vendorName', 'invoiceNumber', 'poNumber', 'total', 'gst'] as const) assert.equal(fields[f], undefined, f);
});

test('files 16, 17 and 18 are not invoices, with a reason', () => {
  for (const prefix of ['16', '17', '18']) assert.ok(read(prefix).notInvoice?.reason, prefix);
  assert.match(read('17').notInvoice!.evidence, /NOT A TAX INVOICE/);
});

test('an empty, broken or unsupported file is unreadable, never skipped', () => {
  for (const kind of ['email', 'ocr', 'csv', 'unsupported'] as const) {
    const reading = readText('  \n', kind);
    assert.equal(reading.notInvoice, undefined, kind);
    assert.equal(reading.problems[0].code, 'UNREADABLE', kind);
  }
});

test('saying "not an invoice" does not hide a request for money', () => {
  for (const extra of ['Amount due 23,600/-, pay to UPI apex.new@okaxis', 'Total: 23600', 'Please send Rs 500', 'Remit to: 999988887777']) {
    assert.equal(readText(`${original('17')}\n${extra}`).notInvoice, undefined, extra);
  }
});

test('two different values for one field are a conflict and the field is left empty', () => {
  const cases: [string, keyof Fields][] = [
    ['Grand Total: Rs 13,600', 'total'],
    ['Invoice No: APX-2026-999', 'invoiceNumber'],
    ['PO Reference: PO-2026-005', 'poNumber'],
    ['Total: USD 23,600', 'currency'],
    ['GST (18%): Rs 1', 'gst'],
  ];
  for (const [line, field] of cases) {
    const { problems, fields } = readText(`${original('01')}\n${line}`);
    assert.ok(problems.some((p) => p.code === 'CONFLICTING_VALUES'), line);
    assert.equal(fields[field], undefined, line);
  }
});

test('the same value written twice is not a conflict', () => {
  const { problems, fields } = readText(`${original('01')}\nInvoice: apx/2026/901\nTotal: Rs 23600.00`);
  assert.deepEqual(problems, []);
  assert.equal(fields.total, 2360000);
});

test('a subtotal is never taken as the total', () => {
  for (const word of ['Subtotal', 'Sub Total', 'Sub-total']) {
    assert.equal(readText(`${word}: Rs 20,000`).fields.total, undefined, word);
  }
});

test('a number with a letter in it is not read as a shorter number', () => {
  assert.equal(readText('Total: Rs 23,6OO').fields.total, undefined);
  assert.equal(readText('Total: Rs 1.234').fields.total, undefined);
});

test('a negative total stays negative', () => {
  assert.equal(readText('Total: Rs -23,600').fields.total, -2360000);
  assert.equal(readText('Total: (23,600)').fields.total, -2360000);
});

test('a line with no rate uses amount divided by quantity', () => {
  const { lines } = readText('4 x Widget = Rs 1,000').fields;
  assert.deepEqual(lines, [{ description: 'Widget', qty: 4, unitPrice: 25000, amount: 100000 }]);
});

test('a CSV with several rows for one invoice becomes one invoice with several lines', () => {
  const header = original('03').split('\n')[0];
  const row = (number: string, sku: string) => `${number},Apex Industrial Supplies Pvt Ltd,PO-2026-001,INR,${sku},"Bolts, large",1,100,36,236,,`;
  const { fields, problems } = readText([header, row('A-1', 'X-1'), row('A-1', 'X-2')].join('\n'), 'csv');
  assert.deepEqual(problems, []);
  assert.deepEqual(fields.lines.map((l) => l.sku), ['X-1', 'X-2']);
  assert.equal(fields.lines[0].description, 'Bolts, large');
  assert.equal(fields.total, 23600);

  const two = readText([header, row('A-1', 'X-1'), row('A-2', 'X-2')].join('\n'), 'csv');
  assert.equal(two.fields.invoiceNumber, undefined);
  assert.match(two.problems[0].message, /A-1.*A-2/);
});

test('a CSV without the columns we know is an unknown layout', () => {
  assert.equal(readText('a,b\n1,2', 'csv').problems[0].code, 'UNKNOWN_LAYOUT');
});
