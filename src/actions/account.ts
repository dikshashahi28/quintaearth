// Server code behind the sign-in and account forms. Forms post here without client JavaScript.
import { ActionError, defineAction } from 'astro:actions';
import { z } from 'astro/zod';
import { and, eq, isNull, like, ne, or } from 'drizzle-orm';
import { newPassword, optionalNewPassword, publicName, publicText } from '../lib/validate';
import { safeNext } from '../lib/next';
import type { BatchItem } from 'drizzle-orm/batch';


// password guessing, counted three ways over 15 minutes: one email from one network address (8: the usual lock),
// one network address across emails (30: spraying many accounts) and one email from anywhere (50: a spread-out
// attack). The first lock binds only the attacker's own address, so a stranger cannot lock a member out by
// guessing from elsewhere. Network addresses come from Cloudflare's cf-connecting-ip, which its edge sets.
const WINDOW = 15 * 60_000;
const failureKeys = (email: string, ip: string | null) => [
  { key: `pair:${email}|${ip ?? '-'}`, limit: 8 },
  ...(ip ? [{ key: `ip:${ip}`, limit: 30 }] : []),
  { key: `email:${email}`, limit: 50 },
];

const withoutSuffix = (value: string) => value.replace(/[^\p{L}]+$/gu, '');
const commonPasswords = new Set([
  'password', 'passwordpassword', 'p@ssw0rd', 'p@ssword', 'passw0rd', 'letmein', 'letmeinletmein', 'welcome', 'welcomehome',
  'iloveyou', 'iloveyousomuch', 'qwertyuiop', 'qwertyuiopasdfghjkl', 'changeme', 'administrator',
  'trustnoone', 'correcthorsebatterystaple', 'monkey', 'dragon', 'football', 'superman', 'sunshine',
  'princess', 'baseball', 'whatever', 'secret', 'admin', 'quintaearth',
].map(withoutSuffix));
const simpleRuns = [
  'abcdefghijklmnopqrstuvwxyz', '0123456789', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm',
  'qwertyuiopasdfghjklzxcvbnm', 'qazwsxedcrfvtgbyhnujmikolp', '1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik9ol0p',
  '1q2w3e4r5t6y7u8i9o0p',
].flatMap((run) => [run + run, [...run].reverse().join('').repeat(2)]);

function checkNewPassword(password: string, email: string, ...names: string[]) {
  const normal = (value: string) => value.normalize('NFKC').toLowerCase().trim();
  const letters = (value: string) => normal(value).replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '');
  const compact = (value: string) => letters(value).replace(/[^\p{L}\p{N}]/gu, '');
  const value = normal(password);
  const core = letters(value);
  const plain = compact(password);
  const withoutSymbols = value.replace(/[^\p{L}\p{N}]+$/gu, '');
  const repeated = [value, withoutSymbols].some((candidate) => {
    const chars = [...candidate];
    return [1, 2, 3, 4, 5, 6, 7, 8].some((n) => chars.length >= n * 2 && chars.every((c, i) => c === chars[i % n]));
  });
  const isRun = [core, withoutSymbols]
    .some((candidate) => candidate.length >= 6 && simpleRuns.some((run) => run.includes(candidate)));
  const local = email.split('@')[0]!;
  const nameParts = names.flatMap((name) => name.split(/[^\p{L}]+/u).filter((part) => part.length >= 3));
  const identity = [email, local, local.split('+')[0]!, ...names, ...nameParts];
  const personal = identity.some((part) => value === normal(part) || (plain && plain === compact(part)));
  if (repeated || /^\p{Nd}+$/u.test(value) || isRun || personal || commonPasswords.has(core) || commonPasswords.has(plain)) {
    throw new ActionError({ code: 'BAD_REQUEST', message: 'Choose a harder-to-guess password, such as a few unrelated words.' });
  }
}

