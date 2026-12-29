// Runs the steps in order: load, read, judge, save the ledger, save the decisions.

import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { judgeBatch, type Result } from './batch.ts';
import { addPayouts, loadLedger, saveJson } from './ledger.ts';
import { listIncoming, loadDocument, loadRecords, showMoney, toRupees } from './load.ts';
import { readPlain } from './read-plain.ts';
import { buildCase, reason, type Case } from './rules.ts';
import type { Document, Fields, Reader, Reading } from './types.ts';

const plainReader: Reader = { type: 'plain-code', model: null, read: readPlain };

export type Options = {
  incomingDir: string;
  recordsDir: string;
  ledgerPath: string;
  decisionsPath: string;
  reader?: Reader;
  now?: string;
};

export async function run(o: Options) {
  // If the trusted records or the ledger are broken, these throw and nothing is decided.
  const records = loadRecords(o.recordsDir);
  const ledger = loadLedger(o.ledgerPath);

  const cases: Case[] = [];
  const skipped: { doc: Document; reading: Reading }[] = [];
  for (const file of listIncoming(o.incomingDir)) {
    const doc = loadDocument(o.incomingDir, file);
    const reading = await readSafely(o.reader ?? plainReader, doc);
    if (reading.notInvoice) skipped.push({ doc, reading });
    else cases.push(buildCase(doc, reading, records));
  }

  const { results, newPayouts } = judgeBatch(cases, ledger.entries, records, o.now ?? new Date().toISOString());

  // The ledger goes first. If we crash after this line, the next run sees the payouts and adds nothing.
  const entries = addPayouts(ledger.entries, newPayouts, records.pastPayouts);
  if (ledger.isNew || newPayouts.length) saveJson(o.ledgerPath, entries);
  const report = buildReport(results, skipped);
  saveJson(o.decisionsPath, report);

  return { report, results, added: newPayouts.length, ledgerIsNew: ledger.isNew, ledgerSize: entries.length };
}

/** A reader that throws gives an empty reading, which can only escalate. */
async function readSafely({ type, model, read }: Reader, doc: Document): Promise<Reading> {
  try {
    return await read(doc);
  } catch (error) {
    const message = `The reader failed: ${error instanceof Error ? error.message : error}`;
    return { fields: { lines: [] }, evidence: {}, problems: [reason('ESCALATE', 'READER_FAILED', message, doc.file)], reader: { type, model } };
  }
}

function buildReport(results: Result[], skipped: { doc: Document; reading: Reading }[]) {
  const count = (decision: string) => results.filter((r) => r.decision === decision).length;
  const approved = results.filter((r) => r.decision === 'AUTO_APPROVE');
  return {
    summary: {
      files: results.length + skipped.length,
      decided: results.length,
      skipped: skipped.length,
      AUTO_APPROVE: count('AUTO_APPROVE'),
      ESCALATE_TO_HUMAN: count('ESCALATE_TO_HUMAN'),
      REJECT: count('REJECT'),
      approved_total_inr: toRupees(approved.reduce((sum, r) => sum + r.c.fields.total!, 0)),
    },
    decisions: results.map(({ c, checks, decision, payoutId, alreadyQueued }) => {
      const reasons = checks.flatMap((check) => check.reasons.map(({ code, effect, message, evidence }) => ({ rule: check.rule, code, effect, message, evidence })));
      return {
        file: c.doc.file,
        decision,
        reason_codes: [...new Set(reasons.map((r) => r.code))],
        reasons,
        payout_id: payoutId,
        note: alreadyQueued && reasons.length ? 'Queued by an earlier run and kept. It would not pass today.' : undefined,
        vendor_id: c.vendor?.vendor_id ?? null,
        extracted: inRupees(c.fields),
        evidence: c.reading.evidence,
        checks: checks.map(({ rule, result, detail }) => ({ rule, result, detail })),
        reader: c.reading.reader,
        sha256: c.doc.sha256,
      };
    }),
    skipped: skipped.map(({ doc, reading }) => ({ file: doc.file, status: 'NOT_AN_INVOICE', ...reading.notInvoice, reader: reading.reader, sha256: doc.sha256 })),
  };
}

const inRupees = ({ lines, gst, total, ...rest }: Fields) => ({
  ...rest,
  lines: lines.map(({ unitPrice, amount, ...line }) => ({ ...line, unitPrice: rupees(unitPrice), amount: rupees(amount) })),
  gst: rupees(gst),
  total: rupees(total),
});
const rupees = (paise?: number) => (paise === undefined ? undefined : toRupees(paise));

// Command line: npm start -- [--in <folder>] [--ledger <file>] [--ai]

async function main() {
  const { values } = parseArgs({ options: { in: { type: 'string' }, ledger: { type: 'string' }, ai: { type: 'boolean', default: false } } });
  const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
  const ledgerPath = values.ledger ? resolve(values.ledger) : join(repo, 'output/payout_ledger.json');

  const { report, results, added, ledgerIsNew, ledgerSize } = await run({
    incomingDir: values.in ? resolve(values.in) : join(repo, 'data/incoming'),
    recordsDir: join(repo, 'data'),
    ledgerPath,
    decisionsPath: join(dirname(ledgerPath), 'decisions.json'),
    reader: values.ai ? await loadAiReader() : undefined,
  });

  if (ledgerIsNew) console.log(`No ledger found, so a new one was started: ${ledgerPath}\n`);
  for (const r of results) {
    const codes = [...new Set(r.checks.flatMap((c) => c.reasons.map((x) => x.code)))];
    const note = r.alreadyQueued ? `already queued${codes.length ? `, but would not pass today: ${codes.join(', ')}` : ''}` : r.payoutId ? 'new payout' : codes.join(', ');
    console.log(`${r.decision.padEnd(18)} ${r.c.doc.file.padEnd(38)} ${note}`);
  }
  for (const s of report.skipped) console.log(`${'skipped'.padEnd(18)} ${s.file.padEnd(38)} not an invoice`);
  const { summary } = report;
  console.log(`\n${summary.files} files: ${summary.AUTO_APPROVE} approved (${showMoney(summary.approved_total_inr * 100)}), ${summary.ESCALATE_TO_HUMAN} escalated, ${summary.REJECT} rejected, ${summary.skipped} skipped.`);
  console.log(`Ledger: ${added} new payout${added === 1 ? '' : 's'}, ${ledgerSize} in all.`);
}

/** Loaded only with --ai, so the default run never touches the AI code or the network. */
async function loadAiReader(): Promise<Reader> {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('--ai needs ANTHROPIC_API_KEY. Leave out --ai to run offline.');
  return (await import('./read-ai.ts')).claudeReader();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Stopped: ${error instanceof Error ? error.message : error}\nIt is safe to run again: payouts already in the ledger are never added twice.`);
    process.exitCode = 1;
  });
}
