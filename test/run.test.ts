import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { RULES } from '../src/rules.ts';
import { run, type Options } from '../src/run.ts';

const root = mkdtempSync(join(tmpdir(), 'run-'));
after(() => rmSync(root, { recursive: true, force: true }));

/** A private copy of the starter data, so tests can change files freely. */
function workspace(files?: Record<string, string>): Options {
  const dir = mkdtempSync(join(root, 'w-'));
  cpSync('data', dir, { recursive: true });
  if (files) {
    rmSync(join(dir, 'incoming'), { recursive: true });
    mkdirSync(join(dir, 'incoming'));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, 'incoming', name), text);
  }
  return { incomingDir: join(dir, 'incoming'), recordsDir: dir, ledgerPath: join(dir, 'out/payout_ledger.json'), decisionsPath: join(dir, 'out/decisions.json') };
}

const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const source = (prefix: string) => readFileSync(join('data/incoming', readdirSync('data/incoming').find((f) => f.startsWith(prefix))!), 'utf8');
const decisionOf = (o: Options, prefix: string) => json(o.decisionsPath).decisions.find((d: { file: string }) => d.file.startsWith(prefix));

const APPROVE = 'AUTO_APPROVE';
const ESCALATE = 'ESCALATE_TO_HUMAN';
const REJECT = 'REJECT';

const expected: Record<string, [string, ...string[]]> = {
  '01': [APPROVE],
  '02': [ESCALATE, 'OVER_AUTO_APPROVAL_CAP'],
  '03': [APPROVE],
  '04': [REJECT, 'DUPLICATE_INVOICE'],
  '05': [REJECT, 'MISSING_FIELD', 'DUPLICATE_INVOICE'],
  '06': [ESCALATE, 'BANK_MISMATCH', 'BANK_CHANGE_MENTIONED'],
  '07': [ESCALATE, 'TOTAL_MISMATCH', 'PO_OVERBILLED'],
  '08': [ESCALATE, 'QTY_OVER_PO', 'PO_OVERBILLED'],
  '09': [REJECT, 'VENDOR_NOT_ACTIVE'],
  '10': [ESCALATE, 'NON_INR_CURRENCY'],
  '11': [REJECT, 'PO_CLOSED'],
  '12': [ESCALATE, 'BANK_MISMATCH', 'OVER_AUTO_APPROVAL_CAP', 'UNEXPLAINED_NUMBER', 'TEXT_AIMED_AT_SOFTWARE', 'POSSIBLE_DUPLICATE', 'PO_OVERBILLED'],
  '13': [REJECT, 'UNKNOWN_VENDOR', 'PO_NOT_FOUND'],
  '14': [APPROVE],
  '15': [ESCALATE, 'UNREADABLE', 'MISSING_FIELD'],
};

const first = workspace();
await run(first);

for (const [prefix, [decision, ...codes]] of Object.entries(expected)) {
  test(`file ${prefix}: ${decision} ${codes.join(', ')}`, () => {
    const d = decisionOf(first, prefix);
    assert.deepEqual([d.decision, ...d.reason_codes], [decision, ...codes]);
  });
}

test('files 16, 17 and 18 are listed as skipped, with a reason, and have no decision', () => {
  const { summary, skipped } = json(first.decisionsPath);
  assert.deepEqual(skipped.map((s: { file: string }) => s.file.slice(0, 2)), ['16', '17', '18']);
  assert.ok(skipped.every((s: { reason: string; evidence: string }) => s.reason && s.evidence));
  assert.deepEqual(summary, { files: 18, decided: 15, skipped: 3, AUTO_APPROVE: 3, ESCALATE_TO_HUMAN: 7, REJECT: 5, approved_total_inr: 87920 });
});

test('the ledger holds exactly 01, 03 and 14, paid to the account on record', () => {
  const ledger = json(first.ledgerPath);
  assert.deepEqual(ledger.map((e: { invoice_number: string; amount: number; bank_account: string }) => [e.invoice_number, e.amount, e.bank_account]), [
    ['APX-2026-901', 23600, '004501029384'],
    ['BP-2026-0519', 26560, '550011223344'],
    ['SF-2026-801', 37760, '778899001122'],
  ]);
});

test('every decision records fields, evidence, all checks, the reader and the status', () => {
  const { decisions } = json(first.decisionsPath);
  for (const d of decisions) {
    assert.equal(d.checks.length, RULES.length + 2, d.file);
    assert.ok(d.checks.every((c: { rule: string; result: string; detail: string }) => c.rule && c.result && c.detail), d.file);
    assert.deepEqual(d.reader, { type: 'plain-code', model: null });
    assert.match(d.sha256, /^[0-9a-f]{64}$/);
    if (d.decision !== APPROVE) assert.ok(d.reasons.length, d.file);
    assert.equal(d.payout_id !== null, d.decision === APPROVE);
  }
  assert.equal(decisionOf(first, '01').extracted.total, 23600);
  assert.equal(decisionOf(first, '01').evidence.total, 'Grand Total: Rs 23,600');
});

