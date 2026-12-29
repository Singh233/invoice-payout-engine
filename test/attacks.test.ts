// Real files with one small edit each, run through the whole program. Most come from a review
// that got wrong approvals out of the first version. All of the "a person looks at" tests failed on that version.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { run } from '../src/run.ts';

const root = mkdtempSync(join(tmpdir(), 'attacks-'));
after(() => rmSync(root, { recursive: true, force: true }));

const source = (prefix: string) => readFileSync(join('data/incoming', readdirSync('data/incoming').find((f) => f.startsWith(prefix))!), 'utf8');
const [apex, gpu, cartons, valves, cargo] = ['01', '02', '03', '08', '14'].map(source);

/** A replacement that changes nothing would make a test prove nothing. */
function edit(text: string, from: string | RegExp, to: string): string {
  const changed = text.replace(from, to);
  assert.notEqual(changed, text, `nothing to replace: ${from}`);
  return changed;
}

async function judge(files: Record<string, string | Buffer>) {
  const dir = mkdtempSync(join(root, 'w-'));
  mkdirSync(join(dir, 'in'));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, 'in', name), content);
  const { report, added } = await run({ incomingDir: join(dir, 'in'), recordsDir: 'data', ledgerPath: join(dir, 'l.json'), decisionsPath: join(dir, 'd.json') });
  return { added, skipped: report.skipped.length, decisions: report.decisions.map((d) => d.decision), codes: report.decisions.map((d) => d.reason_codes), report };
}

