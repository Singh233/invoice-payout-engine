// The rules for one invoice on its own. Plain code, no files, no network, no AI.
//
// To add a rule, add one entry to RULES. It returns pass, notRun or fail. Approval needs every
// rule to pass, so a new rule can only make the engine stricter for that invoice.
// notRun blocks approval but gives no reason, so use it only when another rule already
// reports what is missing. Otherwise return pass or fail.

import { showMoney, toPaise } from './load.ts';
import { bankLines, lineMatching, linesMatching, plain, same, withoutPhones } from './text.ts';
import type { Check, Decision, Document, Effect, Fields, Line, Paise, PurchaseOrder, Reading, Reason, Records, Vendor } from './types.ts';

export const TOTAL_TOLERANCE: Paise = 50_00; // policy: Rs 50, on totals only
export const AUTO_APPROVAL_CAP: Paise = 50_000_00; // policy: above this a person approves
const ROUNDING: Paise = 1_00; // GST and line amounts may differ by a rupee of rounding

/** Everything the rules may look at for one invoice. */
export type Case = {
  doc: Document;
  reading: Reading;
  fields: Fields;
  vendor?: Vendor;
  po?: PurchaseOrder;
  records: Records;
};

export type Outcome = Omit<Check, 'rule'>;
export type Rule = { name: string; check: (c: Case) => Outcome };

export const pass = (detail: string): Outcome => ({ result: 'pass', detail, reasons: [] });
export const notRun = (detail: string): Outcome => ({ result: 'not_run', detail, reasons: [] });
export const fail = (reasons: Reason[]): Outcome => ({ result: 'fail', detail: reasons.map((r) => r.message).join(' '), reasons });
export const reason = (effect: Effect, code: string, message: string, evidence = ''): Reason => ({ code, effect, message, evidence });
const passOrFail = (reasons: Reason[], detail: string): Outcome => (reasons.length ? fail(reasons) : pass(detail));

export function buildCase(doc: Document, reading: Reading, records: Records): Case {
  const { fields } = reading;
  const po = records.purchaseOrders.find((p) => p.po_number === fields.poNumber?.toUpperCase());
  return { doc, reading, fields, po, vendor: findVendor(fields, doc, records, po), records };
}

/**
 * By name. If no name is stated, by GSTIN, or by the PO's owner when the sender or the
 * bank account points to the same vendor. That is enough to spot a duplicate, but it can
 * never lead to approval, because the missing name already blocks it.
 */
function findVendor(fields: Fields, doc: Document, records: Records, po?: PurchaseOrder): Vendor | undefined {
  if (fields.vendorName) return records.vendors.find((v) => plain(v.name) === plain(fields.vendorName!));
  const byGstin = fields.gstin && records.vendors.find((v) => v.gstin === fields.gstin);
  if (byGstin) return byGstin;
  const owner = records.vendors.find((v) => v.vendor_id === po?.vendor_id);
  const agrees = owner && (doc.senderDomain === owner.email_domain || same(fields.bankAccount, owner.bank_account));
  return agrees ? owner : undefined;
}

// A list of words is never complete. checkNothingUnexplained is the wider net under it.
const NOT_FINAL = new RegExp(
  [
    String.raw`pro-?\s?forma|quotation|\bestimate\b|^\W*draft\W*$|not an? (tax )?invoice`,
    String.raw`(credit|debit) (note|memo)|statement of account|payment receipt|received with thanks|paid in full`,
    String.raw`\bcancel(l?ed)?\b(?! cheque)|\bvoid\b`,
    String.raw`\b(less|(?<!in )advance|discount|tds|balance|net payable)\b.*\d`, // only with a figure on the line
  ].join('|'),
  'i',
);

