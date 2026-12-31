/*
 * External sign-in methods: a way for a browser to sign in other than the password, brought by an
 * extension (OIDC, for one) through ctx.registerLoginMethod (docs/extensions.md, "Sign-in methods").
 *
 * The core keeps everything that decides who gets in: the routes (/api/auth/external/<id>/start and
 * /callback), the transaction that ties the provider's answer to the browser that left for it, the
 * attempt limit, and the session cookie. The extension only speaks its protocol: `start` says where
 * to send the browser, `finish` turns the provider's answer into an accepted identity or a refusal.
 * It never sees the session.
 *
 * A method lives as long as its extension runs: server/extensions.js drops it on deactivate, so an
 * extension switched off opens nothing, and a login in flight when it stops is refused on return
 * (the routes stay reachable in 'login' mode and send the browser back to the sign-in screen).
 * The password stays the fallback: switching to 'login' still needs one (src/routes/api/settings).
 *
 * The attempt limit is this file's own, never the password's, either way: the callback is a GET any
 * page the user opens can fire, and its failures must not lock the password out; a successful
 * external sign-in does not clear the password's failures either. Only a refusal after a valid
 * transaction counts: a state of 256 random bits cannot be guessed, so an unknown, expired or
 * foreign one costs nothing to send and proves nothing.
 *
 * A native app (iOS, Android) signs in through the same two routes, with `?app=1` on `start`: it
 * opens them in a system browser it owns (ASWebAuthenticationSession, Custom Tabs), so the user
 * sees the provider's real page and hooked's real certificate. There is no session to give such a
 * browser — the cookie would stay in it — so a successful app sign-in ends on a pairing link
 * (server/pairing.js), `hooked://connect?host=…&port=…&code=ABCD-EFGH`, the same one Settings →
 * Access prints: the app redeems the code for a device token over TLS (POST /api/auth/pair). The
 * deep link therefore carries a one-time code valid 15 minutes, never a token, so another app
 * racing for the scheme gains nothing it can still use. A refused one ends on
 * `hooked://connect?error=<word>`, the same fixed words the browser gets.
 *
 * The transaction: `start` mints a single-use `state` (the provider sends it back as a query
 * parameter) and keeps it in memory for TX_TTL_MS, bound to a random value in the `hooked_login_tx`
 * cookie. That cookie is SameSite=Lax, unlike the session's Strict one, because it has to come back
 * with the provider's cross-site redirect. A callback whose state is unknown, used, expired, or
 * opened in another browser is refused, which also stops a login CSRF (someone else's account
 * pushed onto this browser). A hooked restart forgets the pending transactions: the user starts over.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { authMode, createSession, sessionCookie, requestIsHttps, readCookie, rateKeyOf } from './auth.js';
import { createAttemptLimiter } from './oneTimeCodes.js';
import { createPairCode, pairingLink } from './pairing.js';
import { publicOrigin } from '../src/lib/server/origin.js';

const TX_COOKIE = 'hooked_login_tx';
const EXTERNAL_PATH = '/api/auth/external/';
const TX_TTL_MS = 10 * 60 * 1000;
// Starting needs no credential: past this many pending transactions, the oldest go.
const MAX_PENDING = 200;
const METHOD_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const TX_VALUE = /^[A-Za-z0-9_-]{43}$/;
const MAX_LABEL = 60;
// What an app may call the device it is pairing.
const MAX_DEVICE_NAME = 80;
// What the sign-in screen is told, as `/?signin_error=<code>`: a fixed word, never the provider's text.
const SIGNIN_ERRORS = ['unavailable', 'expired', 'denied', 'failed', 'rate_limited'];
// Refused external sign-ins: at most 10 per client per 15 minutes, as the password login allows.
const LIMIT = createAttemptLimiter('hooked.auth.external', { windowMs: 15 * 60 * 1000, max: 10 });

// Pinned on globalThis like the other registries: a Vite re-execution (npm run live) must not drop
// the methods the extensions registered, nor the logins in flight.
const G = (globalThis[Symbol.for('hooked.loginMethods')] ??= { methods: new Map(), pending: new Map() });

const sha256 = (s) => createHash('sha256').update(String(s)).digest();
const now = () => Date.now();

// ─── registry ──────────────────────────────────────────────────────────────────────────────

/**
 * `id` is the extension's id (ctx binds it). spec: { label, start, finish }
 *   start({ state, callbackPath, request }) → { url, data? }    where to send the browser; `data`
 *     comes back to finish (a PKCE verifier, a nonce). `url` must carry `state`.
 *   finish({ params, data, request }) → { ok: true, name? } | { ok: false, reason: 'denied'|'failed' }
 *     `params`: the callback's query (URLSearchParams), state already checked by the core.
 */
function registerLoginMethod(id, spec = {}) {
  if (typeof id !== 'string' || !METHOD_ID.test(id)) throw new Error('login method id: lowercase letters, digits and dashes');
  const label = typeof spec.label === 'string' ? spec.label.trim().slice(0, MAX_LABEL) : '';
  if (!label) throw new Error('login method label required');
  if (typeof spec.start !== 'function' || typeof spec.finish !== 'function') throw new Error('login method needs start and finish');
  G.methods.set(id, { id, label, start: spec.start, finish: spec.finish });
}

const unregisterLoginMethod = (id) => G.methods.delete(id);
// What the sign-in screen may know: an id and a label per method, nothing else.
const listLoginMethods = () => [...G.methods.values()].map(({ id, label }) => ({ id, label }));

// ─── responses ─────────────────────────────────────────────────────────────────────────────

function redirect(location, cookies = []) {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  for (const c of cookies) headers.append('Set-Cookie', c);
  return new Response(null, { status: 303, headers });
}

