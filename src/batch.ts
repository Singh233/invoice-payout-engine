// The rules that need more than one invoice: duplicates, and how much of a PO is used up.
// Plain code. It remembers past payouts, the ledger, and every earlier file in this batch.

import { invoiceKey } from './ledger.ts';
import { showMoney, toRupees } from './load.ts';
import { decide, fail, findPoItem, notRun, pass, reason, runRules, TOTAL_TOLERANCE, type Case, type Outcome } from './rules.ts';
import { same } from './text.ts';
import type { Check, Decision, LedgerEntry, Paise, Reason, Records } from './types.ts';

export type Result = { c: Case; checks: Check[]; decision: Decision; payoutId: string | null; alreadyQueued: boolean };

/** An invoice we already know about, wherever we saw it. */
type Seen = {
  key: string;
  number?: string; // as written on the invoice
  source: string; // what to show a person: a file name or a payout id
  sha256?: string;
  vendorId?: string;
  poNumber?: string;
  total?: Paise;
  bank?: string;
  lines: { sku: string; qty: number }[];
  usesPo: boolean; // paid, approved, or waiting for a person
};
type Copy = Seen & { clean: boolean }; // clean: it passes every rule on its own

export function judgeBatch(cases: Case[], ledger: LedgerEntry[], records: Records, now: string): { results: Result[]; newPayouts: LedgerEntry[] } {
  const bankOf = (vendorId: string) => records.vendors.find((v) => v.vendor_id === vendorId)?.bank_account;
  const seen: Seen[] = [
    ...records.pastPayouts.map((p) => ({
      key: invoiceKey(p.vendor_id, p.invoice_number), number: p.invoice_number, source: `past payout ${p.payout_id}`, vendorId: p.vendor_id,
      poNumber: p.po_number, total: p.amount, bank: bankOf(p.vendor_id), lines: [], usesPo: true,
    })),
    ...ledger.map((e) => ({
      key: e.key, number: e.invoice_number, source: e.source_file, sha256: e.source_sha256, vendorId: e.vendor_id,
      poNumber: e.po_number, total: Math.round(e.amount * 100), bank: e.bank_account, lines: e.lines, usesPo: true,
    })),
  ];

  const ownChecks = new Map(cases.map((c) => [c, runRules(c)]));
  const isClean = (c: Case) => ownChecks.get(c)!.every((check) => check.result === 'pass');

  // Copies of one invoice in this batch. If they disagree, or one of them needs a person, none is paid, so file order cannot pick.
  const copiesOf = (c: Case, key?: string): Copy[] =>
    cases
      .filter((x) => x !== c && key && keyOf(x) === key && !isQueued(x))
      .map((x) => ({ ...remember(x, key, 'ESCALATE_TO_HUMAN'), clean: isClean(x) }));

  // Files that already have a payout go first and stay approved. Then files with a problem of their own, then copies that
  // disagree, because both hold their share of the PO. Then the rest. Within each group it is file order.
  const isQueued = (c: Case) => ledger.some((e) => e.source_file === c.doc.file && e.source_sha256 === c.doc.sha256 && e.key === keyOf(c));
  const fresh = cases.filter((c) => !isQueued(c));
  const rank = (c: Case) => (!isClean(c) ? 0 : copiesOf(c, keyOf(c)).some((copy) => !copy.clean || !isExact(c, copy)) ? 1 : 2);
  const order = [...cases.filter(isQueued), ...fresh.sort((a, b) => rank(a) - rank(b))];

  const judged = new Map<Case, Result>();
  const newPayouts: LedgerEntry[] = [];
  for (const c of order) {
    const key = keyOf(c);
    const alreadyQueued = isQueued(c);
    const others = alreadyQueued ? seen.filter((s) => s.key !== key) : seen;
    const checks: Check[] = [
      ...ownChecks.get(c)!,
      { rule: 'not_a_duplicate', ...checkDuplicate(c, key, others, alreadyQueued ? [] : copiesOf(c, key)) },
      { rule: 'po_not_overbilled', ...checkPoUse(c, key, seen) },
    ];
    const decision = alreadyQueued ? 'AUTO_APPROVE' : decide(checks);

    if (!alreadyQueued) {
      if (decision === 'AUTO_APPROVE') newPayouts.push(payoutFor(c, key!, now));
      seen.push(remember(c, key, decision));
    }
    judged.set(c, { c, checks, decision, alreadyQueued, payoutId: decision === 'AUTO_APPROVE' ? payoutId(key!) : null });
  }
  return { results: cases.map((c) => judged.get(c)!), newPayouts };
}

/** If the vendor's name could not be matched, the PO or the sender still says whose invoice this may be. That can hold a good copy, never pay this one. */
const keyOf = ({ doc, fields, vendor, po, records }: Case) => {
  const owner = vendor?.vendor_id ?? po?.vendor_id ?? records.vendors.find((v) => v.email_domain === doc.senderDomain)?.vendor_id;
  return owner && fields.invoiceNumber ? invoiceKey(owner, fields.invoiceNumber) : undefined;
};
const payoutId = (key: string) => `PAY-${key.replace(':', '-')}`;

const isExact = ({ fields, vendor, po }: Case, s: Seen) =>
  fields.total !== undefined && s.total === fields.total && !!po && s.poNumber === po.po_number && same(s.bank, fields.bankAccount ?? vendor?.bank_account);

/** "931", "INV 931" and "APX-2026-931-R1" are alike. "A-1" and "A-10" are not. */
const parts = (number = '') => `-${(number.toUpperCase().match(/[A-Z]+|\d+/g) ?? []).join('-')}-`;
const alike = (a?: string, b?: string) => parts(a).includes(parts(b)) || parts(b).includes(parts(a));