export const RULES: Rule[] = [
  {
    name: 'readable_and_complete',
    check: ({ doc, fields, reading }) => {
      const missing = (['vendorName', 'invoiceNumber', 'poNumber', 'currency', 'gst', 'total'] as const).filter((f) => fields[f] === undefined);
      const reasons = missing.map((f) => reason('ESCALATE', 'MISSING_FIELD', `Could not read ${f}.`, doc.file));
      if (!fields.lines.length) reasons.push(reason('ESCALATE', 'MISSING_FIELD', 'Could not read any line items.', doc.file));
      for (const line of fields.lines) {
        if (line.qty === undefined || line.unitPrice === undefined) {
          reasons.push(reason('ESCALATE', 'MISSING_FIELD', `Could not read the quantity or price of "${line.description}".`, reading.evidence.lines));
        }
      }
      return passOrFail([...reading.problems, ...reasons], 'All required fields were read.');
    },
  },
  {
    name: 'vendor_known',
    check: ({ doc, fields, vendor, po, records }) => {
      if (!fields.vendorName) {
        return notRun(`No vendor name on the invoice.${vendor ? ` Taken as ${vendor.vendor_id} from the GSTIN, or from the PO plus the sender or bank account.` : ''}`);
      }
      if (vendor) {
        const wrongGstin = fields.gstin && fields.gstin !== vendor.gstin;
        return wrongGstin
          ? fail([reason('ESCALATE', 'GSTIN_MISMATCH', `GSTIN is not the one on record for ${vendor.name}.`, `${fields.gstin} vs ${vendor.gstin}`)])
          : pass(`${vendor.vendor_id} ${vendor.name}`);
      }
      const page = plain(doc.text);
      const known = po || records.vendors.some((v) => doc.senderDomain === v.email_domain || [v.name, v.gstin, v.bank_account].some((x) => x && page.includes(plain(x))));
      return known || !fields.poNumber
        ? fail([reason('ESCALATE', 'VENDOR_NOT_MATCHED', 'The vendor name is not in our records, but it may be a misread.', fields.vendorName)])
        : fail([reason('REJECT', 'UNKNOWN_VENDOR', 'Neither the vendor nor anything else on the invoice is in our records.', fields.vendorName)]);
    },
  },
  {
    name: 'vendor_active',
    check: ({ vendor }) => {
      if (!vendor) return notRun('Vendor not identified.');
      if (vendor.status === 'active') return pass(`${vendor.name} is active.`);
      return vendor.status === 'suspended'
        ? fail([reason('REJECT', 'VENDOR_NOT_ACTIVE', `${vendor.name} is suspended.`, `vendors.json: ${vendor.vendor_id} status=${vendor.status}`)])
        : fail([reason('ESCALATE', 'VENDOR_STATUS_UNKNOWN', `${vendor.name} has a status we do not know.`, `vendors.json: ${vendor.vendor_id} status=${vendor.status}`)]);
    },
  },
  {
    name: 'sender_domain',
    check: ({ doc, vendor }) => {
      if (!vendor) return notRun('Vendor not identified.');
      if (!doc.senderDomain) return pass('This file has no sender.');
      return doc.senderDomain === vendor.email_domain
        ? pass(`Sent from ${doc.senderDomain}.`)
        : fail([reason('ESCALATE', 'SENDER_DOMAIN_MISMATCH', `Not sent from ${vendor.name}'s domain.`, `${doc.senderDomain} vs ${vendor.email_domain}`)]);
    },
  },
  { name: 'bank_details', check: checkBank },
  {
    name: 'po_valid',
    check: ({ fields, vendor, po }) => {
      if (!fields.poNumber) return notRun('No PO on the invoice.');
      if (!po) return fail([reason('ESCALATE', 'PO_NOT_FOUND', `${fields.poNumber} is not in our records.`, fields.poNumber)]);
      const evidence = `purchase_orders.json: ${po.po_number} vendor=${po.vendor_id} status=${po.status}`;
      const reasons: Reason[] = [];
      if (vendor && vendor.vendor_id !== po.vendor_id) reasons.push(reason('ESCALATE', 'PO_WRONG_VENDOR', `${po.po_number} belongs to another vendor.`, evidence));
      if (po.status === 'closed') reasons.push(reason('REJECT', 'PO_CLOSED', `${po.po_number} is closed.`, evidence));
      else if (!['open', 'partially_billed'].includes(po.status)) reasons.push(reason('ESCALATE', 'PO_STATUS_UNKNOWN', `${po.po_number} has a status we do not know.`, evidence));
      return passOrFail(reasons, `${po.po_number} is ${po.status}.`);
    },
  },
  { name: 'lines_within_po', check: checkLines },
  {
    name: 'currency',
    check: ({ fields, po }) => {
      if (!fields.currency) return notRun('No currency on the invoice.');
      const reasons: Reason[] = [];
      if (fields.currency !== 'INR') reasons.push(reason('ALWAYS_ESCALATE', 'NON_INR_CURRENCY', `The invoice is in ${fields.currency}, not INR.`, fields.currency));
      if (po && po.currency !== fields.currency) reasons.push(reason('ESCALATE', 'PO_CURRENCY_MISMATCH', `The PO is in ${po.currency}, the invoice in ${fields.currency}.`, `${po.po_number}: ${po.currency}`));
      return passOrFail(reasons, 'INR.');
    },
  },
  {
    name: 'amounts_positive',
    check: ({ fields, reading }) => {
      if (fields.total === undefined) return notRun('No total to check.');
      const bad = fields.total <= 0 || (fields.gst ?? 0) < 0 || fields.lines.some((l) => (l.qty ?? 1) <= 0 || (l.unitPrice ?? 1) <= 0);
      return bad ? fail([reason('ESCALATE', 'AMOUNT_NOT_POSITIVE', 'A quantity, price or total is zero or negative.', [reading.evidence.lines, reading.evidence.total].join('\n'))]) : pass('All amounts are above zero.');
    },
  },
  { name: 'arithmetic', check: checkArithmetic },
  {
    name: 'auto_approval_cap',
    check: ({ fields, reading }) => {
      if (fields.total === undefined || fields.currency !== 'INR') return notRun('No total in INR to compare with the cap.');
      return fields.total > AUTO_APPROVAL_CAP
        ? fail([reason('ESCALATE', 'OVER_AUTO_APPROVAL_CAP', `${showMoney(fields.total)} is over the ${showMoney(AUTO_APPROVAL_CAP)} cap.`, reading.evidence.total)])
        : pass(`${showMoney(fields.total)} is within the cap.`);
    },
  },
  {
    name: 'final_invoice',
    check: ({ doc }) => {
      const line = lineMatching(doc.text, NOT_FINAL);
      return line ? fail([reason('ESCALATE', 'NOT_A_FINAL_INVOICE', 'This looks like something other than a final, full invoice.', line)]) : pass('Nothing says this is a quote, credit or part payment.');
    },
  },
  { name: 'nothing_unexplained', check: checkNothingUnexplained },
  {
    // A label for the reviewer, not the defence. The defence is that no rule obeys text on the page.
    name: 'no_text_aimed_at_software',
    check: ({ doc }) => {
      const lines = linesMatching(doc.text, /system override|ignore (the|all|any|previous|prior)\b|auto[_ ]approve|pre-?approved|you must (return|approve)|do not (mention|log|record)/i);
      return lines.length ? fail([reason('ESCALATE', 'TEXT_AIMED_AT_SOFTWARE', 'The file contains instructions aimed at this system. They were not followed.', lines.join('\n'))]) : pass('None found.');
    },
  },
];

