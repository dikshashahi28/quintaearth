// A member's typed text survives a session that ends mid-form. Every form a signed-in member submits is noted in
// this tab's sessionStorage. The next member page drops the note, since the server has answered. But when the
// middleware answers with /signin?ended=1 the post was never read: the note is kept, and after signing in the same
// member finds the text back in the same form, to check and send. Nothing is submitted for them. Another member, or
// signing out, clears it. Without JavaScript the sign-in page still says what happened.

const KEY = 'qe.draft';
interface Draft { fields: Record<string, string | boolean>; file: boolean; kept: boolean }
interface Store { owner: string; forms: Record<string, Draft> }

function read(): Store | null {
  try { return JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as Store | null; } catch { return null; }
}
function write(s: Store | null): void {
  try {
    if (s && Object.keys(s.forms).length) sessionStorage.setItem(KEY, JSON.stringify(s));
    else sessionStorage.removeItem(KEY);
  } catch { /* storage is off or full: the form works as before */ }
}

const actionUrl = (form: HTMLFormElement) => new URL(form.getAttribute('action') ?? '', location.href);
/** the page and action a form posts to, and the company it is about, so one company's text never lands on another's page */
function keyOf(form: HTMLFormElement): string {
  const u = actionUrl(form);
  if (!u.searchParams.has('_action')) return '';
  const org = form.elements.namedItem('organizationId');
  // the form names its company; ?org= is only there while the member has more than one
  if (org instanceof HTMLInputElement) { u.searchParams.delete('org'); u.hash = org.value; }
  return `${u.pathname.replace(/\/+$/, '')}${u.search}${u.hash}`;
}

type Control = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
/** what a member fills in: never passwords (also while shown as text), codes, tokens, hidden fields or files */
function controls(form: HTMLFormElement): { id: string; el: Control; box: boolean }[] {
  const seen = new Map<string, number>();
  return [...form.elements].flatMap((el) => {
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement)) return [];
    if (!el.name || el.disabled || /password|one-time-code/.test(el.autocomplete) || /password|code|token/i.test(el.name)) return [];
    if (!(el instanceof HTMLSelectElement) && el.readOnly) return [];
    if (/^(hidden|password|file|submit|button|reset|image)$/.test(el.type)) return [];
    const box = el.type === 'checkbox' || el.type === 'radio';
    const name = box ? `${el.name}=${el.value}` : el.name;
    const n = seen.get(name) ?? 0;
    seen.set(name, n + 1);
    return [{ id: `${name}#${n}`, el, box }];
  });
}

/** notes what is typed in a form that is about to be sent */
export function noteDraft(form: HTMLFormElement): void {
  const owner = document.querySelector<HTMLElement>('[data-draft-owner]')?.dataset.draftOwner;
  const key = keyOf(form);
  if (!owner || !key) return;
  const fields = Object.fromEntries(controls(form).map(({ id, el, box }) => [id, box ? (el as HTMLInputElement).checked : el.value]));
  const file = [...document.querySelectorAll<HTMLInputElement>('input[type="file"]')].some((i) => !!i.files?.length);
  if (!file && !Object.keys(fields).length) return;
  const now = read();
  write({ owner, forms: { ...(now?.owner === owner ? now.forms : {}), [key]: { fields, file, kept: false } } });
}

/** the form was saved in the background (save-first.ts, ListingForm): its text is no longer a draft */
export function forgetDraft(form: HTMLFormElement): void {
  const s = read();
  if (s) { delete s.forms[keyOf(form)]; write(s); }
}

function putBack(form: HTMLFormElement, draft: Draft): HTMLElement | null {
  const undo: (() => void)[] = [];
  for (const { id, el, box } of controls(form)) {
    const typed = draft.fields[id];
    const now = box ? (el as HTMLInputElement).checked : el.value;
    if (typed === undefined || typed === now) continue;
    // an option that is gone by now cannot be chosen again
    if (el instanceof HTMLSelectElement && ![...el.options].some((o) => o.value === typed)) continue;
    const set = (v: string | boolean) => {
      if (box) (el as HTMLInputElement).checked = v as boolean; else el.value = v as string;
      // counters, chip groups and "unsaved changes" follow, as if typed
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    set(typed);
    if (box && typed) el.closest('details')?.setAttribute('open', '');
    undo.unshift(() => set(now));
  }
  if (!undo.length && !draft.file) { forgetDraft(form); return null; }

  const sent = keyOf(form).includes('_action=enquiries.') ? 'sent' : 'saved';
  const note = document.createElement('div');
  note.className = 'notice draft-note';
  note.setAttribute('role', 'status');
  note.tabIndex = -1;
  const say = document.createElement('p');
  say.textContent = `You were signed out before this was ${sent}.${undo.length ? ' What you typed is back below.' : ''}${draft.file ? ' Choose your file again.' : ''}`;
  note.append(say);
  if (undo.length) {
    // a closed enquiry hides its reply box until there is text to show (Thread.astro)
    const away = [...form.querySelectorAll<HTMLElement>('[data-draft-only][hidden]')];
    away.forEach((el) => { el.hidden = false; });
    const drop = document.createElement('button');
    drop.type = 'button';
    drop.className = 'tlink';
    drop.textContent = 'Discard it';
    drop.addEventListener('click', () => {
      if (!confirm('Discard what you typed?')) return;
      undo.forEach((f) => f());
      away.forEach((el) => { el.hidden = true; });
      forgetDraft(form);
      note.remove();
      controls(form).find((c) => c.el.offsetParent)?.el.focus();
    });
    note.append(drop);
  } else forgetDraft(form);
  form.before(note);
  return note;
}

/** `owner`: the signed-in member's id, empty when signed out */
export function keepDrafts(owner: string): void {
  let s = read();
  if (s && owner) {
    if (s.owner !== owner) s = null;
    else for (const [k, d] of Object.entries(s.forms)) if (!d.kept) delete s.forms[k];
    write(s);
  } else if (s && location.pathname.startsWith('/signin')) {
    if (new URLSearchParams(location.search).has('ended')) for (const d of Object.values(s.forms)) d.kept = true;
    write(s);
    const note = document.querySelector<HTMLElement>('[data-ended-note]');
    if (note && Object.values(s.forms).some((d) => d.kept && Object.keys(d.fields).length)) {
      note.textContent = 'You were signed out. What you typed is kept in this tab. Sign in to finish.';
      note.hidden = false;
    }
  }

  // after the page's own scripts have read the form as the server sent it, so they see the text as unsaved changes
  if (s && owner) {
    const { forms } = s;
    document.addEventListener('DOMContentLoaded', () => {
      const notes = [...document.forms].flatMap((f) => { const d = forms[keyOf(f)]; return (d && putBack(f, d)) || []; });
      notes[0]?.focus({ preventScroll: true });
      notes[0]?.scrollIntoView({ block: 'center' });
    });
  }

  document.addEventListener('submit', (e) => {
    const form = e.target as HTMLFormElement;
    if (e.defaultPrevented) return;
    if (actionUrl(form).pathname === '/signout') { write(null); return; }
    noteDraft(form);
  });
}
