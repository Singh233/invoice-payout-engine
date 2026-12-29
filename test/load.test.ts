import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { listIncoming, loadDocument, loadRecords, toPaise } from '../src/load.ts';

const root = mkdtempSync(join(tmpdir(), 'load-'));
after(() => rmSync(root, { recursive: true, force: true }));
const dir = () => mkdtempSync(join(root, 'w-'));

test('money text becomes exact paise', () => {
  assert.equal(toPaise('23,600'), 2360000);
  assert.equal(toPaise('1,23,600.50'), 12360050);
  assert.equal(toPaise('450.00'), 45000);
  assert.equal(toPaise('0.29'), 29);
});

test('minus signs and brackets are kept as negative', () => {
  assert.equal(toPaise('-23,600'), -2360000);
  assert.equal(toPaise('(23,600)'), -2360000);
});

test('text that is not a clean number is undefined, never a guess', () => {
  for (const bad of ['', 'abc', '12x', '1.2.3', '2O,000', '[UNREADABLE]', '1.234', '23,60', '1,2,3']) {
    assert.equal(toPaise(bad), undefined, bad);
  }
});

test('an email keeps its sender domain', () => {
  const d = dir();
  writeFileSync(join(d, 'a.txt'), 'From: billing@Apexindustrial.in\nSubject: x\n\nhello');
  const doc = loadDocument(d, 'a.txt');
  assert.equal(doc.kind, 'email');
  assert.equal(doc.senderDomain, 'apexindustrial.in');
  assert.match(doc.sha256, /^[0-9a-f]{64}$/);
});

test('an OCR file gives its raw text; one without text gives an empty string', () => {
  const d = dir();
  writeFileSync(join(d, 'a.json'), JSON.stringify({ raw_text: 'Total: 5' }));
  writeFileSync(join(d, 'b.json'), JSON.stringify({ filename: 'x' }));
  writeFileSync(join(d, 'c.json'), '{broken');
  assert.equal(loadDocument(d, 'a.json').text, 'Total: 5');
  assert.equal(loadDocument(d, 'b.json').text, '');
  assert.equal(loadDocument(d, 'c.json').text, '');
});

test('a file type we do not know is marked unsupported', () => {
  const d = dir();
  writeFileSync(join(d, 'a.pdf'), '%PDF');
  assert.equal(loadDocument(d, 'a.pdf').kind, 'unsupported');
});

test('files are listed in name order without hidden files', () => {
  const d = dir();
  for (const f of ['b.txt', 'a.txt', '.DS_Store']) writeFileSync(join(d, f), '');
  assert.deepEqual(listIncoming(d), ['a.txt', 'b.txt']);
});

test('trusted records load with money in paise', () => {
  const r = loadRecords('data');
  assert.equal(r.vendors.length, 6);
  assert.equal(r.purchaseOrders[0].total, 2360000);
  assert.equal(r.purchaseOrders[0].items[0].unit_price, 80000);
  assert.equal(r.pastPayouts[0].amount, 2124000);
});

test('broken trusted records stop the run', () => {
  const d = dir();
  writeFileSync(join(d, 'vendors.json'), '[]');
  writeFileSync(join(d, 'purchase_orders.json'), '{"oops":1}');
  writeFileSync(join(d, 'past_payouts.json'), '[]');
  assert.throws(() => loadRecords(d), /purchase_orders/);
});

test('a PO item without a quantity, or a GST rate that is not a number, stops the run', () => {
  for (const [from, to] of [['"qty"', '"quantity"'], [/"gst_rate": *0\.18/, '"gst_rate": "18%"']] as [string | RegExp, string][]) {
    const d = dir();
    cpSync('data', d, { recursive: true });
    const path = join(d, 'purchase_orders.json');
    const text = readFileSync(path, 'utf8');
    assert.notEqual(text.replace(from, to), text);
    writeFileSync(path, text.replace(from, to));
    assert.throws(() => loadRecords(d), /trusted records/, to);
  }
});