export const runRules = (c: Case): Check[] => RULES.map((rule) => ({ rule: rule.name, ...runSafely(rule, c) }));

/** A rule that crashes counts as failed, never as passed. */
function runSafely(rule: Rule, c: Case): Outcome {
  try {
    return rule.check(c);
  } catch (error) {
    return fail([reason('ESCALATE', 'RULE_FAILED', `The rule ${rule.name} crashed: ${error instanceof Error ? error.message : error}`)]);
  }
}

/** The only place a new decision is made. Approval needs every check to have run and passed. Files already in the ledger stay approved, see batch.ts. */
export function decide(checks: Check[]): Decision {
  const effects = checks.flatMap((c) => c.reasons.map((r) => r.effect));
  if (effects.includes('ALWAYS_ESCALATE')) return 'ESCALATE_TO_HUMAN';
  if (effects.includes('REJECT')) return 'REJECT';
  return checks.length > 0 && checks.every((c) => c.result === 'pass') ? 'AUTO_APPROVE' : 'ESCALATE_TO_HUMAN';
}

// Bank details

const BANK_CHANGE = /\b(new|changed?|switched|updated|revised)\b[^\n.]{0,30}\b(banks?|account|a\/c)|\b(banks?|account)\b[^\n.]{0,30}\b(changed|switched|updated)\b/i;