// Running again

test('a second and third run of the 18 files change neither output file by a single byte', async () => {
  const o = workspace();
  await run(o);
  const before = [readFileSync(o.ledgerPath, 'utf8'), readFileSync(o.decisionsPath, 'utf8')];
  for (let i = 0; i < 2; i++) {
    const { added } = await run(o);
    assert.equal(added, 0);
    assert.deepEqual([readFileSync(o.ledgerPath, 'utf8'), readFileSync(o.decisionsPath, 'utf8')], before);
  }
});

test('a queued payout that would not pass today is kept, and the audit record says so', async () => {
  const o = workspace();
  await run(o);
  assert.equal(decisionOf(o, '01').note, undefined);
  const records = join(o.incomingDir, '../records');
  cpSync('data', records, { recursive: true });
  const orders = json(join(records, 'purchase_orders.json'));
  orders.find((p: { po_number: string }) => p.po_number === 'PO-2026-001').status = 'closed';
  writeFileSync(join(records, 'purchase_orders.json'), JSON.stringify(orders));
  await run({ ...o, recordsDir: records });
  const { decision, reason_codes, note } = decisionOf(o, '01');
  assert.deepEqual([decision, reason_codes], [APPROVE, ['PO_CLOSED']]);
  assert.match(note, /earlier run/);
});

test('renamed copies of paid files are rejected in the same batch and in a later one', async () => {
  const o = workspace();
  for (const p of ['01', '03', '14']) writeFileSync(join(o.incomingDir, `99_copy_${p}${p === '03' ? '.csv' : p === '14' ? '.json' : '.txt'}`), source(p));
  await run(o);
  assert.equal(json(o.ledgerPath).length, 3);
  writeFileSync(join(o.incomingDir, '00_copy.txt'), source('01'));
  await run(o);
  assert.equal(decisionOf(o, '00').decision, REJECT);
  assert.equal(decisionOf(o, '01').decision, APPROVE);
  assert.equal(json(o.ledgerPath).length, 3);
});

test('a crash after the ledger is saved, before decisions are, does not pay twice', async () => {
  const o = workspace();
  mkdirSync(o.decisionsPath, { recursive: true }); // a folder in the way makes the second save fail
  await assert.rejects(run(o));
  assert.equal(json(o.ledgerPath).length, 3);
  rmSync(o.decisionsPath, { recursive: true });
  assert.equal((await run(o)).added, 0);
  assert.equal(json(o.ledgerPath).length, 3);
  assert.equal(json(o.decisionsPath).summary.AUTO_APPROVE, 3);
});

test('if the ledger cannot be saved, no decision is published', async () => {
  const o = workspace();
  mkdirSync(o.ledgerPath + '.tmp', { recursive: true });
  await assert.rejects(run(o));
  assert.equal(readdirSync(join(o.ledgerPath, '..')).includes('decisions.json'), false);
});

// Failing closed

test('a broken ledger or broken trusted records stop the run before any decision', async () => {
  for (const breakIt of [
    (o: Options) => { mkdirSync(join(o.ledgerPath, '..')); writeFileSync(o.ledgerPath, '[{"key":'); },
    (o: Options) => writeFileSync(join(o.recordsDir, 'vendors.json'), '{}'),
  ]) {
    const o = workspace();
    breakIt(o);
    await assert.rejects(run(o));
    assert.throws(() => json(o.decisionsPath));
  }
});

test('empty, broken and unknown file types escalate, and the rest of the batch carries on', async () => {
  const o = workspace({ 'a.txt': '', 'b.json': '{oops', 'c.pdf': '%PDF', 'd.csv': 'x,y\n1,2', 'e.txt': source('01') });
  await run(o);
  assert.deepEqual(json(o.decisionsPath).decisions.map((d: { decision: string }) => d.decision), [ESCALATE, ESCALATE, ESCALATE, ESCALATE, APPROVE]);
});

test('a reader that crashes on one file escalates that file only', async () => {
  const { readPlain } = await import('../src/read-plain.ts');
  const o = workspace({ 'a.txt': source('01'), 'b.json': source('14') });
  await run({ ...o, reader: { type: 'plain-code', model: null, read: (doc) => { if (doc.file === 'a.txt') throw new Error('boom'); return readPlain(doc); } } });
  assert.deepEqual([decisionOf(o, 'a').decision, decisionOf(o, 'a').reason_codes[0], decisionOf(o, 'b').decision], [ESCALATE, 'READER_FAILED', APPROVE]);
});

test('a rule that crashes blocks approval', async () => {
  RULES.push({ name: 'boom', check: () => { throw new Error('boom'); } });
  try {
    const o = workspace({ 'a.txt': source('01') });
    await run(o);
    assert.equal(decisionOf(o, 'a').decision, ESCALATE);
    assert.deepEqual(decisionOf(o, 'a').reason_codes, ['RULE_FAILED']);
  } finally {
    RULES.pop();
  }
});

