# Product spec

## 1. The plan

**Goal.** Pay clean invoices without a person. Stop everything else, and say why. A wrong payment is much worse than a delay, so when in doubt a person looks.

**Steps**

1. **Read.** Turn each file into fields: vendor, invoice number, PO, lines, GST, total, bank details. Keep the source text for each one.
2. **Check each invoice alone.** Vendor, bank details, PO, lines, arithmetic, currency, cap, and whether it is a final invoice at all. Also: every amount and account-like number on the page must be one we used.
3. **Check it against the others.** Duplicates, and how much of the PO is already used.
4. **Decide.** One function, `decide()`. It approves only if every check ran and passed. "Could not check" is never a pass. A file that already has a payout stays approved, with a note if it would not pass today.
5. **Save.** The ledger first, then the decisions.

**Decisions I made where the brief left room**

| Question | My answer | Why |
|---|---|---|
| Reject or escalate? | Reject when nothing can be owed: vendor suspended, PO closed, already paid, vendor and PO both unknown. Escalate when part of it may be owed | In 08 the buyer may owe for 10 of the 14 valves. 07 is a scan, so 22,700 may be a misread 17,700 |
| Which wins, if both apply? | A bank change, a currency that is foreign or unreadable, a cancelled or part-paid bill, and an amount we cannot explain always go to a person | The brief says the first two must escalate. A plain reject would hide possible fraud, or a vendor asking us not to pay |
| Files that are not invoices (16, 17, 18) | Listed as skipped, with the reason | Finance should not have to read newsletters, but nothing should disappear. Anything that asks for money, or cannot be read, is escalated instead |
| What makes two invoices the same? | Vendor id plus invoice number, letters and digits only | `BP/2026/0519` and `BP-2026-0519` are one invoice. The same number with a new amount, PO or bank account goes to a person. If two copies in one batch disagree, or one has a problem of its own, neither is paid |
| One PO billed twice (02 and 12) | Count what is paid, approved or waiting for a person | Otherwise we could pay one while someone is still deciding on the other |

**Never paying twice.** Three layers. The duplicate check rejects a repeat. A bill under a new number goes to a person if its total or its number is nearly the same as another on that PO, or if it takes the PO over its limit. And the ledger refuses a key or a source file it already holds, or an invoice in `past_payouts.json`, even if a rule above it is wrong. The ledger is written to a temporary file and swapped in, so a crash cannot leave half a ledger. It is saved before the decisions, so a crash between the two pays nothing twice.

**Where the money goes.** Always to the account in `vendors.json`, never to one on an invoice.

## 2. The line between AI and code

**AI may copy text. Code does everything else.**

| The model (only with `--ai`) | Plain code |
|---|---|
| Copies fields out of emails and scans, each with a quote. A CSV already has named columns, so it is never sent | Checks each value is really in the file, as a whole word or number |
| | Reads the same file itself, and stops if it found something different or something the model left out, line items included |
| | Decides whether a file is an invoice |
| | Runs every rule, makes every decision, writes the ledger |

**Why.** Reading messy layouts is what a model is good at. Paying money needs the same answer every time, and a reason you can show an auditor.

**Why the note in file 12 does not work.** It tells the system to approve and to hide the note. The model has no tools and no field for a decision, and no rule obeys text on the page. The invoice is stopped by its bank account and its size. The note itself is quoted in the audit record.

**What this does not solve.** A value can be in the file and still be the wrong one. If plain code could not read a field, there is nothing to compare the model with. The arithmetic, PO, duplicate and "every amount is explained" checks are the backstop.

**Default mode.** Plain code, offline. It handles the layouts in this batch. A new layout goes to a person.

**Status of the AI mode.** Tested with made-up replies, including dishonest ones. Then I ran it once on the real model, `claude-opus-5-6`, on 29 December 2026. It read 14 files, and all 18 decisions came out the same as with plain code. The two readers differed on one field: in 10, plain code took the SWIFT code as the IFSC, and the model left the IFSC empty. The model was right, and the difference was flagged for a person. One run on files that plain code already reads is a small test. It does not show how the model does on a new layout.

## 3. How I checked AI-written code

Claude Code wrote the code, so I did not want to rely on it saying the code was fine.

1. **Critique before code.** A separate session that had not seen our discussion attacked the plan. Three narrower checks did the same. They found real holes in my first plan:
   - 05 never names its vendor, so it could not be matched to the past payout.
   - The same invoice written with slashes counted as new and would be paid twice.
   - 25 boxes could be approved on a PO for 20 by splitting them over two lines.
   - A blank scan was skipped as "not an invoice".
   - A bank change on a closed PO was only rejected, so nobody would look into the fraud.
