# Invoice payout engine

Reads messy vendor invoices, checks them against trusted ERP records, and decides for each one: `AUTO_APPROVE`, `ESCALATE_TO_HUMAN` or `REJECT`. Approved invoices go into a payout ledger that never pays the same invoice twice, however often you run it.

The plan and the reasoning are in [product-spec.md](product-spec.md).

## Run it

You need Node 20 or later. No API key and no network once installed.

```bash
npm ci
npm start     # process data/incoming
npm test      # type check and all tests
```

The repo already holds the output of a real run, so your first `npm start` says "0 new payouts". That is the point: the three payouts are already in the ledger. To start from an empty ledger, point it somewhere else:

```bash
npm start -- --ledger /tmp/try/payout_ledger.json
```

| Option | What it does |
|---|---|
| `--in <folder>` | Read invoices from another folder |
| `--ledger <file>` | Use another ledger. `decisions.json` is written next to it |
| `--ai` | Let Claude read the emails and scans too. Plain code still reads them, and any difference goes to a person. Needs `ANTHROPIC_API_KEY` |

To test edits or a new rule, use a fresh ledger. A paid file stays approved as long as it is unchanged, with a note if it would not pass today. If you edit it, it counts as a repeat of the paid invoice.

## Result on the 18 files

| Decision | Files |
|---|---|
| `AUTO_APPROVE` | 01, 03, 14 (Rs 87,920 in total) |
| `ESCALATE_TO_HUMAN` | 02, 06, 07, 08, 10, 12, 15 |
| `REJECT` | 04, 05, 09, 11, 13 |
| Skipped, not an invoice | 16, 17, 18 |

- [`output/decisions.json`](output/decisions.json): for every invoice, the fields, the source text they came from, every check, the reasons with evidence, the reader or model used, and the decision. For skipped files, the reason and a line from the file.
- [`output/payout_ledger.json`](output/payout_ledger.json): the queued payouts.

## How the code is laid out

| File | Job |
|---|---|
| `src/run.ts` | Command line. Runs the steps in order |
| `src/load.ts` | Files and trusted records in, typed data out |
| `src/read-plain.ts` | Default reader: labels and patterns, offline |
| `src/read-ai.ts` | Optional reader: Claude copies the fields, code checks them |
| `src/rules.ts` | The rules for one invoice, and the one function that decides |
| `src/batch.ts` | Rules across invoices: duplicates and PO limits |
| `src/ledger.ts` | The payout ledger |
| `src/text.ts`, `src/types.ts` | Small helpers and shared shapes |
| `test/attacks.test.ts` | The sample files with bad edits, and a few made-up ones. The first version got 70 of the 76 wrong |
| `test/random.test.ts` | Random batches against one ledger, to look for double payments |

To add a rule, add one entry to `RULES` in `src/rules.ts`. A new payout needs every rule to pass, so a new rule can only make the engine stricter for that invoice.

## How it was built

Built with Claude Code. I made the decisions listed in the spec, and Claude Code wrote the code and tests. The spec says how the code was checked and what is still weak.
