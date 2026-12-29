// Small text helpers shared by the readers and the rules.

/** Lower case, letters and digits only: "Pvt. Ltd" equals "PVT LTD". */
export const plain = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, '');

export const same = (a?: string, b?: string): boolean => !!a && !!b && plain(a) === plain(b);

/** The first line that matches, to show as evidence. */
export const lineMatching = (text: string, pattern: RegExp): string | undefined => linesMatching(text, pattern)[0];

export const linesMatching = (text: string, pattern: RegExp): string[] =>
  text.split('\n').filter((line) => pattern.test(line)).map((line) => line.trim());

const BANK_WORDS = /\b(banks?|a\/c|account|acct|ifsc|remit|wire|swift|upi|iban|pay to)\b/i;

/** Lines that talk about payment details, plus the line after each. */
export const bankLines = (text: string): string[] =>
  text.split('\n').filter((line, i, all) => BANK_WORDS.test(line) || BANK_WORDS.test(all[i - 1] ?? ''));

/** "+91 98765 43210" would otherwise look like an account number. */
export const withoutPhones = (text: string): string => text.replace(/\+\d[\d -]*/g, ' ');