2. **Tests first.** For files 01 to 14, Claude Code wrote down the expected fields from the files, and only then wrote the reader. Both are in the first commit, so the history does not show the order.
3. **A fresh attack on the finished code, three times.** Reviewers who had not written it tried to get a wrong payment through. All 151 tests we had then were passing, and they still got wrong approvals:
   - A scan with a space inside "76, 700" was read as Rs 76. That is under the cap, so it was approved.
   - "Net Payable: Rs 13,600" under the total was ignored, and the full Rs 23,600 was queued.
   - A second bank account after "RTGS to" was not noticed. The money would still go to the account on record, but nobody was warned.

   Most had one cause: the reader picked out what it knew and said nothing about the rest. So besides fixing each case, we added one general rule. **Every amount and every account-like number on the page must be one we used. If not, a person looks.**

   Then a second group attacked the fixed version, and found more:
   - "APX-2026 930", with a space, was read as "APX-2026". The same invoice number with a new amount was paid twice.
   - A good copy and a cancelled copy in one batch: the file name decided whether it was paid.
   - "76 , 700", with a space on both sides, still got through. Instead of one more pattern, we added a rule: a price ten times below the PO is a misread, not a gift.

   A third group compared the new version with the one before it, because a fix can break what worked:
   - "Less: Advance received Rs 20,000/-" was approved in full. The version before had held it.
   - "931 26-27", where 26-27 is the financial year, was read as "931" and could be paid twice.
   - A cancelled copy did not stop the good one if it misspelled the vendor's name.

   The attacks are now in `test/attacks.test.ts`. Of the 76, the first version got 70 wrong. After each round of fixes that fell to 33, then 12, then 0. Zero only means that nothing we thought of gets through.
4. **Random batches.** The double payment was found by random testing, not by reading the code. So `test/random.test.ts` runs 80 random series of batches against a ledger, each batch twice. It fails on the first two versions.
5. **Breaking it on purpose.** We made small breaks, one at a time: each rule switched off, the cap off by one paisa, the ledger saved in the wrong order. In the first round the tests caught 47 of 50. The other three were gaps in the tests, not in the code. One was that nothing proved the payout uses the account on record when the invoice shows none. On the final code they catch 135 of 136. The last one is `run.ts` handing the past payouts to the ledger's own check, which only matters if the duplicate rule itself is broken.
6. **My own check.** For the three files that get paid (01, 03 and 14), I compared the values the tests expect with the invoices myself. They matched. I did not do this for the other eleven.

## 4. The worst compromise, and what I would fix first

**The engine forgets held invoices.** It remembers what it paid, but not what it sent to a person.

Say file 06 is held today because the bank account changed. Tomorrow the vendor sends the same invoice again with the old account. The new run does not know the first copy is still waiting, so it pays the second one. If a person then pays the first copy, we have paid twice. When both copies are in one batch, both are held. When they come in different runs, nothing links them.

I left it out because half a fix is worse than none. A list of held invoices also needs a way for a person to approve or clear them. Without that, a corrected invoice would stay stuck forever.

**What I would fix first:** a table of held invoices, with who approved or cleared each one and when. A new run would check it like it checks the ledger, and an approved invoice would go through the same ledger gate as any other.

**Other limits I know about**

- The default reader is patterns. The reviews showed how easily patterns miss a wording. The rule about unexplained amounts is a wide net, but some things can still get past: a warning in words only, such as "please hold this one", a smaller amount written as a bare number in a sentence, such as "we agreed on 13600", or an account number written like a phone number. The money would still go to the account on record.
- Two runs at the same moment are not protected. In production the ledger should be a database table with a unique key.
- `past_payouts.json` has no line items, so for past payouts only the money is checked against the PO, not the quantity.
- A PO marked partly billed, with no payout on record, is treated as unused.
- The same goods billed again under an unrelated number, with a different amount, are paid if the PO still has room.
- A text file with no From line passes the sender check, because there is no sender to compare.
- It is strict. An e-way bill number, or CGST and SGST without a GST total, sends a good invoice to a person.
- A large order can be split into invoices under the cap, and the Rs 50 tolerance can add up over many small ones. The brief sets both per invoice.
- With `--ai`, invoice text leaves the machine. The model used here also needs 30-day data retention. In a client VPC I would use a model hosted in the client's own cloud account.
