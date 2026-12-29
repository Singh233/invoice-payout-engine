// The payout ledger: the memory of what has been queued for payment.
// This is the last gate. Even if a rule above it is wrong, a key or a source file that is
// already in here, or an invoice in past_payouts.json, cannot be added again.

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LedgerEntry, PastPayout } from './types.ts';

/** Vendor id + invoice number with only letters and digits, so BP/2026/0519 equals bp-2026-0519. */
export const invoiceKey = (vendorId: string, invoiceNumber: string): string =>
  `${vendorId}:${invoiceNumber.normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '')}`;

export function loadLedger(path: string): { entries: LedgerEntry[]; isNew: boolean } {
  if (!existsSync(path)) return { entries: [], isNew: true };
  let entries: LedgerEntry[];
  try {
    entries = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`The payout ledger ${path} is not valid JSON. Stopping: without it we cannot know what was already paid.`);
  }
  const valid =
    Array.isArray(entries) &&
    entries.every((e) => e?.key && e.vendor_id && e.invoice_number && e.po_number && e.source_file && e.source_sha256 && Number.isFinite(e.amount) && Array.isArray(e.lines));
  if (!valid) throw new Error(`The payout ledger ${path} has missing fields. Stopping.`);
  return { entries: addPayouts([], entries, []), isNew: false };
}

export function addPayouts(ledger: LedgerEntry[], added: LedgerEntry[], past: PastPayout[]): LedgerEntry[] {
  const result = [...ledger];
  for (const entry of added) {
    const paid = past.find((p) => invoiceKey(p.vendor_id, p.invoice_number) === entry.key);
    if (paid) throw new Error(`${entry.key} was already paid as ${paid.payout_id}`);
    if (entry.currency !== 'INR') throw new Error(`${entry.key} is in ${entry.currency}, and the ledger holds rupees only`);
    const clash = result.find((e) => e.key === entry.key || e.source_sha256 === entry.source_sha256);
    if (clash) throw new Error(`${entry.key} (${entry.source_file}) is already in the payout ledger as ${clash.payout_id}`);
    result.push(entry);
  }
  return result;
}

/** All or nothing: write a temporary file, then swap it in with one rename. */
export function saveJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  const handle = openSync(temporary, 'w');
  try {
    writeFileSync(handle, `${JSON.stringify(data, null, 2)}\n`);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  renameSync(temporary, path);
}