// Back to the app's sign-in screen with a fixed error word: a relative path, never a URL from the request.
const backToSignIn = (code) => redirect(`/?signin_error=${SIGNIN_ERRORS.includes(code) ? code : 'failed'}`);

const errorWord = (code) => (SIGNIN_ERRORS.includes(code) ? code : 'failed');

// The same, for a native app: its own scheme, so its browser closes instead of showing a web page
// it cannot use. `app` says whether this sign-in came from one.
const back = (app, code) => (app ? redirect(`hooked://connect?error=${errorWord(code)}`) : backToSignIn(code));

// An app may name the device it is pairing; anything else is dropped.
const deviceName = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, MAX_DEVICE_NAME) : '');

function txCookie(value, maxAgeS, secure) {
  return `${TX_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=${EXTERNAL_PATH}; Max-Age=${maxAgeS}` + (secure ? '; Secure' : '');
}

function prunePending() {
  const t = now();
  for (const [state, tx] of G.pending) if (tx.expiresAt <= t) G.pending.delete(state);
  // A Map iterates in insertion order: the first keys are the oldest.
  for (const state of G.pending.keys()) {
    if (G.pending.size < MAX_PENDING) break;
    G.pending.delete(state);
  }
}

function sameBinding(cookieValue, expected) {
  if (!cookieValue || !TX_VALUE.test(cookieValue)) return false;
  return timingSafeEqual(sha256(cookieValue), expected);
}

// ─── the two steps ─────────────────────────────────────────────────────────────────────────

// GET /api/auth/external/<id>/start: off to the provider, with a fresh transaction.
async function startExternalLogin(event, id) {
  // `?app=1`: a native app's browser, which ends on a pairing link instead of a session cookie.
  const app = event.url.searchParams.get('app') === '1';
  const name = app ? deviceName(event.url.searchParams.get('name')) : '';
  const method = authMode() === 'login' ? G.methods.get(id) : null;
  if (!method) return back(app, 'unavailable');
  if (!LIMIT.allowed(rateKeyOf(event)).allowed) return back(app, 'rate_limited');
  // One value per browser, reused while it lasts, so two tabs signing in at once both come back.
  const current = readCookie(event.request.headers.get('cookie'), TX_COOKIE);
  const browser = current && TX_VALUE.test(current) ? current : randomBytes(32).toString('base64url');
  const state = randomBytes(32).toString('base64url');
  let out;
  try {
    out = await method.start({ state, callbackPath: `${EXTERNAL_PATH}${id}/callback`, request: event.request });
  } catch (e) {
    console.warn(`[hooked] sign-in with ${id}: start failed: ${e?.message || e}`);
    return back(app, 'failed');
  }
  if (!out || typeof out.url !== 'string' || !/^https?:\/\//i.test(out.url)) return back(app, 'failed');
  prunePending();
  G.pending.set(state, { id, browser: sha256(browser), data: out.data ?? null, app, name, expiresAt: now() + TX_TTL_MS });
  return redirect(out.url, [txCookie(browser, Math.floor(TX_TTL_MS / 1000), requestIsHttps(event))]);
}

// GET /api/auth/external/<id>/callback: the provider's answer, checked, then a session or a refusal.
async function finishExternalLogin(event, id) {
  const method = authMode() === 'login' ? G.methods.get(id) : null;
  if (!method) return backToSignIn('unavailable');
  const rateKey = rateKeyOf(event);
  if (!LIMIT.allowed(rateKey).allowed) return backToSignIn('rate_limited');
  const params = event.url.searchParams;
  const state = params.get('state') || '';
  const tx = G.pending.get(state);
  // Single use: gone before anything else is checked, whatever the outcome.
  G.pending.delete(state);
  const browser = readCookie(event.request.headers.get('cookie'), TX_COOKIE);
  // Not counted against the limit (see the top of the file). The provider echoes nothing of ours
  // but `state`, so a transaction already gone takes the web screen even for an app: its browser
  // then shows the sign-in page, and the user starts over.
  if (!tx || tx.id !== id || tx.expiresAt <= now() || !sameBinding(browser, tx.browser)) return backToSignIn('expired');
  const app = tx.app === true;
  let out;
  try {
    out = await method.finish({ params, data: tx.data, request: event.request });
  } catch (e) {
    console.warn(`[hooked] sign-in with ${id}: finish failed: ${e?.message || e}`);
    out = null;
  }
  // Switched off (or replaced, or the mode changed) while the provider answered: the door is shut.
  if (G.methods.get(id) !== method || authMode() !== 'login') return back(app, 'unavailable');
  if (out?.ok !== true) {
    LIMIT.fail(rateKey);
    return back(app, out?.reason === 'denied' ? 'denied' : 'failed');
  }
  LIMIT.succeed(rateKey);
  const secure = requestIsHttps(event);
  // An app gets a pairing code, not a session: the cookie would stay in a browser it throws away.
  if (app) {
    let link;
    try {
      const c = createPairCode({ name: tx.name || out.name || 'app', scopes: ['read', 'drive'] });
      link = pairingLink(publicOrigin(event), c.code);
    } catch (e) {
      console.warn(`[hooked] sign-in with ${id}: pairing code failed: ${e?.message || e}`);
      link = null;
    }
    return link ? redirect(link, [txCookie('', 0, secure)]) : back(true, 'failed');
  }
  const s = createSession({ ua: event.request.headers.get('user-agent') || '' });
  return redirect('/', [sessionCookie(s.id, s.maxAge, secure), txCookie('', 0, secure)]);
}

export {
  TX_COOKIE, SIGNIN_ERRORS,
  registerLoginMethod, unregisterLoginMethod, listLoginMethods,
  startExternalLogin, finishExternalLogin,
};