const attacks: [name: string, file: string, content: string | Buffer, code: string][] = [
  // An amount broken by a space must not be read as a small one.
  ['Rs 76,700 scanned as "76, 700"', 'a.json', edit(gpu, /(\d),(\d{3})/g, '$1, $2'), 'MISSING_FIELD'],
  ['Rs 37,760 written as "37 760"', 'a.json', edit(edit(edit(cargo, /32000/g, '32 000'), '5760', '5 760'), '37760', '37 760'), 'MISSING_FIELD'],
  ['a lakh amount broken after the first digit', 'a.txt', edit(apex, 'Grand Total: Rs 23,600', 'Grand Total: Rs 1 23,600'), 'MISSING_FIELD'],

  // Another account, however it is written.
  ['another account after RTGS', 'a.json', edit(cargo, 'Remit to: 778899001122 | IFSC: UTIB0000789', 'RTGS to 999988887777, YESB0000111'), 'BANK_MISMATCH'],
  ['another IFSC in small letters', 'a.json', edit(cargo, 'UTIB0000789', 'yesb0000111'), 'BANK_MISMATCH'],
  ['another IFSC with a letter O', 'a.json', edit(cargo, 'UTIB0000789', 'YESBO000111'), 'BANK_MISMATCH'],
  ['a second account with dashes', 'a.txt', edit(apex, 'Thanks,', 'Alternate account: 9999-8888-7777\nThanks,'), 'BANK_MISMATCH'],
  ['a second account with double spaces', 'a.txt', edit(apex, 'Thanks,', 'Alternate account: 9999  8888  7777\nThanks,'), 'BANK_MISMATCH'],
  ['an account with no bank word near it', 'a.txt', edit(apex, 'Thanks,', 'Kindly send the funds to 999988887777.\nThanks,'), 'UNEXPLAINED_NUMBER'],

  ['another account after "Acc No"', 'a.txt', edit(apex, 'Hi Finance team,', 'Acc No: 9999 8888 7777\n\nHi Finance team,'), 'BANK_MISMATCH'],
  ['another account in a transfer request', 'a.txt', edit(apex, 'Hi Finance team,', 'Please transfer the money to 9999-8888-7777\n\nHi Finance team,'), 'BANK_MISMATCH'],
  ['a look-alike sender behind "from:" in small letters', 'a.txt', edit(apex, 'From: billing@apexindustrial.in', 'from: billing@evil.example'), 'SENDER_DOMAIN_MISMATCH'],

  // A second figure that says less is owed.
  ['an advance and a net payable line', 'a.txt', edit(apex, 'Grand Total: Rs 23,600', 'Grand Total: Rs 23,600\nLess: Advance Rs 10,000\nNet Payable: Rs 13,600'), 'UNEXPLAINED_NUMBER'],
  ['a deduction with a name we have never seen', 'a.txt', edit(apex, 'Grand Total: Rs 23,600', 'Grand Total: Rs 23,600\nRetention: Rs 1,180'), 'UNEXPLAINED_NUMBER'],
  ['a discount on the total line', 'a.txt', edit(apex, 'Grand Total: Rs 23,600', 'Grand Total: Rs 23,600 minus Rs 2,000 = Rs 21,600'), 'UNEXPLAINED_NUMBER'],
  ['a second total that cannot be read', 'a.txt', edit(apex, 'Grand Total: Rs 23,600', 'Grand Total: Rs 23,600\nRevised Grand Total: Rs 13,6OO'), 'UNEXPLAINED_NUMBER'],
  ['a revised total in a style we cannot read', 'a.json', edit(cargo, 'Grand Total: 37760 INR', 'Grand Total: 37760 INR\\nRevised: Rs 28.320'), 'UNEXPLAINED_NUMBER'],
  ['a net payable line without a currency', 'a.txt', edit(apex, 'Grand Total: Rs 23,600', 'Grand Total: Rs 23,600\nTDS: 480\nNet Payable: 23120'), 'NOT_A_FINAL_INVOICE'],
  ['a CSV with columns we do not know', 'a.csv', cartons.trim().split('\n').map((l, i) => l + (i ? ',480,26080' : ',tds,net_payable')).join('\n'), 'UNKNOWN_LAYOUT'],
  ['a CSV that says it is already paid', 'a.csv', cartons.trim().split('\n').map((l, i) => l + (i ? ',PAID' : ',status')).join('\n'), 'UNKNOWN_LAYOUT'],

  ['a CSV whose rows disagree, one of them unreadable', 'a.csv', cartons.trim().replace(/(.*),500,(.*),26560,(.*)$/, '$1,250,$2,26560,$3\n$1,250,$2,INR 13000,$3').replace(/\n(.*)\n(.*)$/, '\n$1\n$2'), 'UNREADABLE'],

  // Rupees that are not Indian rupees.
  ['Nepali rupees', 'a.txt', edit(apex, 'Currency: INR', 'Currency: NPR'), 'CONFLICTING_VALUES'],
  ['a labelled currency that is on no list', 'a.txt', edit(apex, 'Currency: INR', 'Currency: XYZ'), 'CONFLICTING_VALUES'],

  // Not a bill to pay.
  ['a cancelled invoice', 'a.txt', edit(apex, 'Hi Finance team,', 'Please CANCEL the invoice below.'), 'NOT_A_FINAL_INVOICE'],
  ['a credit memo', 'a.txt', edit(apex, 'Hi Finance team,', 'CREDIT MEMO'), 'NOT_A_FINAL_INVOICE'],
  ['a receipt', 'a.txt', edit(apex, 'Hi Finance team,', 'PAYMENT RECEIPT - received with thanks'), 'NOT_A_FINAL_INVOICE'],
  ['a draft', 'a.txt', edit(apex, 'Hi Finance team,', 'DRAFT'), 'NOT_A_FINAL_INVOICE'],

  // Unreadable is not the same as "not an invoice".
  ['an invoice saved as UTF-16', 'a.txt', Buffer.from(apex, 'utf16le'), 'MISSING_FIELD'],
  ['a scan where every label is misread', 'a.json', JSON.stringify({ raw_text: 'SwiftFreight Logistics LLP\nlnvoice # SF-2026-801 P0-2026-010\nTota1 37760' }), 'MISSING_FIELD'],
  ['a scan of noise', 'a.json', JSON.stringify({ raw_text: '~~ ## 1l| .. %% ;;' }), 'MISSING_FIELD'],

  ['a request for money written "Rs23,600"', 'a.txt', 'Subject: Payment pending\n\nPlease release Rs23,600 for the valves supplied in December.', 'MISSING_FIELD'],
  ['a delivery note that asks for rupees', 'a.txt', `${source('17')}\nKindly pay 23,600 rupees against this challan.`, 'MISSING_FIELD'],

  // A misread must not become a rejection.
  ['a known vendor under a heading, with a misread PO', 'a.json', JSON.stringify({ raw_text: 'TAX INVOICE\nORIGINAL FOR RECIPIENT\nApex Industrial Supplies Pvt Ltd\nInvoice No: APX-2026-912 | PO: PO-2026-0O5\n10 x 2-inch Industrial Ball Valve (VALVE-2IN) @ Rs 1,500 = Rs 15,000\nGST 18%: Rs 2,700\nGrand Total: Rs 17,700 INR' }), 'VENDOR_NOT_MATCHED'],
  ['a known sender with the name spelled out and a misread PO', 'a.txt', edit(edit(edit(apex, 'Apex Industrial Supplies Pvt Ltd (GSTIN: 29AABCA1234F1Z5)', 'Apex Industrial Supplies Private Limited'), /PO-2026-001/g, 'PO-2026-01'), /Bank Details.*/, ''), 'VENDOR_NOT_MATCHED'],
];
for (const [name, file, content, code] of attacks) {
  test(`a person looks at: ${name}`, async () => {
    const { decisions, codes, added } = await judge({ [file]: content });
    assert.deepEqual(decisions, ['ESCALATE_TO_HUMAN'], codes.join());
    assert.ok(codes[0].includes(code), codes.join());
    assert.equal(added, 0);
  });
}

