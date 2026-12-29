// Reads files from disk into typed data. Nothing here makes a decision.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { Document, Paise, PastPayout, PurchaseOrder, Records, Vendor } from './types.ts';

/** "1,23,600.50" -> 12360050 paise. Anything that is not a clean amount, such as "23,60", -> undefined. */
export function toPaise(text: string): Paise | undefined {
  const match = text.trim().match(/^(\(|-)?\s*(\d+|\d{1,3}(?:,\d{2,3})*,\d{3})(?:\.(\d{1,2}))?\s*(\))?$/);
  if (!match) return undefined;
  const [, open, whole, decimals = '', close] = match;
  if ((open === '(') !== (close === ')')) return undefined;
  const paise = Number(whole.replaceAll(',', '')) * 100 + Number(decimals.padEnd(2, '0'));
  return open ? -paise : paise;
}

export const toRupees = (paise: Paise): number => paise / 100;

export const showMoney = (paise: Paise, currency = 'INR'): string =>
  `${currency === 'INR' ? 'Rs' : currency} ${toRupees(paise).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

export const listIncoming = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true })
    .filter((f) => f.isFile() && !f.name.startsWith('.'))
    .map((f) => f.name)
    .sort();

export function loadDocument(dir: string, file: string): Document {
  const bytes = readFileSync(join(dir, file));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const raw = bytes.toString('utf8').replaceAll('\r\n', '\n');

  switch (extname(file).toLowerCase()) {
    case '.txt':
      return { file, sha256, kind: 'email', text: raw, senderDomain: senderDomain(raw) };
    case '.csv':
      return { file, sha256, kind: 'csv', text: raw };
    case '.json':
      return { file, sha256, kind: 'ocr', text: ocrText(raw) };
    default:
      return { file, sha256, kind: 'unsupported', text: '' };
  }
}

/** The From line must name one domain. With none, or with two, there is a sender but we cannot tell who it is. */
function senderDomain(raw: string): string | undefined {
  const from = raw.match(/^From\s*:(.*)/im)?.[1];
  if (from === undefined) return undefined;
  const domains = new Set([...from.matchAll(/@([\w.-]+)/g)].map((m) => m[1].toLowerCase()));
  return domains.size === 1 ? [...domains][0] : 'unreadable';
}

/** Broken OCR output becomes empty text, which the reader treats as unreadable. A field we do not know is added to the text, so the rules see it. */
function ocrText(raw: string): string {
  try {
    const { raw_text: text, source, filename, ...unknown } = JSON.parse(raw);
    return typeof text === 'string' ? [text, ...Object.entries(unknown).map(([name, value]) => `${name}: ${JSON.stringify(value)}`)].join('\n') : '';
  } catch {
    return '';
  }
}

/** The trusted ERP records. If any of them is broken we stop: no record, no decision. */
export function loadRecords(dir: string): Records {
  return {
    vendors: loadList<Vendor>(dir, 'vendors.json', ['vendor_id', 'name', 'status', 'bank_account', 'ifsc', 'email_domain']),
    purchaseOrders: loadList<PurchaseOrder>(dir, 'purchase_orders.json', [
      'po_number', 'vendor_id', 'status', 'currency', 'gst_rate', 'items', 'total',
    ]).map((po) => ({
      ...po,
      gst_rate: number(po.gst_rate),
      total: rupeesToPaise(po.total),
      items: po.items.map((item) => ({ ...item, qty: number(item.qty), unit_price: rupeesToPaise(item.unit_price) })),
    })),
    pastPayouts: loadList<PastPayout>(dir, 'past_payouts.json', ['payout_id', 'vendor_id', 'invoice_number', 'po_number', 'amount']).map(
      (p) => ({ ...p, amount: rupeesToPaise(p.amount) }),
    ),
  };
}

const rupeesToPaise = (rupees: number): Paise => Math.round(number(rupees) * 100);

/** A missing number would make every comparison with it false, and a limit that is never exceeded is no limit. */
function number(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`Not a number in the trusted records: ${value}`);
  return value;
}

function loadList<T>(dir: string, name: string, required: string[]): T[] {
  const list: unknown = JSON.parse(readFileSync(join(dir, name), 'utf8'));
  const valid = Array.isArray(list) && list.every((row) => row && typeof row === 'object' && required.every((key) => row[key] != null));
  if (!valid) throw new Error(`${name} is not a list with ${required.join(', ')} in every row`);
  return list as T[];
}
