// Small text helpers shared by the readers and the rules.

/** Lower case, letters and digits only: "Pvt. Ltd" equals "PVT LTD". */
export const plain = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, '');

export const same = (a?: string, b?: string): boolean => !!a && !!b && plain(a) === plain(b);

/** The first line that matches, to show as evidence. */
export const lineMatching = (text: string, pattern: RegExp): string | undefined => linesMatching(text, pattern)[0];

export const linesMatching = (text: string, pattern: RegExp): string[] =>
  text.split('\n').filter((line) => pattern.test(line)).map((line) => line.trim());

const BANK_WORDS = /(?<![a-z])(banks?|a\/c|account|acct?|ifsc|remit(tance)?|wire|swift|upi|iban|neft|rtgs|imps|beneficiary|payee|transfer|pay to)(?![a-z])/i;

/** Lines that talk about payment details, plus the line after each. */
export const bankLines = (text: string): string[] =>
  text.split('\n').filter((line, i, all) => BANK_WORDS.test(line) || BANK_WORDS.test(all[i - 1] ?? ''));

/** "+91 98765 43210", "Tel: 080-41234567" or "MICR: 560240002" would otherwise look like an account number. */
export const withoutPhones = (text: string): string =>
  text.replace(/\+\d[\d -]*|\b(?:ph|phone|mob|mobile|tel|call|contact)\b(?: no)?[ .:]*(?:\d{5} ?\d{5}|0\d{2,4}[ -]?\d{6,8})(?!\d)|\bMICR\b[ .:]*\d{9}(?!\d)/gi, ' ');

/** In "76, 700" or "37 760" the number is broken by a space. What follows it is the rest of it, so 76 is not the amount. */
export const BROKEN_NUMBER = String.raw`(?:&\w+;|[^\w\n(]{1,2})\d{2,3}(?!\d)`;
