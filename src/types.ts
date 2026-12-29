// Shapes shared by every step. All money inside the engine is whole paise
// (1 rupee = 100 paise), so sums and tolerances are exact.

export type Paise = number;

export type Line = {
  sku?: string;
  description: string;
  qty?: number;
  unitPrice?: Paise;
  amount?: Paise;
};

/** What a reader pulled out of one file. A missing value stays undefined, never a guess. */
export type Fields = {
  vendorName?: string;
  gstin?: string;
  invoiceNumber?: string;
  poNumber?: string;
  currency?: string;
  lines: Line[];
  gst?: Paise;
  total?: Paise;
  bankAccount?: string;
  ifsc?: string;
};

export type FieldName = keyof Fields;

export type Document = {
  file: string;
  sha256: string;
  kind: 'email' | 'ocr' | 'csv' | 'unsupported';
  text: string;
  senderDomain?: string;
};

/**
 * REJECT           nothing can be owed as things stand
 * ESCALATE         a person could settle it
 * ALWAYS_ESCALATE  a person must see it, even if there is also a reason to reject
 */
export type Effect = 'REJECT' | 'ESCALATE' | 'ALWAYS_ESCALATE';

export type Reason = { code: string; effect: Effect; message: string; evidence: string };

export type Check = {
  rule: string;
  result: 'pass' | 'fail' | 'not_run';
  detail: string;
  reasons: Reason[];
};

export type Reading = {
  /** Set only when the file is clearly not an invoice. */
  notInvoice?: { reason: string; evidence: string };
  fields: Fields;
  /** The exact source text each field came from. */
  evidence: Partial<Record<FieldName, string>>;
  /** Unreadable or conflicting values. Any problem blocks approval. */
  problems: Reason[];
  reader: Pick<Reader, 'type' | 'model'>;
};

export type Reader = {
  type: 'plain-code' | 'ai';
  model: string | null;
  read: (doc: Document) => Reading | Promise<Reading>;
};

export type Decision = 'AUTO_APPROVE' | 'ESCALATE_TO_HUMAN' | 'REJECT';

// Trusted ERP records, with money already converted to paise.

export type Vendor = {
  vendor_id: string;
  name: string;
  gstin: string | null;
  status: string;
  bank_account: string;
  ifsc: string;
  email_domain: string;
};

export type PurchaseOrder = {
  po_number: string;
  vendor_id: string;
  status: string;
  currency: string;
  gst_rate: number;
  items: { sku: string; description: string; qty: number; unit_price: Paise }[];
  total: Paise;
};

export type PastPayout = {
  payout_id: string;
  vendor_id: string;
  invoice_number: string;
  po_number: string;
  amount: Paise;
};

export type Records = {
  vendors: Vendor[];
  purchaseOrders: PurchaseOrder[];
  pastPayouts: PastPayout[];
};

/** One queued payout. `key` is vendor id + cleaned invoice number and is unique. */
export type LedgerEntry = {
  key: string;
  payout_id: string;
  vendor_id: string;
  vendor_name: string;
  invoice_number: string;
  po_number: string;
  amount: number; // rupees, like past_payouts.json
  currency: string; // always INR, checked by addPayouts
  bank_account: string;
  ifsc: string;
  lines: { sku: string; qty: number }[];
  source_file: string;
  source_sha256: string;
  status: 'QUEUED';
  queued_at: string;
};
