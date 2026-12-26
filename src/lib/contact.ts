// Phone numbers and email addresses are never public (12 Oct): people reach members through enquiries.
// Saves refuse public text that carries one (validate.ts publicText); `scrub` also blanks any that reached the
// database before that rule, wherever member text is shown publicly or indexed for search.
// A phone number is 10 to 15 digits in a run of digits, spaces, dots, dashes and brackets (8 or more after a "+").
// Full dates, lists of years, and the numbers right after a standards body ("IEC 61215-1:2021 61730") are not counted, so
// years, sizes, lot numbers and standards pass. The Indian "IS" is not in the list: it is also the word in "IS 98765 43210".
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const PHONE_RUN = /(?<![\p{L}\p{N}.,/])\+?\d[\d ().\-\u00a0]{6,}\d(?![\p{L}\p{N}])/gu;
const YEARS = /^(?:(?:19|20)\d\d(?:[ ().\-\u00a0]+|$))+$/;
const DATE = /(?<![\d.-])(?:(?:19|20)\d\d([.-])\d{1,2}\1\d{1,2}|\d{1,2}([.-])\d{1,2}\2(?:19|20)\d\d)(?![.-]?\d)/g;
// "26.12.26 - 31.12.26": two-digit years count only in a range, with real days and months
const D = '(?:0?[1-9]|[12]\\d|3[01])', M = '(?:0?[1-9]|1[0-2])';
const SHORT_DATES = new RegExp(`(?<![\\d.-])${D}([.-])${M}\\1\\d\\d[ \\u00a0]?-[ \\u00a0]?${D}\\1${M}\\1\\d\\d(?![.-]?\\d)`, 'g');
const STANDARDS_BODY = /(?<!\p{L})(?:ISO|IEC|iso|iec|EN|DIN|BS|UL|IEEE|ANSI)[\d :()\u00a0-]*$/u;
// four digits, or five as those bodies number them, with a part ("-2") or year ("-2015"). Five from 60000 are
// the IEC's: without its name they count only first, since in "ISO 9001 61234 56789" they are a phone number,
// and never when the next five cannot be a standard: "81234 05678" is one mobile number
const PART = '(?:-(?:(?:19|20)\\d\\d|\\d{1,2})){0,2}(?!-?\\d)[ \\u00a0]*';
const HIGH = '(?:6[0-3]\\d{3}|8[0-2]\\d{3})(?![ \\u00a0]+(?:[079]\\d{4}|8[3-9]\\d{3})(?!\\d))';
const STANDARDS = new RegExp(`^(?:${HIGH}${PART})*(?:(?:[1-9]\\d{3}|[1-5]\\d{4})${PART})*`);
const IEC_STANDARDS = new RegExp(`^(?:(?:[1-9]\\d{3}|[1-5]\\d{4}|${HIGH})${PART})+`);
const isPhone = (run: string, before: string) => {
  if (run.startsWith('+')) { const n = run.replace(/\D/g, '').length; return n >= 8 && n <= 15; }
  if (YEARS.test(run)) return false;
  const body = STANDARDS_BODY.exec(before)?.[0];
  const digits = (body ? run.replace(/^iec/i.test(body) ? IEC_STANDARDS : STANDARDS, '') : run).replace(DATE, '').replace(SHORT_DATES, '').replace(/\D/g, '').length;
  return digits >= 10 && digits <= 15;
};

export function contactIn(text: string): 'email' | 'phone' | null {
  if (new RegExp(EMAIL.source).test(text)) return 'email';
  for (const m of text.matchAll(PHONE_RUN)) if (isPhone(m[0], text.slice(0, m.index))) return 'phone';
  return null;
}

export const HIDDEN_CONTACT = '[contact hidden]';

/** the text with any email address or phone number replaced; null stays null */
export function scrub<T extends string | null | undefined>(text: T): T {
  if (!text) return text;
  return text.replace(EMAIL, HIDDEN_CONTACT).replace(PHONE_RUN, (m, at: number, all: string) => (isPhone(m, all.slice(0, at)) ? HIDDEN_CONTACT : m)) as T;
}