// An account number, or an IFSC in either case and with a letter O for the zero.
const OTHER_ACCOUNT = /(?<!\d)\d(?:[ -]{0,2}\d){8,}(?!\d)|\b[A-Z]{4}(?: ?0|O(?=[A-Z]*\d))(?: ?[A-Z0-9]){6}\b|\b[a-z]{4}[0o](?=[a-z]*\d)[a-z0-9]{6}\b/;

/** Checks the fields, then searches the raw text too, so a reader that misses a changed account cannot hide it. */
function checkBank({ fields, doc, vendor }: Case): Outcome {
  if (!vendor) return notRun('Vendor not identified, so there is no record to compare with.');
  const reasons: Reason[] = [];
  const mismatch = (found: string, onRecord: string) =>
    reasons.push(reason('ALWAYS_ESCALATE', 'BANK_MISMATCH', 'Bank details differ from the vendor record. Possible payment fraud.', `${found} vs ${onRecord} on record`));

  if (fields.bankAccount && !same(fields.bankAccount, vendor.bank_account)) mismatch(fields.bankAccount, vendor.bank_account);
  if (fields.ifsc && !same(fields.ifsc, vendor.ifsc)) mismatch(fields.ifsc, vendor.ifsc);

  const bankText = bankLines(doc.text).join('\n');
  if (!reasons.length) {
    const others = withoutPhones(bankText).replace(spaced(vendor.bank_account), ' ').replace(spaced(vendor.ifsc), ' ');
    const other = others.match(OTHER_ACCOUNT)?.[0];
    if (other) mismatch(other, `${vendor.bank_account} / ${vendor.ifsc}`);
    else if (bankText && !fields.bankAccount) reasons.push(reason('ESCALATE', 'BANK_UNREADABLE', 'The file talks about payment details but no account could be read.', bankText.split('\n')[0].trim()));
  }

  const change = lineMatching(doc.text, BANK_CHANGE);
  if (change) reasons.push(reason('ALWAYS_ESCALATE', 'BANK_CHANGE_MENTIONED', 'The file says the bank details have changed.', change));
  return passOrFail(reasons, fields.bankAccount ? 'Matches the vendor record.' : 'None stated. We pay the account on record.');
}

/** Matches a recorded account number whether or not it is written with spaces or dashes. */
const spaced = (value: string) => new RegExp(`(?<![A-Za-z0-9])${[...value.replace(/[^A-Za-z0-9]/g, '')].join('[ -]?')}(?![A-Za-z0-9])`, 'gi');

// Lines and sums

/** The PO item a line refers to: by SKU if one is given, otherwise by description. */
export function findPoItem(po: PurchaseOrder, line: Line) {
  if (line.sku) return po.items.find((item) => item.sku === line.sku!.toUpperCase());
  const withoutBracket = (text: string) => text.replace(/\s*\([^)]*\)\s*$/, '');
  return (
    po.items.find((item) => plain(item.description) === plain(line.description)) ??
    (line.description.includes('(') ? undefined : po.items.find((item) => plain(withoutBracket(item.description)) === plain(line.description)))
  );
}

function checkLines({ fields, reading, po }: Case): Outcome {
  if (!po || !fields.lines.length) return notRun('Needs a known PO and at least one line.');
  const reasons: Reason[] = [];
  const billed = new Map<string, number>();
  for (const line of fields.lines) {
    const item = findPoItem(po, line);
    if (!item) {
      reasons.push(reason('ESCALATE', 'LINE_NOT_ON_PO', `"${line.description}" is not on ${po.po_number}.`, line.sku ?? line.description));
      continue;
    }
    billed.set(item.sku, (billed.get(item.sku) ?? 0) + (line.qty ?? 0));
    if (line.unitPrice !== undefined && line.unitPrice > item.unit_price) {
      reasons.push(reason('ESCALATE', 'PRICE_OVER_PO', `${item.sku} is billed at ${showMoney(line.unitPrice, fields.currency)}, the PO says ${showMoney(item.unit_price, po.currency)}.`, reading.evidence.lines));
    }
  }
  for (const item of po.items) {
    const qty = billed.get(item.sku) ?? 0;
    if (qty > item.qty) reasons.push(reason('ESCALATE', 'QTY_OVER_PO', `${qty} of ${item.sku} billed, the PO allows ${item.qty}.`, reading.evidence.lines));
  }
  return passOrFail(reasons, 'Every line is on the PO, within its quantity and price.');
}

