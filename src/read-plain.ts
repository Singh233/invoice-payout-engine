// The default reader: plain code, offline, no AI. It looks for labels and patterns.
// It never guesses. A required value it cannot read stays empty, and a value in the header
// stated two ways is a conflict. Both send the invoice to a person.

import { toPaise } from './load.ts';
import { BANK_CHANGE, reason } from './rules.ts';
import { BROKEN_NUMBER, bankLines, lineMatching, plain, withoutPhones } from './text.ts';
import type { Document, FieldName, Fields, Line, Paise, Reading, Reason } from './types.ts';

// "Rs 23,600", "INR 65,000", "(23,600)". The end check stops "23,6OO" being read as 23,6, "18%" as 18 and "76, 700" as 76.
// Each optional part carries its own spaces. With two runs of spaces side by side, a page with wide gaps takes minutes.
const AMOUNT = String.raw`(?:(?:Rs\.?|INR|USD|EUR|GBP|[₹$€£])[ \t]*)?([-(]?\d[\d,]*(?:\.\d+)?\)?)(?![\d.,]*(?:\w|[ \t]?%|${BROKEN_NUMBER}))`;
const pattern = (source: string) => new RegExp(source.replaceAll('AMOUNT', AMOUNT), 'gi');

const TOTAL = pattern(String.raw`(?<!sub[ -]?)\b(?:grand total(?: payable)?|total(?: (?:payable|due|amount))?|amount (?:due|payable)|balance due|net payable)[ \t]*(?::[ \t]*)?AMOUNT`);
const TOTAL_AFTER_GST = pattern(String.raw`\bGST\b[^=]*=[ \t]*AMOUNT`); // "... + GST Rs 1,800 = Rs 11,800"
const GST = pattern(String.raw`\b(?:GST|IGST|Tax)\b[ \t]*(?:@[ \t]*)?(?:\(?[\d.]+[ \t]?%\)?[ \t]*)?(?::[ \t]*)?AMOUNT`);
// No other number may follow an invoice number, unless it is a date or a PO. "APX-2026 930", "APX-2026 B930" and
// "931 26-27" are refused, because "APX-2026" or "931" would look like another invoice.
const DATE = String.raw`(?:(?:\d{1,2}|\d{4})[\/.-]\d{1,2}[\/.-]\d|\d{1,2}(?:st|nd|rd|th)?[ \t-]+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec))`;
const INVOICE_NUMBER = new RegExp(
  String.raw`\bInv(?:oice)?\b\.?[ \t]*(?:(?:No\.?|Number|#)[ \t]*)?(?:[:#][ \t]*)?(?!PO-)((?:INV[ \t]+)?(?=[^\s|,;():]*\d)[A-Z0-9][^\s|,;():]*)` +
    String.raw`(?![^\s|,;()])(?![ \t]*[\/-][ \t]*\d|[ \t,(]+(?!${DATE}|PO-)(?:[A-Z]{1,4}-?)?\d)`,
  'gi',
);
const PO_NUMBER = /\bPO-[A-Z0-9-]*\d[A-Z0-9-]*/gi;
const GSTIN = /\bGSTIN\b[ \t]*(?::[ \t]*)?([0-9A-Z]{15})\b/g;
const CURRENCY = /\bCurrency[ \t]*:[ \t]*([^\s|,;()]+)|\b(INR|USD|EUR|GBP|AED|SGD|JPY|NPR|LKR|PKR|BDT|CNY|CAD|AUD|CHF)\b|\b(Rs)\b|([₹$€£])[ \t]*\d/gi;
const SYMBOLS: Record<string, string> = { RS: 'INR', INDIAN: 'INR', RUPEES: 'INR', '₹': 'INR', $: 'USD', '€': 'EUR', '£': 'GBP' };
export const toCurrency = (text: string): string => SYMBOLS[text.toUpperCase().replace('.', '')] ?? text.toUpperCase().replace(/\.$/, '');
const ACCOUNT = /(?<!\d)(?:[A-Z]{2}-)?\d(?: ?\d){8,17}(?!\d)/g;
const IFSC = /\b(?:[A-Z]{4}0[A-Z0-9]{6}|SWIFT-[A-Z0-9]+)\b/g;
const ILLEGIBLE = /\[(?:illegible|unreadable)[^\]]*\]|\?\?\?/i;

