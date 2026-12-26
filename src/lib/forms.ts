// Shared by the partner, volunteer and review forms: the text checks the old site used, and the POST to
// the Google Apps Script web apps behind Diksha's sheets.

export const collapse = (s: unknown): string => String(s ?? '').replace(/\s+/g, ' ').trim();
export const hasLetter = (s: string): boolean => /\p{L}/u.test(s);
// words with inner apostrophes or hyphens, a dot after any of them ("Dr. Sharma"), initials with or without a space ("R.K. Sharma")
export function isPersonName(name: string): boolean {
  // some scripts write invisible joiners inside a name
  const s = name.replace(/[\u200c\u200d]/g, '');
  return name.length <= 80 && /\p{L}.*\p{L}/u.test(s) &&
    /^(?:(?:\p{L}\p{M}*){1,2}\.(?=\p{L})|(?:\p{L}\p{M}*)+(?:['’-](?:\p{L}\p{M}*)+)*\.? )*(?:\p{L}\p{M}*)+(?:['’-](?:\p{L}\p{M}*)+)*\.?$/u.test(s);
}
export const isEmail = (s: string): boolean => s.length <= 100 && /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}$/.test(s);

// "+91 98765-43210" -> "+919876543210": spaces, brackets, dots, slashes, dashes of any kind and the invisible marks
// phone apps copy along are dropped, the leading plus is kept. Anything else is left for the form to reject.
export function normalizePhone(raw: string): string {
  const plain = raw.replace(/\p{Cf}/gu, '').trim();
  // "+44 (0)20 ...": the (0) is dialled only inside these countries. Elsewhere (Italy, Ivory Coast) it can belong to the number, so it stays
  const phone = plain.replace(/^((?:\+|00)(?:27|31|32|33|353|41|43|44|46|49|61|64|91)[\s.\/\p{Pd}]*)\(0\)/u, '$1')
    .replace(/[\s().\/\p{Pd}]/gu, '').replace(/^00/, '+');
  return /^\+?\d+$/.test(phone) ? phone : raw.trim();
}

/** Between min and max characters, has a letter, and is not one character repeated ("aaaa"). */
export function isMeaningfulText(s: string, min: number, max: number): boolean {
  if (s.length < min || s.length > max || !hasLetter(s)) return false;
  const compact = s.replace(/\s/g, '');
  return compact.length >= 2 && !/^(.)\1+$/.test(compact);
}

/** Share the pending state between native posts and forms that send with fetch. */
export function setSubmitPending(button: HTMLButtonElement | null, pending: boolean): void {
  if (!button) return;
  const label = button.querySelector('.qe-btn-l');
  if (label && button.dataset.pending !== undefined) {
    if (pending) {
      button.dataset.label = label.textContent ?? '';
      label.textContent = button.dataset.pending;
    } else if (button.dataset.label !== undefined) {
      label.textContent = button.dataset.label;
    }
  }
  button.disabled = pending;
  if (pending) button.setAttribute('aria-busy', 'true');
  else button.removeAttribute('aria-busy');
}

/**
 * POST a JSON body to an Apps Script web app. The body is JSON but sent as text/plain: an
 * application/json request triggers a CORS preflight that Apps Script never answers, so browsers
 * blocked every submission on the old site. doPost still reads the same string from e.postData.contents.
 */
export function postToSheet(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(body),
  });
}
