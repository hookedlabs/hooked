/*
 * OpenID Connect, authorization code flow with PKCE (S256), for a browser sign-in. Nothing here is
 * specific to one provider: Dex, Keycloak or any other is a matter of configuration.
 *
 * The core (server/loginMethods.js) owns `state`, the browser binding and the session; this file
 * owns the protocol: discovery, the authorize URL, the code exchange and the ID token checks
 * (signature against the issuer's JWKS, issuer, audience, expiry, nonce, azp), then the allow lists.
 *
 * Built by createOidc({ fetch, verifyJwt, now }) so the tests run it against a fake issuer.
 */
import { createHash, createPublicKey, randomBytes } from 'node:crypto';

const HTTP_TIMEOUT_MS = 10_000;
// Discovery is read again after this long; the JWKS whenever a token names a key it lacks.
const DISCOVERY_TTL_MS = 60 * 60 * 1000;
// At most one JWKS read per issuer in this window, so tokens with made-up `kid`s cannot make
// hooked hammer the issuer.
const JWKS_COOLDOWN_MS = 10_000;

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const random = () => b64url(randomBytes(32));

// The pair PKCE needs: the verifier stays with the core's transaction, the challenge goes out.
function pkcePair() {
  const verifier = random();
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
}

// RFC 6749 §2.3.1: client_secret_basic form-encodes id and secret before base64.
const formEncode = (s) => encodeURIComponent(s).replace(/%20/g, '+');

function headerOf(token) {
  try { return JSON.parse(Buffer.from(String(token).split('.')[0], 'base64url').toString('utf8')); } catch (_) { return null; }
}

// An endpoint of the discovery document: https, or http only when the issuer itself is (a local Dex).
function endpoint(value, issuer) {
  let u;
  try { u = new URL(value); } catch (_) { return null; }
  if (u.protocol === 'https:' || (u.protocol === 'http:' && issuer.startsWith('http:'))) return u.href;
  return null;
}

// Why the configuration cannot work, or null. `cfg`: see readConfig in server/index.js.
function configProblem(cfg) {
  if (!cfg.issuer) return 'no issuer';
  if (!cfg.clientId) return 'no client id';
  return null;
}

/**
 * The identity behind verified claims, if the allow lists accept it. Both lists empty: nobody, since
 * whoever gets in becomes the owner. An e-mail counts only when the issuer says it is verified.
 */
function allowed(claims, { allowedEmails = [], allowedGroups = [] }) {
  const email = claims.email_verified === true && typeof claims.email === 'string' ? claims.email.toLowerCase() : null;
  const groups = Array.isArray(claims.groups) ? claims.groups.filter((g) => typeof g === 'string') : [];
  const byEmail = !!email && allowedEmails.some((e) => e.toLowerCase() === email);
  const byGroup = groups.some((g) => allowedGroups.includes(g));
  return { ok: byEmail || byGroup, email, groups };
}