export function readPlain(doc: Document): Reading {
  const reading: Reading = { fields: { lines: [] }, evidence: {}, problems: [], reader: { type: 'plain-code', model: null } };
  if (!doc.text.trim()) {
    reading.problems.push(reason('ESCALATE', 'UNREADABLE', 'The file is empty, broken or a type we cannot read.', doc.file));
    return reading;
  }
  if (doc.kind === 'csv') return readCsv(doc, reading);

  reading.notInvoice = findNotInvoice(doc);
  if (reading.notInvoice) return reading;

  const illegible = lineMatching(doc.text, ILLEGIBLE);
  if (illegible) reading.problems.push(reason('ESCALATE', 'UNREADABLE', 'Part of the scan could not be read.', illegible));
  readText(doc, reading);
  return reading;
}

/**
 * Used for both readers, so an AI can never decide that a bill is "not an invoice".
 * Any sign of money or payment details means a person should see it.
 */
export function findNotInvoice({ kind, text }: Document): Reading['notInvoice'] {
  // A badly read bill can look like anything, so a scan or a file in an unknown encoding is never skipped.
  if (kind === 'ocr' || /[\0\uFFFD]/.test(text)) return undefined;
  const asksForMoney =
    /\b(pay|payment|release|remit)\b.*\d,\d{2,3}\b/i.test(text) ||
    /(₹|\brs\.?|\binr|\busd|[$€£])\s*[-(]?\d|\d\s*(inr|usd|rupees?)\b|\d\s*\/-|\btotal\b|\bamount (due|payable)\b|\bbalance due\b|\bupi\b/i.test(text) ||
    bankLines(text).some((line) => withoutPhones(line).match(ACCOUNT));
  if (!text.trim() || asksForMoney || BANK_CHANGE.test(text) || ILLEGIBLE.test(text)) return undefined;

  const says = lineMatching(text, /\bnot an? (tax )?invoice\b/i) ?? lineMatching(text, /delivery challan|packing slip/i);
  if (says) return { reason: 'The file says it is not an invoice, and it asks for no money.', evidence: says };
  if (/\binvoices?\b|\binv\s?#|\bbill(ed|ing)?\b|\bGST\b|\bPO-\d/i.test(text)) return undefined;
  return { reason: 'No invoice number, PO, amount, total or bank details anywhere in the file.', evidence: lineMatching(text, /^Subject:/i) ?? text.trim().split('\n')[0] };
}

type Found<T> = { value: T; line: string };

function readText(doc: Document, reading: Reading): void {
  const lines = doc.text.split('\n');
  const find = <T>(regex: RegExp, convert: (text: string) => T | undefined, within = lines): Found<T>[] =>
    within.flatMap((line) =>
      [...line.matchAll(regex)].flatMap((m) => {
        const value = convert(m.slice(1).find((group) => group !== undefined) ?? m[0]);
        return value === undefined ? [] : [{ value, line: line.trim() }];
      }),
    );
  const text = (value: string) => value.replace(/[.:]+$/, '');
  const payment = bankLines(doc.text);
  const accounts = payment.flatMap((line) => find(ACCOUNT, text, [withoutPhones(line)]).map((f) => ({ ...f, line: line.trim() })));
  const labelledTotal = find(TOTAL, toPaise);

  set(reading, 'vendorName', findVendorName(doc, lines));
  set(reading, 'gstin', find(GSTIN, text));
  set(reading, 'invoiceNumber', find(INVOICE_NUMBER, text));
  set(reading, 'poNumber', find(PO_NUMBER, (po) => po.toUpperCase()));
  set(reading, 'currency', find(CURRENCY, toCurrency));
  set(reading, 'gst', find(GST, toPaise));
  set(reading, 'total', labelledTotal.length ? labelledTotal : find(TOTAL_AFTER_GST, toPaise));
  set(reading, 'bankAccount', accounts);
  set(reading, 'ifsc', find(IFSC, text, payment));

  const items = lines.flatMap((line) => {
    const item = readLine(line.trim());
    return item ? [{ item, line: line.trim() }] : [];
  });
  reading.fields.lines = items.map((i) => i.item);
  if (items.length) reading.evidence.lines = items.map((i) => i.line).join('\n');
}

/** One value: keep it with its source line. Several different values: keep none and say so. */
function set<K extends Exclude<FieldName, 'lines'>>(reading: Reading, field: K, found: Found<NonNullable<Fields[K]>>[]): void {
  const different = [...new Map(found.map((f) => [typeof f.value === 'string' ? plain(f.value) : f.value, f])).values()];
  if (different.length === 1) {
    reading.fields[field] = found[0].value;
    reading.evidence[field] = found[0].line;
  } else if (different.length > 1) {
    const values = different.map((f) => (typeof f.value === 'number' ? f.value / 100 : f.value)).join(', ');
    reading.problems.push(reason('ESCALATE', 'CONFLICTING_VALUES', `More than one ${field}: ${values}.`, different.map((f) => f.line).join(' / ')));
  }
}

/** "Vendor: ..." if there is a label. OCR scans have none, so there it is the first line under any title. */
function findVendorName(doc: Document, lines: string[]): Found<string>[] {
  const labelled = lines.filter((line) => /^\s*(vendor|supplier)( name)?\s*:/i.test(line));
  const header = doc.kind === 'ocr' ? lines.filter((line) => line.trim() && !/^\s*(tax )?invoice\s*$/i.test(line)).slice(0, 1) : [];
  return (labelled.length ? labelled : header).flatMap((line) => {
    const value = line.replace(/^\s*(vendor|supplier)( name)?\s*:/i, '').split(/\s*(?:\||\(GSTIN|GSTIN)/i)[0].trim();
    const garbled = !value || /[^\p{L}\p{N}\s&.,'()/-]|\.\.\./u.test(value);
    return garbled ? [] : [{ value, line: line.trim() }];
  });
}

// Line items come in two shapes:
//   10 x 2-inch Industrial Ball Valve (VALVE-2IN) @ Rs 1,500 = Rs 15,000
//   BOLT-M8 | Stainless M8 Bolts (Box of 100) | Qty: 20 | Rate: Rs 800 | Amount: Rs 16,000

function readLine(line: string): Line | undefined {
  const amount = (text: string, before: string) => {
    const match = [...text.matchAll(pattern(`${before}[ \\t]*(?::[ \\t]*)?AMOUNT`))][0];
    return match && toPaise(match[1]);
  };

  const times = line.match(/^(?:[-*•]\s*|items?\s*:\s*)*(-?\d[\d,]*(?:\.\d+)?)\s*[x×]\s+(.+)$/i);
  if (times) {
    const beforeTax = times[2].split(' + ')[0];
    return makeLine(beforeTax.split(/\s+[@=]/)[0], times[1], amount(beforeTax, '@'), amount(beforeTax, '='));
  }

  if (line.includes('|') && /\bqty\b/i.test(line)) {
    const parts = line.replace(/^[-*•]\s*/, '').split('|').map((part) => part.trim());
    const qty = parts.map((p) => p.match(/^qty\s*:?\s*(-?\d[\d,.]*)/i)?.[1]).find(Boolean);
    const labels = /^(qty|rate|unit price|price|amount|sku|item|description)\b\s*:?\s*/i;
    const labelled = (name: RegExp) => parts.find((p) => name.test(p))?.replace(labels, '');
    const free = parts.filter((p) => !labels.test(p));
    const sku = labelled(/^sku\b/i) ?? (free.length > 1 ? free[0] : undefined);
    const description = labelled(/^(item|description)\b/i) ?? free.at(-1) ?? '';
    return makeLine(description, qty, amount(line, String.raw`\b(?:rate|unit price|price)`) ?? amount(line, String.raw`\bqty\s*(?::\s*)?[\d,.]+\s*x`), amount(line, String.raw`\bamount`) ?? amount(line, '='), sku);
  }
  return undefined;
}

export function makeLine(description: string, qtyText: string | undefined, rate?: Paise, amount?: Paise, sku?: string): Line {
  const qty = toQuantity(qtyText);
  const inBrackets = description.match(/\s*\(([A-Z0-9]+(?:-[A-Z0-9]+)+)\)/); // (VALVE-2IN) is a SKU, (Monthly) is not
  const perUnit = amount !== undefined && qty ? amount / qty : undefined;
  const line: Line = {
    sku: sku ?? inBrackets?.[1],
    description: (inBrackets ? description.replace(inBrackets[0], '') : description).trim(),
    qty,
    unitPrice: rate ?? (Number.isInteger(perUnit) ? perUnit : undefined),
    amount,
  };
  return Object.fromEntries(Object.entries(line).filter(([, value]) => value !== undefined)) as Line;
}

const toQuantity = (text?: string): number | undefined => {
  const value = Number(text?.replaceAll(',', '') || NaN);
  return Number.isFinite(value) ? value : undefined;
};

// CSV

const COLUMNS = { invoiceNumber: 'invoice_no', vendorName: 'vendor_name', poNumber: 'po_number', currency: 'currency', gst: 'gst_amount', total: 'grand_total', bankAccount: 'bank_account', ifsc: 'ifsc' } as const;

/** One row per line item. Everything about the invoice itself must be the same on every row. A column or a cell we do not know may matter, so it stops us. */
function readCsv(doc: Document, reading: Reading): Reading {
  const [header, ...rows] = doc.text.split('\n').filter((line) => line.trim());
  const names = splitCsv(header).map((name) => name.toLowerCase());
  const known = [...Object.values(COLUMNS), 'sku', 'description', 'qty', 'unit_price'];
  const complete = Object.values(COLUMNS).every((name) => names.includes(name));
  const nothingExtra = names.every((name, i) => known.includes(name) && names.indexOf(name) === i) && rows.every((row) => splitCsv(row).length === names.length);
  if (!rows.length || !complete || !nothingExtra) {
    reading.problems.push(reason('ESCALATE', 'UNKNOWN_LAYOUT', 'The CSV does not have exactly the columns we know.', header));
    return reading;
  }
  const table = rows.map((line) => ({ line, cell: Object.fromEntries(splitCsv(line).map((value, i) => [names[i], value])) }));

  for (const [field, column] of Object.entries(COLUMNS) as [keyof typeof COLUMNS, string][]) {
    const isMoney = field === 'gst' || field === 'total';
    const found = table.flatMap(({ line, cell }) => {
      const value = isMoney ? toPaise(cell[column] ?? '') : field === 'currency' ? toCurrency(cell[column] ?? '') : cell[column];
      if (isMoney && cell[column] && value === undefined) reading.problems.push(reason('ESCALATE', 'UNREADABLE', `Could not read ${column} on one row.`, line));
      return value === undefined || value === '' ? [] : [{ value, line }];
    });
    set(reading, field, found as Found<never>[]);
  }
  reading.fields.lines = table.map(({ cell }) => makeLine(cell.description ?? '', cell.qty, toPaise(cell.unit_price ?? ''), undefined, cell.sku || undefined));
  reading.evidence.lines = rows.join('\n');
  return reading;
}

const splitCsv = (line: string): string[] =>
  [...`,${line}`.matchAll(/,(?:"((?:[^"]|"")*)"|([^,]*))/g)].map((m) => (m[1]?.replaceAll('""', '"') ?? m[2]).trim());
