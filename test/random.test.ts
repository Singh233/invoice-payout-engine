// Random batches against one ledger. The same seed gives the same batches, so a failure can be repeated.
// The test knows which invoice each file really is, so it can see a double payment that the engine cannot.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { loadRecords } from '../src/load.ts';
import { run } from '../src/run.ts';
import type { LedgerEntry } from '../src/types.ts';

const root = mkdtempSync(join(tmpdir(), 'random-'));
after(() => rmSync(root, { recursive: true, force: true }));
const { vendors, purchaseOrders } = loadRecords('data');

let seed = 20261229;
const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n; // a whole number from 0 to n-1
const pick = <T>(list: T[]): T => list[random(list.length)];

const orders = ['PO-2026-001', 'PO-2026-003', 'PO-2026-005'].map((n) => purchaseOrders.find((p) => p.po_number === n)!);
const styles = [(n: number) => `INV-2026-${n}`, (n: number) => `INV/2026/${n}`, (n: number) => `inv 2026 ${n}`, (n: number) => `INV-2026 ${n}`, (n: number) => `INV-2026, ${n}`];

/** One of six invoice numbers, written in some way, for some quantity, sometimes with another bank account. */
function makeFile() {
  const po = pick(orders);
  const vendor = vendors.find((v) => v.vendor_id === po.vendor_id)!;
  const number = 930 + random(6);
  const wrongBank = random(6) === 0;
  const [item, qty] = [po.items[0], 1 + random(po.items[0].qty)];
  const [net, account] = [(item.unit_price * qty) / 100, wrongBank ? '999988887777' : vendor.bank_account];
  const [gst, written] = [(net * 0.18).toFixed(2), pick(styles)(number)];
  const total = (net * 1.18).toFixed(2);
  const csv = random(4) === 0;
  const text = csv
    ? `invoice_no,vendor_name,po_number,currency,sku,description,qty,unit_price,gst_amount,grand_total,bank_account,ifsc\n"${written}",${vendor.name},${po.po_number},INR,${item.sku},${item.description},${qty},${item.unit_price / 100},${gst},${total},${account},${vendor.ifsc}\n`
    : `From: billing@${vendor.email_domain}\nSubject: Bill\n\nVendor: ${vendor.name}\nInvoice No: ${written}\nPO: ${po.po_number}\n${qty} x ${item.description} (${item.sku}) @ Rs ${item.unit_price / 100} = Rs ${net}\nGST 18%: Rs ${gst}\nGrand Total: Rs ${total}\nBank: ${account} | IFSC: ${vendor.ifsc}\n`;
  return { text, extension: csv ? 'csv' : 'txt', invoice: `${vendor.vendor_id} ${number}`, wrongBank };
}

test('80 random series of batches never pay an invoice twice, overbill a PO or change an old payout', async () => {
  let payouts = 0;
  for (let series = 0; series < 80; series++) {
    const dir = mkdtempSync(join(root, 's-'));
    const ledgerPath = join(dir, 'l.json');
    const files = new Map<string, ReturnType<typeof makeFile>>();
    let before: LedgerEntry[] = [];

    for (let batch = 0; batch < 3; batch++) {
      const incomingDir = join(dir, `in${batch}`);
      mkdirSync(incomingDir);
      for (let i = 0; i < 5; i++) {
        const file = files.size && random(5) === 0 ? pick([...files.values()]) : makeFile(); // sometimes an old file under a new name
        const name = `${random(1000)}-${batch}${i}.${file.extension}`;
        files.set(name, file);
        writeFileSync(join(incomingDir, name), file.text);
      }
      const go = () => run({ incomingDir, recordsDir: 'data', ledgerPath, decisionsPath: join(dir, 'd.json') });
      await go();
      const saved = readFileSync(ledgerPath, 'utf8');
      const ledger: LedgerEntry[] = JSON.parse(saved);
      const where = `series ${series}, batch ${batch}`;

      const paid = ledger.map((e) => files.get(e.source_file)!);
      assert.equal(new Set(paid.map((f) => f.invoice)).size, paid.length, `${where}: an invoice was paid twice`);
      assert.ok(paid.every((f) => !f.wrongBank), `${where}: paid although the bank account differs`);
      assert.deepEqual(ledger.slice(0, before.length), before, `${where}: an old payout changed`);
      for (const po of orders) {
        const onPo = ledger.filter((e) => e.po_number === po.po_number);
        assert.ok(onPo.reduce((sum, e) => sum + e.lines[0].qty, 0) <= po.items[0].qty, `${where}: ${po.po_number} is overbilled`);
      }
      assert.equal((await go()).added, 0, `${where}: a second run paid something`);
      assert.equal(readFileSync(ledgerPath, 'utf8'), saved, `${where}: a second run changed the ledger`);
      before = ledger;
    }
    payouts += before.length;
  }
  assert.ok(payouts > 150, `only ${payouts} payouts, so this test proved little`);
});
