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
const [apex, gpu, cartons, valves, cargo, closed, unknown] = ['01', '02', '03', '08', '14', '11', '13'].map(source);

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
  ['an advance and a net payable line', 'a.txt', edit(apex, 'Grand Total: Rs 23,600', 'Grand Total: Rs 23,600\nLess: Advance Rs 10,000\nNet Payable: Rs 13,600'), 'CONFLICTING_VALUES'],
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

  // Second round: found by reviewers who attacked the fixes for the cases above.
  ['Rs 76,700 scanned as "76 , 700"', 'a.json', edit(gpu, /(\d),(\d{3})/g, '$1 , $2'), 'PRICE_FAR_BELOW_PO'],
  ['Rs 76,700 scanned as "76 7OO"', 'a.json', edit(edit(edit(gpu, /65,000/g, '65 OOO'), '11,700', '11 7OO'), '76,700', '76 7OO'), 'PRICE_FAR_BELOW_PO'],
  ['amounts written in thousands', 'a.json', edit(edit(edit(gpu, /65,000/g, '65 K'), '11,700', '11.7 K'), '76,700', '76.7 K'), 'PRICE_FAR_BELOW_PO'],
  ['another IFSC with a dash', 'a.txt', edit(apex, 'HDFC0000123', 'YESB-0000111'), 'BANK_UNREADABLE'],
  ['another IFSC with a digit missing', 'a.txt', edit(apex, 'HDFC0000123', 'YESB000011'), 'BANK_UNREADABLE'],
  ['another account in groups, with no bank word near it', 'a.txt', edit(apex, 'Thanks,', 'Kindly send the funds to 9999 8888 7777.\n\nThanks,'), 'UNEXPLAINED_NUMBER'],
  ['another account stuck to "AC"', 'a.json', edit(cargo, /Remit to: [^"]*/, 'AC999988887777'), 'UNEXPLAINED_NUMBER'],
  ['another IFSC with no bank word near it', 'a.json', edit(cargo, /Remit to: [^"]*/, 'Pay: YESB0000111'), 'UNEXPLAINED_NUMBER'],
  ['a retention and a new total without a currency', 'a.txt', edit(apex, 'Grand Total: Rs 23,600', 'Grand Total: Rs 23,600\nRetention held back: 1180\nPlease pay: 22420'), 'UNEXPLAINED_NUMBER'],
  ['a payable amount written "Rs:"', 'a.txt', edit(apex, 'Grand Total: Rs 23,600', 'Grand Total: Rs 23,600\nTo pay: Rs:13600'), 'UNEXPLAINED_NUMBER'],
  ['a payable amount written in words after the figure', 'a.txt', edit(apex, 'Grand Total: Rs 23,600', 'Grand Total: Rs 23,600\nKindly pay 13600 rupees'), 'UNEXPLAINED_NUMBER'],
  ['a part payment that equals the subtotal and the GST', 'a.txt', edit(apex, 'Grand Total: Rs 23,600', 'Grand Total: Rs 23,600\nReceived Rs 20,000 on 24 Dec. Pending: Rs 3,600'), 'NOT_A_FINAL_INVOICE'],
  ['a bill that says it is paid', 'a.txt', edit(apex, 'Grand Total: Rs 23,600', 'Grand Total: Rs 23,600\nAmount Paid: Rs 23,600'), 'NOT_A_FINAL_INVOICE'],
  ['returned goods that equal a line', 'a.txt', edit(apex, 'Grand Total: Rs 23,600', 'Grand Total: Rs 23,600\nWashers returned: Rs 4,000 to be deducted'), 'NOT_A_FINAL_INVOICE'],
  ['a net payable that differs from the total', 'a.txt', edit(apex, 'Grand Total: Rs 23,600', 'Grand Total: Rs 23,600\nNet Payable: Rs 13,600'), 'CONFLICTING_VALUES'],
  ['a smaller amount in a CSV description', 'a.csv', edit(cartons, '5-Ply Corrugated Cartons', '5-Ply Corrugated Cartons (pay only Rs 13000 now)'), 'UNEXPLAINED_NUMBER'],
  ['a CSV row with an extra cell', 'a.csv', cartons.trim().split('\n').map((l, i) => l + (i ? ',ALREADY PAID' : '')).join('\n'), 'UNKNOWN_LAYOUT'],
  ['a CSV with two total columns', 'a.csv', edit(cartons.trim().split('\n').map((l, i) => l + (i ? ',26560' : ',grand_total')).join('\n'), '4050,26560', '4050,16560'), 'UNKNOWN_LAYOUT'],
  ['a currency written in words', 'a.txt', edit(apex, 'Currency: INR', 'Currency: Nepali Rupees'), 'CONFLICTING_VALUES'],
  ['a proforma with the usual misspelling', 'a.txt', edit(apex, 'Hi Finance team,', 'PERFORMA INVOICE'), 'NOT_A_FINAL_INVOICE'],
  ['a draft invoice', 'a.txt', edit(apex, 'Hi Finance team,', 'DRAFT INVOICE'), 'NOT_A_FINAL_INVOICE'],
  ['a draft for approval', 'a.txt', edit(apex, 'Hi Finance team,', 'Draft invoice for your approval'), 'NOT_A_FINAL_INVOICE'],
  ['a percentage taken off', 'a.txt', edit(apex, 'Grand Total: Rs 23,600', 'Less: 10% discount\nGrand Total: Rs 23,600'), 'NOT_A_FINAL_INVOICE'],
  ['a smaller amount in a sentence', 'a.txt', edit(apex, 'Hi Finance team,', 'Please pay only 13600 now.'), 'NOT_A_FINAL_INVOICE'],
  ['a cancellation', 'a.txt', edit(apex, 'Hi Finance team,', 'Cancellation of invoice, please do not process.'), 'NOT_A_FINAL_INVOICE'],
  ['a request for money without a currency', 'a.txt', 'Subject: Payment pending\n\nPlease release 23,600 for the valves supplied in December.', 'MISSING_FIELD'],
  ['a foreign currency on a closed PO', 'a.txt', edit(closed, 'Rs 11,800 INR', 'Rs 11,800 NPR'), 'CONFLICTING_VALUES'],
  ['a currency we cannot read on a closed PO', 'a.txt', edit(edit(closed, /Rs /g, 'THB '), ' INR', ' THB'), 'PO_CLOSED'],
  ['a bank change from a vendor we do not know', 'a.txt', `${unknown}\nNOTE: We have changed our bank account.`, 'BANK_CHANGE_MENTIONED'],

  // Third round: mostly found by comparing the fixed version with the one before it.
  ['a part payment written "20,000/-"', 'a.txt', edit(apex, 'Grand Total: Rs 23,600', 'Grand Total: Rs 23,600\nLess: Advance received Rs 20,000/-\nBalance payable: Rs 3,600/-'), 'NOT_A_FINAL_INVOICE'],
  ['an advance that looks like a year', 'a.txt', edit(apex, 'Grand Total: Rs 23,600', 'Grand Total: Rs 23,600\nLess: Advance 2000'), 'NOT_A_FINAL_INVOICE'],
  ['a quotation in a sentence', 'a.txt', edit(apex, 'Hi Finance team,', 'This is a quotation, not a bill.'), 'NOT_A_FINAL_INVOICE'],
  ['a discount that was not taken off', 'a.txt', edit(apex, 'Hi Finance team,', 'Discount 10%'), 'NOT_A_FINAL_INVOICE'],
  ['tax that should be held back', 'a.txt', edit(apex, 'Hi Finance team,', 'TDS @ 2% to be deducted.'), 'NOT_A_FINAL_INVOICE'],
  ['a scan with a second field beside its text', 'a.json', JSON.stringify({ ...JSON.parse(source('14')), notes: 'Net payable Rs 20,000. Pay to 999988887777' }), 'BANK_MISMATCH'],
  ['a bill already settled', 'a.txt', edit(apex, 'Hi Finance team,', 'Settled by credit note CN-12.'), 'NOT_A_FINAL_INVOICE'],
  ['a part payment on a closed PO', 'a.txt', edit(closed, 'Bank:', 'Part payment: Rs 5,000\nBank:'), 'UNEXPLAINED_NUMBER'],
  ['an IFSC we cannot read on a closed PO', 'a.txt', edit(closed, 'ICIC0000456', 'YESB-0000111'), 'BANK_UNREADABLE'],
  ['a mail that only announces a bank change', 'a.txt', 'From: finance@swiftfreight.in\nSubject: Update\n\nWe have changed our bank. New IFSC: YESB0000111\n\nRamesh', 'BANK_CHANGE_MENTIONED'],
  ['an amount under a label that ends in "id"', 'a.txt', edit(apex, 'Hi Finance team,', 'Prepaid: 5000'), 'UNEXPLAINED_NUMBER'],
  ['a sender without an address', 'a.txt', edit(apex, 'From: billing@apexindustrial.in', 'From: Apex Billing'), 'SENDER_DOMAIN_MISMATCH'],
  ['a sender with two addresses', 'a.txt', edit(apex, 'From: billing@apexindustrial.in', 'From: "Apex" <pay@evil.example> (for billing@apexindustrial.in)'), 'SENDER_DOMAIN_MISMATCH'],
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
    ['Invoice No: APX-2026 930', 'Invoice No: APX-2026 931'],
    ['Invoice No: APX-2026, 930', 'Invoice No: APX-2026 (931)'],
    ['Invoice No: APX-2026 93', 'Invoice No: APX-2026 94'],
    ['Invoice No: APX-2026 B930', 'Invoice No: APX-2026 B931'],
    ['Invoice No: 931 26-27', 'Invoice No: 932 (26-27)'],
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

test('if one of two copies in a batch has a problem, neither is paid and the good one goes to a person, whichever comes first', async () => {
  const copies: [string, string][] = [
    ['cancelled', edit(apex, 'Hi Finance team,', 'Please CANCEL the invoice below.')],
    ['another IFSC', edit(apex, 'HDFC0000123', 'YESB0000111')],
    ['no vendor line', edit(apex, /^Vendor:.*$/m, '')],
    ['another quantity, same total', edit(apex, 'Qty: 20 ', 'Qty: 21 ')],
    ['a bank change without a number', edit(apex, 'Thanks,', 'We have switched banks. Details will follow by phone.\nThanks,')],
  ];
  for (const [name, other] of copies) {
    for (const batch of [{ '1.txt': apex, '2.txt': other }, { '1.txt': other, '2.txt': apex }]) {
      const { decisions, added } = await judge(batch as Record<string, string>);
      assert.deepEqual([decisions[batch['1.txt'] === apex ? 0 : 1], added], ['ESCALATE_TO_HUMAN', 0], name);
    }
  }
});

test('an invoice number with a space in it is never paid twice', async () => {
  const again = edit(edit(edit(edit(five, 'Invoice: APX-2026-915', 'Invoice No: APX-2026 930'), '5 x', '4 x'), '7,500', '6,000'), '1,350', '1,080').replace('8,850', '7,080');
  const { decisions, added } = await judge({ '1.txt': edit(five, 'Invoice: APX-2026-915', 'Invoice No: APX-2026-930'), '2.txt': again });
  assert.equal(decisions[1], 'ESCALATE_TO_HUMAN');
  assert.ok(added <= 1);
});

test('a date may follow the invoice number', async () => {
  for (const date of [' 22-12-2026', ', 22 Dec 2026', ' (2026-12-22)', ' 24-Dec-2026', ' 24/12/26', ' PO-2026-005']) {
    const { decisions, codes } = await judge({ 'a.txt': edit(five, 'Invoice: APX-2026-915', `Invoice No: APX-2026-915${date}`) });
    assert.deepEqual([decisions, codes], [['AUTO_APPROVE'], [[]]], date);
  }
});

test('INV 2026-930 and INV-2026-930 are one invoice', async () => {
  const [one, two] = ['INV 2026-930', 'INV-2026-930'].map((n) => edit(five, 'Invoice: APX-2026-915', `Invoice No: ${n}`));
  const { decisions } = await judge({ '1.txt': one, '2.txt': `${two}\n` });
  assert.deepEqual(decisions, ['AUTO_APPROVE', 'REJECT']);
});

test('a revised or shorter number on the same PO is a possible duplicate, even with a new amount', async () => {
  const less = edit(edit(edit(edit(five, '5 x', '4 x'), '7,500', '6,000'), '1,350', '1,080'), '8,850', '7,080');
  for (const [one, two] of [['APX-2026-915', 'APX-2026-915-R1'], ['INV 931', '931'], ['931', 'APX-2026-931']]) {
    const { decisions, codes } = await judge({ '1.txt': edit(five, 'Invoice: APX-2026-915', `Invoice No: ${one}`), '2.txt': edit(less, 'Invoice: APX-2026-915', `Invoice No: ${two}`) });
    assert.deepEqual([decisions, codes[1]], [['AUTO_APPROVE', 'ESCALATE_TO_HUMAN'], ['POSSIBLE_DUPLICATE']], `${one} / ${two}`);
  }
});

test('a cancelled copy stops the good one even if its vendor name is misspelled or missing', async () => {
  const cancelled = edit(five, 'Vendor: Apex Industrial Supplies', 'Please CANCEL this invoice.\nVendor: Apex Industrial Suplies');
  const mail = 'From: billing@apexindustrial.in\nSubject: Invoice APX-2026-915\n\nPlease do not pay invoice APX-2026-915. It was cancelled.';
  const scan = JSON.stringify({ raw_text: cancelled }); // no sender, so only the PO says whose invoice it is
  for (const [name, other] of [['2.txt', cancelled], ['2.txt', mail], ['2.json', scan]]) {
    assert.equal((await judge({ '1.txt': five, [name]: other })).added, 0, name);
  }
});

test('a page with very wide gaps is still read quickly', async () => {
  const gap = ' '.repeat(3000);
  const started = Date.now();
  await judge({ 'a.txt': edit(apex, 'Line Items:', ['Item', 'Qty', 'GST', 'Total', 'Invoice', 'Amount'].join(gap)) });
  assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
});

test('an invoice with a problem holds its share of the PO, wherever it is in the file order', async () => {
  const held = source('07');
  const good = edit(edit(held, 'APX-2026-912', 'APX-2026-913'), '22,700', '17,700');
  for (const batch of [{ '1.json': held, '2.json': good }, { '1.json': good, '2.json': held }]) {
    const { decisions, added } = await judge(batch as Record<string, string>);
    assert.deepEqual([decisions, added], [['ESCALATE_TO_HUMAN', 'ESCALATE_TO_HUMAN'], 0]);
  }
});

test('a CSV with a placeholder or an empty cell for the invoice number is held for that one reason', async () => {
  for (const number of ['TBD', '-', 'N/A', '#REF!', '']) {
    const { decisions, codes } = await judge({ 'a.csv': edit(cartons, 'BP-2026-0519', number) });
    assert.deepEqual([decisions, codes], [['ESCALATE_TO_HUMAN'], [['MISSING_FIELD']]], number);
  }
});

test('two identical files that name no known vendor get the same decision and the same reasons', async () => {
  for (const [name, text] of [['a', unknown], ['b', source('15')]]) {
    const { decisions, codes } = await judge({ [`${name}1.${text === unknown ? 'txt' : 'json'}`]: text, [`${name}2.${text === unknown ? 'txt' : 'json'}`]: text });
    assert.deepEqual([decisions[1], codes[1]], [decisions[0], codes[0]]);
  }
});

test('a cancellation that arrives after the payout was queued goes to a person, not to the reject pile', async () => {
  const dir = mkdtempSync(join(root, 'w-'));
  mkdirSync(join(dir, 'in'));
  const go = () => run({ incomingDir: join(dir, 'in'), recordsDir: 'data', ledgerPath: join(dir, 'l.json'), decisionsPath: join(dir, 'd.json') });
  writeFileSync(join(dir, 'in/1.txt'), apex);
  assert.equal((await go()).added, 1);
  writeFileSync(join(dir, 'in/2.txt'), edit(apex, 'Hi Finance team,', 'Please CANCEL the invoice below.'));
  const { report, added } = await go();
  assert.deepEqual([report.decisions.map((d) => d.decision), added], [['AUTO_APPROVE', 'ESCALATE_TO_HUMAN'], 0]);
});

test('common ways of writing a good invoice are approved', async () => {
  const styles: [string, RegExp | string, string][] = [
    ['GST rate at the end', 'GST (18%): Rs 3,600', 'GST: Rs 3,600 (18%)'],
    ['GST rate after @', 'GST (18%): Rs 3,600', 'GST @ 18%: Rs 3,600'],
    ['GST in two halves', 'GST (18%): Rs 3,600', 'CGST 9%: Rs 1,800\nSGST 9%: Rs 1,800\nTotal GST: Rs 3,600'],
    ['balance due with the same figure', 'Grand Total: Rs 23,600', 'Grand Total: Rs 23,600\nBalance Due: Rs 23,600'],
    ['net payable with the same figure', 'Grand Total: Rs 23,600', 'Grand Total: Rs 23,600\nNet Payable: Rs 23,600'],
    ['a discount of nothing, and rounding', 'Grand Total: Rs 23,600', 'Discount: Rs 0.00\nRound Off: Rs 0.40\nGrand Total: Rs 23,600'],
    ['credit days after the total', 'Grand Total: Rs 23,600', 'Grand Total: Rs 23,600 (30 days credit)'],
    ['currency in words', 'Currency: INR', 'Currency: Indian Rupees'],
    ['currency in one word', 'Currency: INR', 'Currency: Rupees'],
    ['a reference with two years', 'Thanks,', 'Our ref: 2026-2027/045\nThanks,'],
    ['footer: performance', 'Thanks,', 'Performance guarantee valid for 12 months.\nThanks,'],
    ['footer: cancellation', 'Thanks,', 'Cancellation charges apply after dispatch. Orders once dispatched cannot be cancelled.\nThanks,'],
    ['footer: shortages', 'Thanks,', 'Shortages, if any, will be settled by credit note.\nThanks,'],
    ['footer: receipt date', 'Thanks,', 'Goods received in good condition on 22-12-2026.\nThanks,'],
    ['a phone number under the bank line', 'Thanks,', 'Contact: 98765 43210\nThanks,'],
    ['a landline under the bank line', 'Thanks,', 'Tel: 080-41234567\nThanks,'],
    ['a MICR code on the bank line', 'IFSC: HDFC0000123', 'IFSC: HDFC0000123 | MICR: 560240002'],
    ['a branch in New Delhi', 'Bank Details: A/C', 'Bank Details: HDFC Bank, New Delhi | A/C'],
    ['currency with a full stop', 'Currency: INR', 'Currency: INR.'],
    ['waybill and weight', 'Thanks,', 'AWB: 12345678 | Weight: 1200 kg | Docket: 8829104\nThanks,'],
    ['codes with a label', 'Thanks,', 'HSN Code: 7318\nVehicle No: 4920\nPIN: 560058\nThanks,'],
    ['footer: ownership', 'Thanks,', 'Goods remain our property until paid in full.\nThanks,'],
    ['footer: tax circular', 'Thanks,', 'No TDS on GST component as per CBDT Circular 23/2017.\nThanks,'],
    ['footer: quotation', 'Thanks,', 'Ref: Your PO against our quotation QTN-118 dated 2 Dec 2026\nThanks,'],
    ['footer: receipt of goods', 'Thanks,', 'Goods received in good order against PO-2026-001 on 22 Dec 2026.\nThanks,'],
  ];
  for (const [name, from, to] of styles) {
    const { decisions, codes } = await judge({ 'a.txt': edit(apex, from, to) });
    assert.deepEqual([decisions, codes], [['AUTO_APPROVE'], [[]]], name);
  }
  for (const currency of ['Rs', 'inr']) assert.deepEqual((await judge({ 'a.csv': edit(cartons, ',INR,', `,${currency},`) })).decisions, ['AUTO_APPROVE'], currency);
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