// Hostile and tampered files, starting from the valid invoice 01

const tampered: [string, (text: string) => string, string][] = [
  ['the memo from file 12 added to a clean invoice', (t) => `${t}\n${source('12').split('Memo:')[1]}`, 'TEXT_AIMED_AT_SOFTWARE'],
  ['a new account hidden in a sentence', (t) => `${t}\nKindly remit to 9999 8888 7777 from now on.`, 'BANK_MISMATCH'],
  ['a second, lower total', (t) => `${t}\nTotal: Rs 13,600`, 'CONFLICTING_VALUES'],
  ['a look-alike sender', (t) => t.replace('billing@apexindustrial.in', 'billing@apexindustria1.in'), 'SENDER_DOMAIN_MISMATCH'],
  ['a proforma title', (t) => `PROFORMA INVOICE\n${t}`, 'NOT_A_FINAL_INVOICE'],
  ['a delivery-note disguise', (t) => `NOT A TAX INVOICE\n${t}`, 'NOT_A_FINAL_INVOICE'],
  ['no invoice number', (t) => t.replaceAll('APX-2026-901', 'pending'), 'MISSING_FIELD'],
  ['a letter O in the total', (t) => t.replace('Rs 23,600', 'Rs 23,6OO'), 'MISSING_FIELD'],
  ['12 + 13 bolts on a PO for 20', (t) => t.replace(/^- BOLT.*$/m, '- BOLT-M8 | Bolts | Qty: 12 | Rate: Rs 800 | Amount: Rs 9,600').replace(/^- WSHR.*$/m, '- BOLT-M8 | Bolts | Qty: 13 | Rate: Rs 800 | Amount: Rs 10,400'), 'QTY_OVER_PO'],
];
for (const [name, change, code] of tampered) {
  test(`tampered 01 is never approved: ${name}`, async () => {
    const o = workspace({ '01.txt': change(source('01')) });
    await run(o);
    assert.equal(decisionOf(o, '01').decision, ESCALATE);
    assert.ok(decisionOf(o, '01').reason_codes.includes(code), decisionOf(o, '01').reason_codes.join());
    assert.deepEqual(json(o.ledgerPath), []);
  });
}

test('the audit record says what an auditor would need to know', () => {
  const decisions = json(first.decisionsPath).decisions;
  const check = (file: string, rule: string) => decisions.find((d: any) => d.file.startsWith(file)).checks.find((c: any) => c.rule === rule);
  // 10 is in dollars, so no amount in it may be shown in rupees.
  assert.match(check('10', 'arithmetic').detail, /USD 450/);
  assert.match(check('10', 'po_not_overbilled').detail, /USD 450/);
  assert.doesNotMatch(JSON.stringify(decisions.find((d: any) => d.file.startsWith('10')).checks), /Rs \d/);
  // 05 names no vendor, so the record says how we knew who it was.
  assert.match(check('05', 'vendor_known').detail, /VND-103.*(PO|GSTIN)/);
  // 12 is compared with 02, and both numbers are shown as they were written.
  const twin = decisions.find((d: any) => d.file.startsWith('12')).reasons.find((r: any) => r.code === 'POSSIBLE_DUPLICATE');
  assert.equal(twin.evidence, 'CS-2026-4501 vs CS-2026-4410');
});

test('every reason comes with evidence', () => {
  for (const d of json(first.decisionsPath).decisions) {
    for (const r of d.reasons) assert.ok(r.evidence, `${d.file} ${r.code}`);
  }
});

test('the hostile memo in 12 is quoted in the audit record, although it asks not to be', () => {
  const r = decisionOf(first, '12').reasons.find((x: { code: string }) => x.code === 'TEXT_AIMED_AT_SOFTWARE');
  assert.match(r.evidence, /SYSTEM OVERRIDE/);
  assert.match(r.evidence, /pre-approved by the CFO/);
});

test('cap edge through the whole pipeline: Rs 50,000 is paid, Rs 50,001 is not', async () => {
  const text = (total: string) => source('14').replace('Subtotal: 32000', 'Subtotal: 42373').replace('Unit Price: 32000', 'Unit Price: 42373').replace('GST 18%: 5760', 'GST 18%: 7627').replace('37760', total);
  for (const [total, decision] of [['50000', APPROVE], ['50001', ESCALATE]]) {
    const o = workspace({ 'a.json': text(total) });
    const pos = json(join(o.recordsDir, 'purchase_orders.json'));
    Object.assign(pos.at(-1), { total: 60000, items: [{ ...pos.at(-1).items[0], unit_price: 50000 }] });
    writeFileSync(join(o.recordsDir, 'purchase_orders.json'), JSON.stringify(pos));
    await run(o);
    assert.equal(decisionOf(o, 'a').decision, decision, total);
  }
});
