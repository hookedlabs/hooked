/*
 * server/loginMethods.js — external sign-in methods: the registry, the guard's opening of their
 * routes, the transaction (state, browser binding, single use, expiry), the session it ends in, its
 * attempt limit (apart from the password's), the pairing link a native app's sign-in (`?app=1`) ends
 * on instead of a session, and the registry's drop of a method when its extension
 * stops. auth.json and settings.json live in a
 * tmpdir.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-login-methods-'));
process.env.HOOKED_DATA_DIR = TMP;
const SETTINGS = path.join(TMP, 'settings.json');

let auth, lm;
beforeAll(async () => {
  auth = await import('../server/auth.js');
  lm = await import('../server/loginMethods.js');
});
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

// A new mtime on every write, so auth.js's settings cache sees each change.
let tick = 0;
function setMode(mode) {
  fs.writeFileSync(SETTINGS, JSON.stringify({ auth: mode }));
  const t = new Date(Date.now() + ++tick * 1000);
  fs.utimesSync(SETTINGS, t, t);
}

// Every test comes from its own address: the shared attempt limiter must not leak between them.
let ip = 0;
function ev(url, { cookie = '', from } = {}) {
  const headers = cookie ? { cookie } : {};
  const addr = from || `198.51.100.${++ip}`;
  return { url: new URL(url, 'http://hooked.test'), request: new Request(new URL(url, 'http://hooked.test'), { headers }), getClientAddress: () => addr };
}

const setCookies = (r) => r.headers.getSetCookie();
const cookieValue = (r, name) => {
  const c = setCookies(r).find((x) => x.startsWith(name + '='));
  return c ? c.slice(name.length + 1).split(';')[0] : null;
};
const signinError = (r) => new URL(r.headers.get('location'), 'http://hooked.test').searchParams.get('signin_error');

// A method whose provider is a function of the test: `answer(params, data)` → finish's result.
function fakeMethod(answer = () => ({ ok: true })) {
  const seen = { starts: [], finishes: [] };
  return {
    seen,
    spec: {
      label: 'Fake SSO',
      start: ({ state, callbackPath }) => { seen.starts.push({ state, callbackPath }); return { url: `https://idp.test/auth?state=${state}`, data: { nonce: 'n-' + state.slice(0, 4) } }; },
      finish: ({ params, data }) => { seen.finishes.push({ params, data }); return answer(params, data); },
    },
  };
}

// Start, then come back with the state the provider would echo; `cookie` overrides the browser's.
async function roundTrip(id = 'fake', { cookie, query = '', from, start = '' } = {}) {
  const out = await lm.startExternalLogin(ev(`/api/auth/external/${id}/start${start}`, { from }), id);
  const state = new URL(out.headers.get('location')).searchParams.get('state');
  const tx = cookieValue(out, lm.TX_COOKIE);
  const back = await lm.finishExternalLogin(ev(`/api/auth/external/${id}/callback?state=${state}&code=abc${query}`, { cookie: cookie ?? `${lm.TX_COOKIE}=${tx}`, from }), id);
  return { out, back, state, tx };
}

beforeEach(() => {
  for (const { id } of lm.listLoginMethods()) lm.unregisterLoginMethod(id);
  setMode('login');
});

describe('registry', () => {
  it('lists ids and labels only, and drops a method on unregister', () => {
    lm.registerLoginMethod('fake', fakeMethod().spec);
    expect(lm.listLoginMethods()).toEqual([{ id: 'fake', label: 'Fake SSO' }]);
    expect(lm.unregisterLoginMethod('fake')).toBe(true);
    expect(lm.listLoginMethods()).toEqual([]);
  });

  it('refuses a malformed method', () => {
    const { spec } = fakeMethod();
    expect(() => lm.registerLoginMethod('Bad Id', spec)).toThrow();
    expect(() => lm.registerLoginMethod('fake', { ...spec, label: '  ' })).toThrow('label');
    expect(() => lm.registerLoginMethod('fake', { ...spec, finish: null })).toThrow('start and finish');
  });
});

describe('guardDecision: external sign-in routes', () => {
  const g = (o) => auth.guardDecision({ host: 'hooked.test', ...o });

  // Any id: for a method that is gone, the route only sends the browser back to the sign-in screen.
  it('opens start and callback in login mode, registered method or not', () => {
    expect(g({ mode: 'login', pathname: '/api/auth/external/fake/start' })).toEqual({ allow: true });
    expect(g({ mode: 'login', pathname: '/api/auth/external/gone/callback' })).toEqual({ allow: true });
  });

  it('keeps every other step, and tokens mode, behind the guard', () => {
    expect(g({ mode: 'login', pathname: '/api/auth/external/fake/start/x' })).toMatchObject({ allow: false, status: 401 });
    expect(g({ mode: 'login', pathname: '/api/auth/external/fake/finish' })).toMatchObject({ allow: false, status: 401 });
    expect(g({ mode: 'tokens', pathname: '/api/auth/external/fake/start' })).toMatchObject({ allow: false, status: 401 });
    expect(g({ mode: 'tokens', pathname: '/api/auth/external/fake/callback' })).toMatchObject({ allow: false, status: 401 });
  });

  it('lets anyone read the list of methods', () => {
    expect(g({ mode: 'login', pathname: '/api/auth/methods' })).toEqual({ allow: true });
    expect(g({ mode: 'tokens', pathname: '/api/auth/methods' })).toEqual({ allow: true });
  });
});

describe('start', () => {
  it('sends the browser to the provider with a single state and a Lax transaction cookie', async () => {
    const m = fakeMethod();
    lm.registerLoginMethod('fake', m.spec);
    const r = await lm.startExternalLogin(ev('/api/auth/external/fake/start'), 'fake');
    expect(r.status).toBe(303);
    expect(r.headers.get('location')).toBe(`https://idp.test/auth?state=${m.seen.starts[0].state}`);
    expect(m.seen.starts[0].callbackPath).toBe('/api/auth/external/fake/callback');
    const [c] = setCookies(r);
    expect(c).toMatch(/^hooked_login_tx=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Lax; Path=\/api\/auth\/external\/; Max-Age=600$/);
  });

  it('reuses the browser\'s transaction cookie, so two tabs can sign in at once', async () => {
    lm.registerLoginMethod('fake', fakeMethod().spec);
    const first = await lm.startExternalLogin(ev('/api/auth/external/fake/start'), 'fake');
    const tx = cookieValue(first, lm.TX_COOKIE);
    const second = await lm.startExternalLogin(ev('/api/auth/external/fake/start', { cookie: `${lm.TX_COOKIE}=${tx}` }), 'fake');
    expect(cookieValue(second, lm.TX_COOKIE)).toBe(tx);
  });

  it('goes back to the sign-in screen for an unknown method, or outside login mode', async () => {
    lm.registerLoginMethod('fake', fakeMethod().spec);
    expect(signinError(await lm.startExternalLogin(ev('/x'), 'other'))).toBe('unavailable');
    for (const mode of ['off', 'tokens']) {
      setMode(mode);
      const r = await lm.startExternalLogin(ev('/x'), 'fake');
      expect(r.headers.get('location')).toBe('/?signin_error=unavailable');
      expect(setCookies(r)).toEqual([]);
    }
  });

  it('refuses a method that answers no usable URL, or throws', async () => {
    lm.registerLoginMethod('fake', { label: 'x', start: () => ({ url: 'javascript:alert(1)' }), finish: () => ({ ok: true }) });
    expect(signinError(await lm.startExternalLogin(ev('/x'), 'fake'))).toBe('failed');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    lm.registerLoginMethod('fake', { label: 'x', start: () => { throw new Error('discovery down'); }, finish: () => ({ ok: true }) });
    expect(signinError(await lm.startExternalLogin(ev('/x'), 'fake'))).toBe('failed');
    warn.mockRestore();
  });
});

describe('callback', () => {
  it('opens a Strict session for an accepted identity and hands finish what start kept', async () => {
    const m = fakeMethod();
    lm.registerLoginMethod('fake', m.spec);
    const { back, state } = await roundTrip();
    expect(back.status).toBe(303);
    expect(back.headers.get('location')).toBe('/');
    const session = cookieValue(back, auth.SESSION_COOKIE);
    expect(setCookies(back).find((c) => c.startsWith(auth.SESSION_COOKIE))).toContain('SameSite=Strict');
    expect(auth.sessionPrincipal(session)).toMatchObject({ kind: 'user', id: 'owner', via: 'cookie' });
    expect(m.seen.finishes[0].data).toEqual({ nonce: 'n-' + state.slice(0, 4) });
    expect(m.seen.finishes[0].params.get('code')).toBe('abc');
    // The transaction cookie is cleared.
    expect(setCookies(back).find((c) => c.startsWith(lm.TX_COOKIE))).toContain('Max-Age=0');
  });

  it('refuses a state it never issued, without asking the method', async () => {
    const m = fakeMethod();
    lm.registerLoginMethod('fake', m.spec);
    const r = await lm.finishExternalLogin(ev('/api/auth/external/fake/callback?state=forged&code=abc', { cookie: `${lm.TX_COOKIE}=${'a'.repeat(43)}` }), 'fake');
    expect(signinError(r)).toBe('expired');
    expect(m.seen.finishes).toEqual([]);
  });

  it('refuses a callback from another browser (login CSRF)', async () => {
    const m = fakeMethod();
    lm.registerLoginMethod('fake', m.spec);
    expect(signinError((await roundTrip('fake', { cookie: `${lm.TX_COOKIE}=${'b'.repeat(43)}` })).back)).toBe('expired');
    expect(signinError((await roundTrip('fake', { cookie: '' })).back)).toBe('expired');
    expect(m.seen.finishes).toEqual([]);
  });

  it('uses a state once', async () => {
    lm.registerLoginMethod('fake', fakeMethod().spec);
    const { state, tx, back } = await roundTrip();
    expect(back.headers.get('location')).toBe('/');
    const again = await lm.finishExternalLogin(ev(`/api/auth/external/fake/callback?state=${state}&code=abc`, { cookie: `${lm.TX_COOKIE}=${tx}` }), 'fake');
    expect(signinError(again)).toBe('expired');
  });

  it('refuses a state issued for another method', async () => {
    lm.registerLoginMethod('fake', fakeMethod().spec);
    lm.registerLoginMethod('other', fakeMethod().spec);
    const out = await lm.startExternalLogin(ev('/x'), 'fake');
    const state = new URL(out.headers.get('location')).searchParams.get('state');
    const r = await lm.finishExternalLogin(ev(`/api/auth/external/other/callback?state=${state}`, { cookie: `${lm.TX_COOKIE}=${cookieValue(out, lm.TX_COOKIE)}` }), 'other');
    expect(signinError(r)).toBe('expired');
  });

  it('refuses a state past its ten minutes', async () => {
    lm.registerLoginMethod('fake', fakeMethod().spec);
    const out = await lm.startExternalLogin(ev('/x'), 'fake');
    const state = new URL(out.headers.get('location')).searchParams.get('state');
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now + 10 * 60 * 1000 + 1);
    const r = await lm.finishExternalLogin(ev(`/api/auth/external/fake/callback?state=${state}`, { cookie: `${lm.TX_COOKIE}=${cookieValue(out, lm.TX_COOKIE)}` }), 'fake');
    spy.mockRestore();
    expect(signinError(r)).toBe('expired');
  });

  it('passes on the method\'s refusal as denied or failed, and opens no session', async () => {
    lm.registerLoginMethod('fake', fakeMethod(() => ({ ok: false, reason: 'denied' })).spec);
    const denied = (await roundTrip()).back;
    expect(signinError(denied)).toBe('denied');
    expect(cookieValue(denied, auth.SESSION_COOKIE)).toBeNull();
    lm.registerLoginMethod('fake', fakeMethod(() => ({ ok: false, reason: 'anything' })).spec);
    expect(signinError((await roundTrip()).back)).toBe('failed');
    // A truthy answer that is not { ok: true } is a refusal.
    lm.registerLoginMethod('fake', fakeMethod(() => ({ ok: 'yes' })).spec);
    expect(signinError((await roundTrip()).back)).toBe('failed');
  });

  it('refuses when the method went away while the provider answered (extension switched off)', async () => {
    const m = fakeMethod(() => { lm.unregisterLoginMethod('fake'); return { ok: true }; });
    lm.registerLoginMethod('fake', m.spec);
    const { back } = await roundTrip();
    expect(signinError(back)).toBe('unavailable');
    expect(cookieValue(back, auth.SESSION_COOKIE)).toBeNull();
  });

  it('refuses when the mode left login during the round trip', async () => {
    lm.registerLoginMethod('fake', fakeMethod(() => { setMode('tokens'); return { ok: true }; }).spec);
    expect(signinError((await roundTrip()).back)).toBe('unavailable');
  });

  it('refuses outside login mode before reading the state', async () => {
    const m = fakeMethod();
    lm.registerLoginMethod('fake', m.spec);
    const out = await lm.startExternalLogin(ev('/x'), 'fake');
    const state = new URL(out.headers.get('location')).searchParams.get('state');
    for (const mode of ['off', 'tokens']) {
      setMode(mode);
      const r = await lm.finishExternalLogin(ev(`/api/auth/external/fake/callback?state=${state}`, { cookie: `${lm.TX_COOKIE}=${cookieValue(out, lm.TX_COOKIE)}` }), 'fake');
      expect(signinError(r)).toBe('unavailable');
    }
    expect(m.seen.finishes).toEqual([]);
  });

  it('limits refusals after a valid transaction on its own counter, and stops starting past it', async () => {
    lm.registerLoginMethod('fake', fakeMethod(() => ({ ok: false, reason: 'denied' })).spec);
    const from = '203.0.113.77';
    for (let i = 0; i < 10; i++) expect(signinError((await roundTrip('fake', { from })).back)).toBe('denied');
    expect(signinError(await lm.startExternalLogin(ev('/x', { from }), 'fake'))).toBe('rate_limited');
    expect(signinError(await lm.finishExternalLogin(ev('/x?state=s', { from }), 'fake'))).toBe('rate_limited');
    // The password login is not affected.
    expect(auth.loginAllowed(from).allowed).toBe(true);
  });

  // Any page the user opens can fire the callback (a GET): its forged requests must neither count
  // nor lock the password fallback out.
  it('does not count forged callbacks, and leaves the password usable', async () => {
    lm.registerLoginMethod('fake', fakeMethod().spec);
    const from = '203.0.113.78';
    for (let i = 0; i < 30; i++) {
      expect(signinError(await lm.finishExternalLogin(ev(`/api/auth/external/fake/callback?state=forged${i}&code=x`, { from }), 'fake'))).toBe('expired');
    }
    expect(auth.loginAllowed(from)).toEqual({ allowed: true, retryAfter: 0 });
    // Nor its own limit: the real user can still sign in from there.
    expect((await roundTrip('fake', { from })).back.headers.get('location')).toBe('/');
  });

  it('keeps the two limits apart in both directions', async () => {
    const from = '203.0.113.79';
    // Password failures do not stop an external sign-in...
    for (let i = 0; i < 10; i++) auth.noteLoginFailure(from);
    expect(auth.loginAllowed(from).allowed).toBe(false);
    lm.registerLoginMethod('fake', fakeMethod().spec);
    expect((await roundTrip('fake', { from })).back.headers.get('location')).toBe('/');
    // ...and its success does not clear them.
    expect(auth.loginAllowed(from).allowed).toBe(false);
  });
});

describe('the extension registry drops a method with its extension', () => {
  it('registers only while running, and unregisters on switch-off', async () => {
    const ext = await import('../server/extensions.js');
    const { readSettings, writeSettings } = await import('../server/settings.js');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-login-ext-'));
    const dir = path.join(root, 'signin');
    fs.mkdirSync(path.join(dir, 'server'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'extension.json'), JSON.stringify({ id: 'signin', label: 'Sign-in', api: 1, default: true }));
    // api.js loads even while the extension is off: registering from there must fail.
    fs.writeFileSync(path.join(dir, 'api.js'), "export default (ctx) => { try { ctx.registerLoginMethod({ label: 'early', start() {}, finish() {} }); globalThis.__earlyRegistered = true; } catch (_) { globalThis.__earlyRegistered = false; } return {}; };");
    fs.writeFileSync(path.join(dir, 'server', 'index.js'), "export default { start(ctx) { ctx.registerLoginMethod({ label: 'Sign in', start: () => ({ url: 'https://idp.test/' }), finish: () => ({ ok: true }) }); } };");
    process.env.HOOKED_BUNDLED_EXTENSIONS_DIR = root;
    process.env.HOOKED_EXTENSIONS_DIR = path.join(root, 'none');
    try {
      await ext.bootExtensions({ service: false, watch: false });
      expect(globalThis.__earlyRegistered).toBe(false);
      expect(lm.listLoginMethods().map((m) => m.id)).toContain('signin');
      writeSettings({ ...readSettings(), extensions: { signin: false } });
      ext.applyExtensionSettings();
      expect(lm.listLoginMethods().map((m) => m.id)).not.toContain('signin');
    } finally {
      delete process.env.HOOKED_BUNDLED_EXTENSIONS_DIR;
      delete process.env.HOOKED_EXTENSIONS_DIR;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('a native app signs in with ?app=1', () => {
  let pairing;
  beforeAll(async () => { pairing = await import('../server/pairing.js'); });
  beforeEach(() => { pairing._resetPairing(); });

  const location = (r) => r.headers.get('location');

  it('ends on a pairing link, not a session', async () => {
    const m = fakeMethod();
    lm.registerLoginMethod('fake', m.spec);
    const { back } = await roundTrip('fake', { start: '?app=1&name=Quentin%27s%20iPhone' });
    const u = new URL(location(back));
    expect(u.protocol).toBe('hooked:');
    expect(u.host).toBe('connect');
    expect(u.searchParams.get('host')).toBe('hooked.test');
    expect(u.searchParams.get('code')).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    // The browser the app threw away must not carry a session.
    expect(cookieValue(back, auth.SESSION_COOKIE)).toBe(null);
    // And the transaction cookie is cleared.
    expect(setCookies(back).some((c) => c.startsWith(lm.TX_COOKIE + '=;'))).toBe(true);
  });

  it('the code it carries buys a device token that can drive, once', async () => {
    const m = fakeMethod();
    lm.registerLoginMethod('fake', m.spec);
    const { back } = await roundTrip('fake', { start: '?app=1&name=Pixel' });
    const code = new URL(location(back)).searchParams.get('code');
    const created = [];
    const createToken = ({ name, scopes }) => {
      created.push({ name, scopes });
      return { token: 'hkd_x', id: 'id1', name, scopes };
    };
    const first = pairing.exchangePairCode({ code }, { createToken });
    expect(first.status).toBe(200);
    expect(first.body.token).toBe('hkd_x');
    expect(created[0]).toEqual({ name: 'Pixel', scopes: ['read', 'drive'] });
    // Single use: the same code again is worthless.
    expect(pairing.exchangePairCode({ code }, { createToken }).status).toBe(401);
  });

  it('a refused sign-in comes back on the app scheme, with the same fixed words', async () => {
    lm.registerLoginMethod('fake', fakeMethod(() => ({ ok: false, reason: 'denied' })).spec);
    const { back } = await roundTrip('fake', { start: '?app=1' });
    expect(location(back)).toBe('hooked://connect?error=denied');
  });

  it('an unknown method sends the app back on its own scheme too', async () => {
    const r = await lm.startExternalLogin(ev('/api/auth/external/nope/start?app=1'), 'nope');
    expect(location(r)).toBe('hooked://connect?error=unavailable');
    // The browser still gets the web screen.
    expect(signinError(await lm.startExternalLogin(ev('/api/auth/external/nope/start'), 'nope'))).toBe('unavailable');
  });

  it('without ?app=1 nothing changes: a session, on /', async () => {
    lm.registerLoginMethod('fake', fakeMethod().spec);
    const { back } = await roundTrip('fake');
    expect(location(back)).toBe('/');
    expect(cookieValue(back, auth.SESSION_COOKIE)).toBeTruthy();
  });

  it('app is remembered from the transaction, not the callback', async () => {
    lm.registerLoginMethod('fake', fakeMethod().spec);
    // The provider echoes only `state`: a forged `app=1` on the callback changes nothing.
    const { back } = await roundTrip('fake', { query: '&app=1' });
    expect(location(back)).toBe('/');
    expect(cookieValue(back, auth.SESSION_COOKIE)).toBeTruthy();
  });
});