function createOidc({ fetch = globalThis.fetch, verifyJwt, now = Date.now } = {}) {
  const discoveries = new Map(); // issuer → { at, meta }
  const jwks = new Map();        // jwks_uri → { at, keys }

  async function getJson(url, init = {}) {
    const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    let body = null;
    try { body = await res.json(); } catch (_) { /* reported below */ }
    return { status: res.status, ok: res.ok, body };
  }

  async function discover(issuer) {
    const hit = discoveries.get(issuer);
    if (hit && now() - hit.at < DISCOVERY_TTL_MS) return hit.meta;
    const { ok, status, body } = await getJson(issuer.replace(/\/$/, '') + '/.well-known/openid-configuration');
    if (!ok || !body) throw new Error(`discovery answered ${status}`);
    // OIDC Discovery §4.3: the document must name the issuer it was fetched from, exactly.
    if (body.issuer !== issuer) throw new Error('discovery names another issuer');
    const meta = {
      authorization: endpoint(body.authorization_endpoint, issuer),
      token: endpoint(body.token_endpoint, issuer),
      jwks: endpoint(body.jwks_uri, issuer),
      basicAuth: !Array.isArray(body.token_endpoint_auth_methods_supported) || body.token_endpoint_auth_methods_supported.includes('client_secret_basic'),
    };
    if (!meta.authorization || !meta.token || !meta.jwks) throw new Error('discovery lacks a usable endpoint');
    discoveries.set(issuer, { at: now(), meta });
    return meta;
  }

  async function readKeys(uri) {
    const { ok, status, body } = await getJson(uri);
    if (!ok || !Array.isArray(body?.keys)) throw new Error(`JWKS answered ${status}`);
    const keys = [];
    for (const jwk of body.keys) {
      if (jwk?.use && jwk.use !== 'sig') continue;
      try { keys.push({ kid: jwk.kid ?? null, alg: jwk.alg ?? null, key: createPublicKey({ key: jwk, format: 'jwk' }) }); } catch (_) { /* not a public key we can use */ }
    }
    jwks.set(uri, { at: now(), keys });
    return keys;
  }

  // The keys that may have signed a token with this header. An unknown `kid` reads the JWKS again:
  // the issuer rotates its signing keys (Dex does, every few hours by default).
  async function keysFor(uri, header) {
    const match = (keys) => keys.filter((k) => (header.kid ? k.kid === header.kid : true) && (!k.alg || k.alg === header.alg));
    const cached = jwks.get(uri);
    if (cached) {
      const found = match(cached.keys);
      if (found.length || now() - cached.at < JWKS_COOLDOWN_MS) return found;
    }
    return match(await readKeys(uri));
  }

  // Where to send the browser. Returns { url, data }: `data` comes back to finish through the core.
  async function start(cfg, { state, redirectUri }) {
    const meta = await discover(cfg.issuer);
    const { verifier, challenge } = pkcePair();
    const nonce = random();
    const url = new URL(meta.authorization);
    const scopes = ['openid', 'email', 'profile', ...(cfg.allowedGroups.length ? ['groups'] : [])];
    for (const [k, v] of Object.entries({
      response_type: 'code', client_id: cfg.clientId, redirect_uri: redirectUri, scope: scopes.join(' '),
      state, nonce, code_challenge: challenge, code_challenge_method: 'S256',
    })) url.searchParams.set(k, v);
    return { url: url.href, data: { verifier, nonce, redirectUri, issuer: cfg.issuer, clientId: cfg.clientId } };
  }

  async function exchange(meta, cfg, data, code, clientSecret) {
    const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: data.redirectUri, code_verifier: data.verifier });
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
    if (clientSecret && meta.basicAuth) headers.Authorization = 'Basic ' + Buffer.from(`${formEncode(cfg.clientId)}:${formEncode(clientSecret)}`).toString('base64');
    else {
      form.set('client_id', cfg.clientId);
      if (clientSecret) form.set('client_secret', clientSecret);
    }
    const { ok, status, body } = await getJson(meta.token, { method: 'POST', headers, body: form.toString() });
    // The provider's error code (`invalid_grant`…) is safe to repeat; its description may not be.
    if (!ok) throw new Error(`token endpoint answered ${status}${typeof body?.error === 'string' ? ` (${body.error.slice(0, 60)})` : ''}`);
    if (typeof body?.id_token !== 'string') throw new Error('token endpoint sent no id_token');
    return body.id_token;
  }

  // The verified claims of an ID token, or null with why.
  async function checkIdToken(meta, cfg, data, idToken) {
    const header = headerOf(idToken);
    if (!header || typeof header.alg !== 'string') return { why: 'unreadable ID token' };
    const keys = await keysFor(meta.jwks, header);
    if (!keys.length) return { why: 'no key of the issuer matches the ID token' };
    let claims = null;
    for (const { key } of keys) {
      claims = verifyJwt(idToken, { key, issuer: cfg.issuer, audience: cfg.clientId, now: Math.floor(now() / 1000) });
      if (claims) break;
    }
    if (!claims) return { why: 'ID token signature, issuer, audience or expiry does not check out' };
    if (claims.nonce !== data.nonce) return { why: 'ID token nonce does not match' };
    // OIDC Core §3.1.3.7: a token for several audiences must name us as its authorized party.
    const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if ((claims.azp !== undefined || auds.length > 1) && claims.azp !== cfg.clientId) return { why: 'ID token azp is not this client' };
    return { claims };
  }

  /**
   * The provider's answer → { ok: true, name } | { ok: false, reason: 'denied'|'failed', why }.
   * `why` is for the log: never a code, token or secret.
   */
  async function finish(cfg, { params, data, clientSecret }) {
    if (!data || data.issuer !== cfg.issuer || data.clientId !== cfg.clientId) return { ok: false, reason: 'failed', why: 'the configuration changed during the sign-in' };
    const error = params.get('error');
    if (error) return { ok: false, reason: 'failed', why: `the provider answered ${error.slice(0, 60)}` };
    const code = params.get('code');
    if (!code) return { ok: false, reason: 'failed', why: 'no code in the callback' };
    const meta = await discover(cfg.issuer);
    const idToken = await exchange(meta, cfg, data, code, clientSecret);
    const { claims, why } = await checkIdToken(meta, cfg, data, idToken);
    if (!claims) return { ok: false, reason: 'failed', why };
    const who = allowed(claims, cfg);
    const name = who.email || (typeof claims.preferred_username === 'string' ? claims.preferred_username : null) || String(claims.sub || '');
    if (!who.ok) return { ok: false, reason: 'denied', why: `${name || 'this account'} is in none of the allowed lists` };
    return { ok: true, name };
  }

  return { start, finish };
}

export { createOidc, allowed, configProblem, pkcePair };