function checkDuplicate(c: Case, key: string | undefined, seen: Seen[], copies: Copy[]): Outcome {
  const { doc, fields, vendor, po } = c;
  const sameFile = seen.find((s) => s.sha256 === doc.sha256 && s.key !== (key ?? `file:${doc.sha256}`));
  if (sameFile) return fail([reason('ALWAYS_ESCALATE', 'SAME_FILE_READ_DIFFERENTLY', 'This exact file was already seen, and read differently.', `${sameFile.key} from ${sameFile.source}`)]);
  if (!key || !vendor) return notRun('Needs a vendor and an invoice number.');

  const repeats = seen.filter((s) => s.key === key);
  const problem = copies.find((s) => !isExact(c, s) || !s.clean);
  const exact = repeats.find((s) => isExact(c, s) && s.source !== problem?.source);
  if (exact) return fail([reason('REJECT', 'DUPLICATE_INVOICE', `Same invoice as ${exact.source}.`, `${fields.invoiceNumber}, ${showMoney(fields.total!)}, ${po!.po_number}`)]);
  const changed = repeats[0] ?? problem;
  if (changed) return fail([reason('ALWAYS_ESCALATE', 'REPEAT_WITH_CHANGES', `Same invoice number as ${changed.source}, but the amount, PO or bank account differs, or that copy has a problem of its own.`, fields.invoiceNumber)]);

  const near = (a?: Paise, b?: Paise) => a !== undefined && b !== undefined && Math.abs(a - b) <= TOTAL_TOLERANCE;
  const twin = seen.find((s) => s.vendorId === vendor.vendor_id && po && s.poNumber === po.po_number && (near(s.total, fields.total) || alike(s.number, fields.invoiceNumber)));
  return twin
    ? fail([reason('ESCALATE', 'POSSIBLE_DUPLICATE', `Same vendor and PO as ${twin.source}, with the same total or a very similar invoice number.`, `${fields.invoiceNumber} vs ${twin.number ?? 'no number'}`)])
    : pass('No other file or payout has this invoice number.');
}

/** This invoice plus everything already paid, approved or waiting on the same PO must fit the PO. */
function checkPoUse({ fields, po }: Case, key: string | undefined, seen: Seen[]): Outcome {
  if (!po || fields.total === undefined || fields.currency !== po.currency) return notRun('Needs a known PO and a total in its currency.');
  const others = new Map<string, Seen>(); // by key, so one invoice seen twice counts once, at its larger amount
  for (const s of seen) {
    if (s.usesPo && s.poNumber === po.po_number && s.key !== key && (s.total ?? 0) > (others.get(s.key)?.total ?? -1)) others.set(s.key, s);
  }
  const used = [...others.values()];

  const show = (amount: Paise) => showMoney(amount, po.currency);
  const reasons: Reason[] = [];
  const evidence = used.length ? `Also on ${po.po_number}: ${used.map((s) => s.source).join(', ')}` : po.po_number;
  const billed = used.reduce((sum, s) => sum + (s.total ?? 0), 0);
  if (billed + fields.total > po.total + TOTAL_TOLERANCE) {
    reasons.push(reason('ESCALATE', 'PO_OVERBILLED', `${show(fields.total)}${billed ? ` plus ${show(billed)} already paid or waiting` : ''} is over the PO total of ${show(po.total)}.`, evidence));
  } else if (used.length) {
    const mine = poLines({ fields, po });
    for (const item of po.items) {
      const qty = [...mine, ...used.flatMap((s) => s.lines)].filter((l) => l.sku === item.sku).reduce((sum, l) => sum + l.qty, 0);
      if (qty > item.qty) reasons.push(reason('ESCALATE', 'PO_OVERBILLED', `${qty} of ${item.sku} billed in all, the PO allows ${item.qty}.`, evidence));
    }
  }
  return reasons.length ? fail(reasons) : pass(`Fits within ${po.po_number} (${show(po.total)}).`);
}

const poLines = ({ fields, po }: Pick<Case, 'fields' | 'po'>) =>
  po ? fields.lines.flatMap((line) => findPoItem(po, line)?.sku ? [{ sku: findPoItem(po, line)!.sku, qty: line.qty ?? 0 }] : []) : [];

const remember = (c: Case, key: string | undefined, decision: Decision): Seen => ({
  key: key ?? `file:${c.doc.sha256}`,
  number: c.fields.invoiceNumber,
  source: c.doc.file,
  sha256: c.doc.sha256,
  vendorId: c.vendor?.vendor_id,
  poNumber: c.po?.po_number,
  total: c.fields.total,
  bank: c.fields.bankAccount ?? c.vendor?.bank_account,
  lines: poLines(c),
  usesPo: decision !== 'REJECT',
});

/** The account always comes from the vendor record, never from the invoice. */
const payoutFor = (c: Case, key: string, now: string): LedgerEntry => ({
  key,
  payout_id: payoutId(key),
  vendor_id: c.vendor!.vendor_id,
  vendor_name: c.vendor!.name,
  invoice_number: c.fields.invoiceNumber!,
  po_number: c.po!.po_number,
  amount: toRupees(c.fields.total!),
  currency: c.fields.currency!,
  bank_account: c.vendor!.bank_account,
  ifsc: c.vendor!.ifsc,
  lines: poLines(c),
  source_file: c.doc.file,
  source_sha256: c.doc.sha256,
  status: 'QUEUED',
  queued_at: now,
});