/** a member's password row: one per member, with a fixed id so repeated or racing writes land on the same row */
const credentialId = (userId: string) => `credential-${userId}`;
async function savePassword(userId: string, password: string) {
  const { db, schema } = await import('../db/client');
  const { hashPassword } = await import('../lib/password');
  const hash = await hashPassword(password);
  const now = new Date();
  await db.insert(schema.account).values({ id: credentialId(userId), userId, accountId: userId, providerId: 'credential', password: hash, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({ target: schema.account.id, set: { password: hash, updatedAt: now } });
}

/** whether the member has a Google or LinkedIn account linked (then a password is optional) */
export async function signsInWithGoogle(userId: string): Promise<boolean> {
  const { db, schema } = await import('../db/client');
  const { inArray } = await import('drizzle-orm');
  return !!(await db.query.account.findFirst({ where: and(eq(schema.account.userId, userId), inArray(schema.account.providerId, ['google', 'linkedin'])), columns: { id: true } }));
}

/**
 * Starts sign-in with a social provider: answers with the provider's address, which the page redirects to. The
 * provider sends the member back to /api/auth/callback/<provider>; a new address gets an account and goes on to
 * /welcome (or the invitation it came from), a known one to `next`, which is /dashboard unless a safe one was given.
 */
async function startSocial(provider: 'google' | 'linkedin', next: string | null | undefined, ctx: { request: Request; cookies: import('astro').AstroCookies }) {
  const { auth, applyAuthCookies } = await import('../lib/auth');
  const target = safeNext(next);
  const { headers, response } = await auth.api.signInSocial({
    body: {
      provider,
      callbackURL: target,
      newUserCallbackURL: target.startsWith('/invite?') ? target : '/welcome',
      errorCallbackURL: `/signin?error=${provider}`,
      disableRedirect: true,
    },
    headers: ctx.request.headers,
    returnHeaders: true,
  });
  if (!response.url) throw new ActionError({ code: 'INTERNAL_SERVER_ERROR', message: 'Sign-in did not start.' });
  // the signed state cookie must reach the browser, or the callback refuses the answer
  applyAuthCookies(ctx.cookies, headers);
  return { url: response.url };
}

export const account = {
  /**
   * Emails a one-time link. A new address gets an account and goes on to /welcome (or first to the invitation it
   * came from), where it chooses a password; a known address goes to /dashboard/password to choose a new one.
   */
  sendSignInLink: defineAction({
    accept: 'form',
    input: z.object({
      email: z.email({ error: 'Enter a valid email address.' }).max(100),
      next: z.string().max(200).nullish(),
      // the sign-up form asks these first; the welcome page then skips them
      name: publicText(80),
      type: z.enum(['individual', 'company']).nullish(),
    }),
    handler: async ({ email, next, name, type }, ctx) => {
      const { auth } = await import('../lib/auth');
      // each link is an email: a few per address and per network address an hour keeps inboxes and the quota safe
      const { spend, HOUR } = await import('../lib/throttle');
      const ip = ctx.request.headers.get('cf-connecting-ip');
      await spend([
        { key: `link:${email.toLowerCase()}`, limit: 5, windowMs: HOUR },
        ...(ip ? [{ key: `link-ip:${ip}`, limit: 20, windowMs: HOUR }] : []),
      ], 'Too many links asked for. Try again in an hour.');
      const target = safeNext(next);
      const callbackURL = `/dashboard/password?next=${encodeURIComponent(target)}`;
      const welcome = type ? `/welcome?type=${type}` : '/welcome';
      await auth.api.signInMagicLink({
        body: {
          email: email.toLowerCase(),
          // a new account takes this name; the welcome page asks for one otherwise
          ...(name && name.length >= 2 ? { name } : {}),
          callbackURL, newUserCallbackURL: target.startsWith('/invite?') ? target : welcome, errorCallbackURL: '/signin?error=link',
        },
        headers: ctx.request.headers,
      });
      return { email };
    },
  }),

  /**
   * Starts "Continue with Google": answers with Google's account chooser address, which the page redirects to.
   * Google sends the member back to /api/auth/callback/google; a new address gets an account and goes on to
   * /welcome (or the invitation it came from) to choose a name and type, a known one goes where it was headed.
   */
  signInWithGoogle: defineAction({
    accept: 'form',
    input: z.object({ next: z.string().max(200).nullish() }),
    handler: async ({ next }, ctx) => {
      const { googleSignIn } = await import('../lib/auth');
      if (!googleSignIn) throw new ActionError({ code: 'NOT_FOUND', message: 'Google sign-in is not available.' });
      return startSocial('google', next, ctx);
    },
  }),

  /** "Continue with LinkedIn", exactly like Google; shown only when the LinkedIn client is configured */
  signInWithLinkedIn: defineAction({
    accept: 'form',
    input: z.object({ next: z.string().max(200).nullish() }),
    handler: async ({ next }, ctx) => {
      const { linkedinSignIn } = await import('../lib/auth');
      if (!linkedinSignIn) throw new ActionError({ code: 'NOT_FOUND', message: 'LinkedIn sign-in is not available.' });
      return startSocial('linkedin', next, ctx);
    },
  }),

  /**
   * A signed-in member links their LinkedIn account (the person "Identity checked" badge). Answers with LinkedIn's
   * address; LinkedIn sends them back to the profile editor.
   */
  linkLinkedIn: defineAction({
    accept: 'form',
    handler: async (_, ctx) => {
      if (!ctx.locals.user) throw new ActionError({ code: 'UNAUTHORIZED', message: 'Sign in first.' });
      const { auth, applyAuthCookies, linkedinSignIn } = await import('../lib/auth');
      if (!linkedinSignIn) throw new ActionError({ code: 'NOT_FOUND', message: 'LinkedIn is not available.' });
      const { headers, response } = await auth.api.linkSocialAccount({
        body: { provider: 'linkedin', callbackURL: '/dashboard/profile?saved=linkedin', errorCallbackURL: '/dashboard/profile?error=linkedin', disableRedirect: true },
        headers: ctx.request.headers,
        returnHeaders: true,
      });
      if (!response.url) throw new ActionError({ code: 'INTERNAL_SERVER_ERROR', message: 'LinkedIn did not start.' });
      applyAuthCookies(ctx.cookies, headers);
      return { url: response.url };
    },
  }),

  /** email and password; a wrong address and a wrong password get the same answer */
  signIn: defineAction({
    accept: 'form',
    input: z.object({
      email: z.email({ error: 'Enter a valid email address.' }).max(100),
      password: z.preprocess((v) => v ?? '', z.string().min(1, 'Enter your password.').max(128, 'Email or password is wrong.')),
      next: z.string().max(200).nullish(),
    }),
    handler: async ({ email, password, next }, ctx) => {
      const { db, schema } = await import('../db/client');
      const { auth, applyAuthCookies } = await import('../lib/auth');
      const { take, release } = await import('../lib/throttle');
      const address = email.toLowerCase();
      const ip = ctx.request.headers.get('cf-connecting-ip');
      const keys = failureKeys(address, ip);
      // every attempt takes its slot up front, in one statement with the count, so parallel guesses cannot all slip
      // under the limit; a wrong password keeps the slot (it is a failure), a right one hands it back below
      const held = await take(keys.map((k) => ({ ...k, windowMs: WINDOW })));
      if (!held) throw new ActionError({ code: 'TOO_MANY_REQUESTS', message: 'Too many tries. Wait 15 minutes, or sign in with an email link.' });
      try {
        const { headers } = await auth.api.signInEmail({ body: { email: address, password }, headers: ctx.request.headers, returnHeaders: true });
        applyAuthCookies(ctx.cookies, headers);
        // the header's signed-in hint, set now so a prerendered page after sign-in already shows the profile icon
        const { HINT, initialsOf } = await import('../lib/member-hint');
        const who = await db.query.user.findFirst({ where: eq(schema.user.email, address), columns: { name: true } });
        ctx.cookies.set(HINT, initialsOf(who?.name), { path: '/', sameSite: 'lax', secure: ctx.url.protocol === 'https:', maxAge: 60 * 60 * 24 * 30 });
      } catch (e) {
        if ((e as { statusCode?: number }).statusCode === 401 || (e as { status?: string }).status === 'UNAUTHORIZED') {
          throw new ActionError({ code: 'UNAUTHORIZED', message: 'Email or password is wrong.' });
        }
        throw e;
      }
      // the member knows the password: earlier misses against this address (from here or spread out) no longer
      // count, so a slow attack cannot lock them out later. The network address counter is left alone: clearing it
      // on any success would let someone reset it by signing in to their own account between guesses.
      await release(held);
      await db.delete(schema.signInFailures).where(or(eq(schema.signInFailures.key, keys[0]!.key), eq(schema.signInFailures.key, `email:${address}`)));
      return { next: safeNext(next) };
    },
  }),

  /**
   * Sets or changes the password. Someone who signed in within the last 15 minutes (with an email link, after a
   * forgotten password, or with the password itself) needs no current password; later, they must give it.
   * Every other session of the member ends, so a stolen session does not outlive a password change.
   */
  setPassword: defineAction({
    accept: 'form',
    input: z.object({
      password: newPassword,
      current: z.string().max(128).nullish(),
    }),
    handler: async ({ password, current }, ctx) => {
      const me = ctx.locals.user;
      const session = ctx.locals.session;
      if (!me || !session) throw new ActionError({ code: 'UNAUTHORIZED' });
      const { db, schema } = await import('../db/client');
      const existing = await db.query.account.findFirst({
        where: and(eq(schema.account.userId, me.id), eq(schema.account.providerId, 'credential')), columns: { password: true },
      });
      // read the session's age from the database: the signed cookie copy may be a few minutes old
      const row = await db.query.session.findFirst({ where: eq(schema.session.id, session.id), columns: { createdAt: true } });
      if (!row) throw new ActionError({ code: 'UNAUTHORIZED' });
      const fresh = Date.now() - row.createdAt.getTime() < 15 * 60_000;
      if (existing?.password && !fresh) {
        const { verifyPassword } = await import('../lib/password');
        if (!current) throw new ActionError({ code: 'BAD_REQUEST', message: 'Enter your current password.' });
        // guesses at the current password count like sign-in guesses
        const { take, release } = await import('../lib/throttle');
        const held = await take([{ key: `current:${me.id}`, limit: 8, windowMs: 15 * 60_000 }]);
        if (!held) throw new ActionError({ code: 'TOO_MANY_REQUESTS', message: 'Too many tries. Wait 15 minutes, or sign in again with an email link.' });
        if (!(await verifyPassword({ hash: existing.password, password: current }))) {
          throw new ActionError({ code: 'BAD_REQUEST', message: 'Your current password is wrong.' });
        }
        await release(held);
      }
      const member = await db.query.user.findFirst({ where: eq(schema.user.id, me.id), columns: { email: true, name: true } });
      if (!member) throw new ActionError({ code: 'UNAUTHORIZED' });
      checkNewPassword(password, member.email, member.name);
      await savePassword(me.id, password);
      await db.batch([
        db.delete(schema.session).where(and(eq(schema.session.userId, me.id), ne(schema.session.id, session.id))),
        db.delete(schema.signInFailures).where(or(eq(schema.signInFailures.key, `email:${me.email.toLowerCase()}`), like(schema.signInFailures.key, `pair:${me.email.toLowerCase()}|%`))),
      ]);
      return { changed: !!existing?.password };
    },
  }),

  /**
   * First visit: a name and an account type. An individual gets a person profile; a company also gets a company
   * page with the member as owner. Someone who already joined a team by invitation only gives their name.
   * A password is chosen here unless the member came in with Google, who then signs in with Google.
   */
  chooseAccountType: defineAction({
    accept: 'form',
    input: z.object({
      name: publicName(2, 80, 'Enter your name.'),
      type: z.enum(['individual', 'company']).nullish(),
      company: publicText(120),
      password: optionalNewPassword,
    }),
    handler: async ({ name, type, company, password }, ctx) => {
      const me = ctx.locals.user;
      if (!me) throw new ActionError({ code: 'UNAUTHORIZED' });
      const { db, schema } = await import('../db/client');
      // read from the database, not the session cookie, which caches the user for a few minutes
      const fresh = await db.query.user.findFirst({ where: eq(schema.user.id, me.id), columns: { accountType: true, emailVerified: true, email: true, name: true } });
      if (!fresh) throw new ActionError({ code: 'UNAUTHORIZED' });
      if (fresh.accountType) return { type: fresh.accountType };
      if (!password && !(await signsInWithGoogle(me.id))) throw new ActionError({ code: 'BAD_REQUEST', message: 'Choose a password.' });
      if (password) checkNewPassword(password, fresh.email, fresh.name, name);

      let joined = !!(await db.query.members.findFirst({ where: eq(schema.members.userId, me.id), columns: { role: true } }));
      // invited but never opened the invitation page: join those teams now, but only when the address is proved (an
      // email link, or a provider that verified it); an unverified address from a social login joins nothing
      if (!joined && fresh?.emailVerified) {
        const { pendingInvites } = await import('../db/queries/dashboard');
        const invites = await pendingInvites(me.email);
        if (invites.length) {
          const ops: BatchItem<'sqlite'>[] = invites.flatMap((inv) => [
            db.insert(schema.members).values({ organizationId: inv.organizationId, userId: me.id, role: inv.role }).onConflictDoNothing(),
            db.update(schema.invites).set({ acceptedAt: new Date() }).where(eq(schema.invites.id, inv.id)),
          ]);
          await db.batch(ops as [BatchItem<'sqlite'>, ...BatchItem<'sqlite'>[]]);
          joined = true;
        }
      }
      const accountType = joined ? 'company' : type;
      if (!accountType) throw new ActionError({ code: 'BAD_REQUEST', message: 'Choose individual or company.' });
      const newCompany = !joined && accountType === 'company';
      if (newCompany && (company?.length ?? 0) < 2) throw new ActionError({ code: 'BAD_REQUEST', message: 'Enter the company name.' });

      const { freeHandle } = await import('../lib/handles');
      const now = new Date();
      const handle = await freeHandle(name, async (h) => !!(await db.query.profiles.findFirst({ where: eq(schema.profiles.handle, h), columns: { id: true } })));
      // only the first answer counts, even if two submissions race
      const setUser = db.update(schema.user).set({ name, accountType, updatedAt: now }).where(and(eq(schema.user.id, me.id), isNull(schema.user.accountType)));
      // no "on conflict do nothing" here on purpose: a second submission racing the first must FAIL on the profile's
      // unique user id, so its whole batch (and a second company) is rolled back; the catch below then reports success
      const addProfile = db.insert(schema.profiles).values({ id: crypto.randomUUID(), userId: me.id, handle });
      // one D1 batch: all rows are written or none. A parallel submission of the same form can win the race and
      // take the handle or slug first; then setup is already done and this one reports success.
      try {
        if (newCompany) {
          const orgId = crypto.randomUUID();
          const slug = await freeHandle(company!, async (s) => !!(await db.query.organizations.findFirst({ where: eq(schema.organizations.slug, s), columns: { id: true } })));
          const setUp = (s: string) => db.batch([
            setUser,
            addProfile,
            db.insert(schema.organizations).values({ id: orgId, slug: s, name: company! }),
            db.insert(schema.members).values({ organizationId: orgId, userId: me.id, role: 'owner' }),
          ]);
          // someone else may take the same company slug at the same moment; then this one gets a suffix
          await setUp(slug).catch(async (e) => {
            const done = await db.query.user.findFirst({ where: eq(schema.user.id, me.id), columns: { accountType: true } });
            if (done?.accountType) throw e;
            await setUp(`${slug}-${crypto.randomUUID().slice(0, 6)}`);
          });
        } else {
          await db.batch([setUser, addProfile]);
        }
      } catch (e) {
        const done = await db.query.user.findFirst({ where: eq(schema.user.id, me.id), columns: { accountType: true } });
        if (!done?.accountType) throw e;
      }
      // the email link has proved the address; from now on the member signs in with this password (or with Google)
      if (password) await savePassword(me.id, password);
      // drop the cached session copy so the next request sees the account type
      const { dropSessionCache } = await import('../lib/auth');
      await dropSessionCache(ctx.cookies);
      return { type: accountType };
    },
  }),
};