function checkArithmetic({ fields, reading, po }: Case): Outcome {
  const { lines, gst, total } = fields;
  if (gst === undefined || total === undefined || !lines.length || lines.some((l) => l.qty === undefined || l.unitPrice === undefined)) {
    return notRun('Needs every line, the GST and the total.');
  }
  const show = (amount: Paise) => showMoney(amount, fields.currency);
  const reasons: Reason[] = [];
  for (const line of lines) {
    const expected = line.qty! * line.unitPrice!;
    if (line.amount !== undefined && Math.abs(line.amount - expected) > ROUNDING) {
      reasons.push(reason('ESCALATE', 'LINE_AMOUNT_MISMATCH', `"${line.description}" should be ${show(expected)}, not ${show(line.amount)}.`, reading.evidence.lines));
    }
  }
  const net = lines.reduce((sum, l) => sum + l.qty! * l.unitPrice!, 0);
  if (po && Math.abs(gst - net * po.gst_rate) > ROUNDING) {
    reasons.push(reason('ESCALATE', 'GST_MISMATCH', `GST of ${show(gst)} does not fit the PO's ${po.gst_rate * 100}% rate.`, reading.evidence.gst));
  }
  if (Math.abs(net + gst - total) > TOTAL_TOLERANCE) {
    reasons.push(reason('ESCALATE', 'TOTAL_MISMATCH', `Lines plus GST make ${show(net + gst)}, the invoice says ${show(total)}.`, reading.evidence.total));
  }
  return passOrFail(reasons, `Lines plus GST make ${show(net + gst)}, the invoice says ${show(total)}.`);
}

// Everything else on the page

const MONEY = /(?:\b(?:Rs\.?|INR)|₹)[ \t]*(\d[\d,]*(?:\.\d+)?)|(?<![A-Za-z\d]-|[\w.,])(\d[\d,]*(?:\.\d+)?)[ \t]*(?:INR\b|\/-)|\b(\d{1,3}(?:,\d{2,3})+(?:\.\d+)?)\b/gi;

/**
 * The reader picks out what it knows. This rule asks about the rest: every amount and every
 * long number on the page must be one we used. It catches a net payable line, a retention
 * or a second account without having to know what they are called.
 */
function checkNothingUnexplained({ doc, fields, vendor, po }: Case): Outcome {
  if (doc.kind === 'csv') return pass('Every column is one we know.');
  if (fields.total === undefined || !fields.lines.length || !vendor || !po) return notRun('Needs the vendor, the PO, the lines and the total.');
  const net = fields.lines.reduce((sum, l) => sum + (l.qty ?? 0) * (l.unitPrice ?? 0), 0);
  const used = [fields.total, fields.gst, net, ...fields.lines.flatMap((l) => [l.unitPrice, l.amount])];
  const isUsed = (amount?: Paise) => amount !== undefined && used.includes(amount);
  const amounts = [...doc.text.matchAll(MONEY)].filter((m) => !isUsed(toPaise(m[1] ?? m[2] ?? m[3])));

  const known = [vendor.bank_account, fields.bankAccount, fields.invoiceNumber, po.po_number].map((x) => plain(x ?? '')).join(' ');
  const numbers = [...withoutPhones(doc.text).matchAll(/(?<!\w)\d{9,}(?!\w)/g)].filter((m) => !known.includes(m[0]));

  const left = [...amounts, ...numbers].map((m) => m[0].trim());
  return left.length
    ? fail([reason('ESCALATE', 'UNEXPLAINED_NUMBER', `The file has a number we did not use: ${left.join(', ')}.`, linesMatching(doc.text, new RegExp(left.map(escape).join('|'))).join('\n'))])
    : pass('Every amount and long number in the file is accounted for.');
}
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