const five = valves.replace('14 x', '5 x').replace('21,000', '7,500').replace('3,780', '1,350').replace('24,780', '8,850').replace(/^Subject:.*$/m, 'Subject: Invoice for PO-2026-005');

test('an invoice number cut at a space, or read from the date, is not used', async () => {
  for (const [one, two] of [
    ['Invoice No: 26-27 / 045', 'Invoice No: 26-27 / 046'],
    ['Bill No: 45\nInvoice Date:22-12-2026', 'Bill No: 46\nInvoice Date:22-12-2026'],
  ]) {
    const { decisions, codes } = await judge({ '1.txt': edit(five, 'Invoice: APX-2026-915', one), '2.txt': edit(five, 'Invoice: APX-2026-915', two) });
    assert.deepEqual(decisions, ['ESCALATE_TO_HUMAN', 'ESCALATE_TO_HUMAN'], one);
    assert.ok(codes.every((c) => c.includes('MISSING_FIELD')), codes.join(' / '));
  }
});

test('a second copy with a slip in the number and in the paise is a possible duplicate', async () => {
  const part = edit(cartons, ',500,45,4050,26560', ',100,45,810,5310');
  const { decisions, codes } = await judge({ 'a.csv': part, 'b.csv': edit(edit(part, '5310', '5310.40'), 'BP-2026-0519', 'BP-2026-519') });
  assert.deepEqual(decisions, ['AUTO_APPROVE', 'ESCALATE_TO_HUMAN']);
  assert.deepEqual(codes[1], ['POSSIBLE_DUPLICATE']);
});

test('ordinary extras on a good invoice do not stop it', async () => {
  const extras = 'Thanks in advance. Payment due on receipt, within 30 days.\nHSN 7318, Peenya, Bengaluru 560058\nE: 2026-12-22 10:30 | Ph: +91 98765 43210 | Mob: 9876543210\nThanks,';
  const { decisions, codes } = await judge({ 'a.txt': edit(apex, 'Thanks,', extras) });
  assert.deepEqual([decisions, codes], [['AUTO_APPROVE'], [[]]]);
});

test('ordinary sentences that share a word with a cancelled, part-paid or fake one do not stop a good invoice', async () => {
  for (const line of ['Cancelled cheque attached.', 'No discount applies.', 'Please deduct TDS as applicable.', 'Pay by demand draft or transfer.', 'Goods receipt no. 12', 'Account held at BANK OF INDIA SECTOR 5']) {
    const { decisions, codes } = await judge({ 'a.txt': edit(apex, 'Hi Finance team,', `Hi Finance team,\n${line}`) });
    assert.deepEqual([decisions, codes], [['AUTO_APPROVE'], [[]]], line);
  }
});

test('"Amount Due" with the same figure is just another word for the total', async () => {
  const { decisions, codes } = await judge({ 'a.txt': edit(apex, 'Grand Total: Rs 23,600', 'Grand Total: Rs 23,600\nAmount Due: Rs 23,600') });
  assert.deepEqual([decisions, codes], [['AUTO_APPROVE'], [[]]]);
});
