/*
 * The oidc extension against a fake issuer (node:http on loopback): discovery, JWKS, a token
 * endpoint that checks the code, PKCE, redirect_uri and client authentication, and ID tokens signed
 * RS256 with keys the test can rotate. The core's verifyJwt and secret references are the real ones.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, generateKeyPairSync, sign as cryptoSign, randomBytes } from 'node:crypto';
import { createOidc, allowed } from '../lib/oidc.js';
import extension from '../server/index.js';
import { verifyJwt } from '../../../server/proxyAuth.js';
import { resolveSecretMap } from '../../../server/secretValues.js';

const CLIENT_ID = 'hooked';
const SECRET = randomBytes(12).toString('base64url');
const REDIRECT = 'https://hooked.test/api/auth/external/oidc/callback';

const newKey = (kid) => ({ kid, ...generateKeyPairSync('rsa', { modulusLength: 2048 }) });

// The fake issuer's state, reset before each test.
const idp = {
  url: '',
  keys: [],          // published in the JWKS
  signWith: null,    // the key ID tokens are signed with
  codes: new Map(),  // code → { challenge, redirectUri, nonce }
  claims: {},        // merged into every ID token
  jwksReads: 0,
  discovery: {},     // merged into the discovery document
  tokenAuth: null,   // how the last token request authenticated
};

function idToken(nonce) {
  const t = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: idp.signWith.kid };
  const claims = { iss: idp.url, aud: CLIENT_ID, sub: 'user-1', iat: t, exp: t + 300, nonce, email: 'owner@example.com', email_verified: true, ...idp.claims };
  const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const input = `${part(header)}.${part(claims)}`;
  return `${input}.${cryptoSign('sha256', Buffer.from(input), idp.signWith.privateKey).toString('base64url')}`;
}

function readBody(req) {
  return new Promise((resolve) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => resolve(b)); });
}

const server = http.createServer(async (req, res) => {
  const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  const url = new URL(req.url, idp.url);
  if (url.pathname === '/.well-known/openid-configuration') {
    return send(200, {
      issuer: idp.url, authorization_endpoint: `${idp.url}/auth`, token_endpoint: `${idp.url}/token`, jwks_uri: `${idp.url}/keys`,
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'], ...idp.discovery,
    });
  }
  if (url.pathname === '/keys') {
    idp.jwksReads++;
    return send(200, { keys: idp.keys.map((k) => ({ ...k.publicKey.export({ format: 'jwk' }), kid: k.kid, use: 'sig', alg: 'RS256' })) });
  }
  if (url.pathname === '/token' && req.method === 'POST') {
    const form = new URLSearchParams(await readBody(req));
    const basic = /^Basic (.+)$/.exec(req.headers.authorization || '')?.[1];
    const [id, secret] = basic ? Buffer.from(basic, 'base64').toString().split(':').map(decodeURIComponent) : [form.get('client_id'), form.get('client_secret')];
    idp.tokenAuth = basic ? 'basic' : (secret ? 'post' : 'none');
    if (id !== CLIENT_ID || (secret ?? '') !== (idp.expectSecret ?? SECRET)) return send(401, { error: 'invalid_client', error_description: 'secret ' + secret });
    const grant = idp.codes.get(form.get('code'));
    idp.codes.delete(form.get('code'));
    if (!grant || form.get('redirect_uri') !== grant.redirectUri) return send(400, { error: 'invalid_grant' });
    const challenge = createHash('sha256').update(form.get('code_verifier') || '').digest('base64url');
    if (challenge !== grant.challenge) return send(400, { error: 'invalid_grant', error_description: 'PKCE' });
    return send(200, { access_token: 'at', token_type: 'bearer', id_token: idToken(grant.nonce) });
  }
  send(404, {});
});

// What the user's browser does at the provider: approve, and come back with a code.
function approve(authorizeUrl) {
  const u = new URL(authorizeUrl);
  expect(u.searchParams.get('code_challenge_method')).toBe('S256');
  const code = randomBytes(8).toString('hex');
  idp.codes.set(code, { challenge: u.searchParams.get('code_challenge'), redirectUri: u.searchParams.get('redirect_uri'), nonce: u.searchParams.get('nonce') });
  return new URLSearchParams({ code, state: u.searchParams.get('state') });
}

let oidc;
let clock;
const cfg = (o = {}) => ({ issuer: idp.url, clientId: CLIENT_ID, allowedEmails: ['owner@example.com'], allowedGroups: [], ...o });

// One sign-in, start to finish; `tamper(params, data)` may change the way back.
async function signIn(c = cfg(), { tamper, clientSecret = SECRET } = {}) {
  const { url, data } = await oidc.start(c, { state: 'st', redirectUri: REDIRECT });
  const params = approve(url);
  tamper?.(params, data);
  return oidc.finish(c, { params, data, clientSecret });
}

beforeAll(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  idp.url = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server.close());

beforeEach(() => {
  const key = newKey('k1');
  Object.assign(idp, { keys: [key], signWith: key, claims: {}, discovery: {}, jwksReads: 0, expectSecret: undefined });
  clock = Date.now();
  oidc = createOidc({ verifyJwt, now: () => clock });
});

describe('the authorize URL', () => {
  it('asks for a code with PKCE S256, a nonce, the state and the exact redirect URI', async () => {
    const { url, data } = await oidc.start(cfg(), { state: 'st', redirectUri: REDIRECT });
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe(`${idp.url}/auth`);
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT, state: 'st', scope: 'openid email profile', code_challenge_method: 'S256', nonce: data.nonce });
    expect(u.searchParams.get('code_challenge')).toBe(createHash('sha256').update(data.verifier).digest('base64url'));
  });

  it('asks for groups only when a group may sign in', async () => {
    const { url } = await oidc.start(cfg({ allowedGroups: ['admins'] }), { state: 'st', redirectUri: REDIRECT });
    expect(new URL(url).searchParams.get('scope')).toBe('openid email profile groups');
  });

  it('refuses a discovery document that names another issuer', async () => {
    idp.discovery = { issuer: 'https://evil.test' };
    await expect(oidc.start(cfg(), { state: 'st', redirectUri: REDIRECT })).rejects.toThrow('another issuer');
  });

  it('refuses an http endpoint from an https issuer', async () => {
    // The fake issuer is http, so check the rule through a document served for an https issuer name.
    const https = createOidc({ verifyJwt, fetch: async () => new Response(JSON.stringify({ issuer: 'https://idp.test', authorization_endpoint: 'http://idp.test/auth', token_endpoint: 'https://idp.test/token', jwks_uri: 'https://idp.test/keys' })) });
    await expect(https.start(cfg({ issuer: 'https://idp.test' }), { state: 'st', redirectUri: REDIRECT })).rejects.toThrow('usable endpoint');
  });
});

describe('finish', () => {
  it('accepts an allowed, verified e-mail, authenticating with client_secret_basic', async () => {
    expect(await signIn()).toEqual({ ok: true, name: 'owner@example.com' });
    expect(idp.tokenAuth).toBe('basic');
  });

  it('sends the secret in the body when the provider does not take basic, and none for a public client', async () => {
    idp.discovery = { token_endpoint_auth_methods_supported: ['client_secret_post'] };
    expect((await signIn()).ok).toBe(true);
    expect(idp.tokenAuth).toBe('post');
    idp.expectSecret = '';
    oidc = createOidc({ verifyJwt, now: () => clock });
    expect((await signIn(cfg(), { clientSecret: '' })).ok).toBe(true);
    expect(idp.tokenAuth).toBe('none');
  });

  it('fails a wrong secret without repeating what the provider said about it', async () => {
    const out = await signIn(cfg(), { clientSecret: 'wrong' }).catch((e) => e);
    expect(String(out.message)).toBe('token endpoint answered 401 (invalid_client)');
    expect(String(out.message)).not.toContain('wrong');
  });

  it('fails when PKCE does not check out', async () => {
    const out = await signIn(cfg(), { tamper: (_, data) => { data.verifier = 'x'.repeat(43); } }).catch((e) => e);
    expect(out.message).toContain('invalid_grant');
  });

  it('fails a nonce that is not the one sent', async () => {
    expect(await signIn(cfg(), { tamper: (_, data) => { data.nonce = 'other'; } })).toMatchObject({ ok: false, reason: 'failed', why: 'ID token nonce does not match' });
  });

  it('fails a token for another audience, or from another issuer', async () => {
    idp.claims = { aud: 'someone-else' };
    expect(await signIn()).toMatchObject({ ok: false, reason: 'failed' });
    idp.claims = { iss: 'https://evil.test' };
    expect(await signIn()).toMatchObject({ ok: false, reason: 'failed' });
  });

  it('fails a token signed by a key the issuer does not publish, even under a known kid', async () => {
    idp.signWith = newKey('k1');
    expect(await signIn()).toMatchObject({ ok: false, reason: 'failed', why: expect.stringContaining('signature') });
  });

  it('fails an expired token', async () => {
    idp.claims = { exp: Math.floor(Date.now() / 1000) - 3600 };
    expect(await signIn()).toMatchObject({ ok: false, reason: 'failed' });
  });

  it('fails a token for several audiences that does not name this client as azp', async () => {
    idp.claims = { aud: [CLIENT_ID, 'other'] };
    expect(await signIn()).toMatchObject({ ok: false, why: 'ID token azp is not this client' });
    idp.claims = { aud: [CLIENT_ID, 'other'], azp: CLIENT_ID };
    expect((await signIn()).ok).toBe(true);
  });

  it('reads the JWKS again when the issuer rotates its key', async () => {
    expect((await signIn()).ok).toBe(true);
    expect(idp.jwksReads).toBe(1);
    const next = newKey('k2');
    idp.keys = [next];
    idp.signWith = next;
    clock += 11_000;
    expect((await signIn()).ok).toBe(true);
    expect(idp.jwksReads).toBe(2);
    // A known kid does not read it again.
    expect((await signIn()).ok).toBe(true);
    expect(idp.jwksReads).toBe(2);
  });

  it('does not read the JWKS more than once per cooldown for unknown kids', async () => {
    expect((await signIn()).ok).toBe(true);
    idp.signWith = newKey('made-up');
    expect(await signIn()).toMatchObject({ ok: false, why: 'no key of the issuer matches the ID token' });
    expect(await signIn()).toMatchObject({ ok: false });
    expect(idp.jwksReads).toBe(1);
  });

  it('passes on a provider error, and a callback without a code', async () => {
    expect(await oidc.finish(cfg(), { params: new URLSearchParams({ error: 'access_denied' }), data: { issuer: idp.url, clientId: CLIENT_ID } })).toMatchObject({ ok: false, reason: 'failed', why: 'the provider answered access_denied' });
    expect(await oidc.finish(cfg(), { params: new URLSearchParams(), data: { issuer: idp.url, clientId: CLIENT_ID } })).toMatchObject({ ok: false, why: 'no code in the callback' });
  });

  it('fails when the issuer or client changed between start and finish', async () => {
    const { data } = await oidc.start(cfg(), { state: 'st', redirectUri: REDIRECT });
    expect(await oidc.finish(cfg({ clientId: 'other' }), { params: new URLSearchParams({ code: 'c' }), data })).toMatchObject({ ok: false, reason: 'failed' });
  });
});

describe('who may sign in', () => {
  it('denies everyone when both lists are empty', async () => {
    expect(await signIn(cfg({ allowedEmails: [], allowedGroups: [] }))).toMatchObject({ ok: false, reason: 'denied' });
  });

  it('counts an e-mail only when it is verified', async () => {
    idp.claims = { email_verified: false };
    expect(await signIn()).toMatchObject({ ok: false, reason: 'denied' });
    idp.claims = { email_verified: 'true' };
    expect(await signIn()).toMatchObject({ ok: false, reason: 'denied' });
  });

  it('denies an e-mail not in the list, and compares e-mails without case', async () => {
    idp.claims = { email: 'someone@example.com' };
    expect(await signIn()).toMatchObject({ ok: false, reason: 'denied' });
    idp.claims = { email: 'Owner@Example.com' };
    expect((await signIn()).ok).toBe(true);
  });

  it('accepts a member of an allowed group, verified e-mail or not', async () => {
    idp.claims = { email_verified: false, groups: ['staff', 'admins'] };
    expect((await signIn(cfg({ allowedEmails: [], allowedGroups: ['admins'] }))).ok).toBe(true);
    expect(allowed({ groups: ['staff'] }, { allowedEmails: [], allowedGroups: ['admins'] }).ok).toBe(false);
  });
});

describe('the extension', () => {
  // A ctx with what the extension uses, and the method it registers.
  function fakeCtx(values) {
    const ctx = {
      registered: null, logs: [],
      settings: () => values,
      verifyJwt, resolveSecretMap,
      publicOrigin: () => 'https://hooked.test',
      registerLoginMethod(spec) { ctx.registered = spec; },
      unregisterLoginMethod() { ctx.registered = null; },
      log: (m) => ctx.logs.push(m),
    };
    return ctx;
  }
  const base = () => ({ 'oidc.issuer': idp.url, 'oidc.clientId': CLIENT_ID, 'oidc.label': 'Sign in with Dex', 'oidc.allowedEmails': ['owner@example.com'], 'oidc.allowedGroups': [], 'oidc.publicUrl': '' });

  it('registers no button until an issuer and a client id are set, and follows the settings', () => {
    const values = { ...base(), 'oidc.issuer': '' };
    const ctx = fakeCtx(values);
    extension.start(ctx);
    expect(ctx.registered).toBeNull();
    values['oidc.issuer'] = idp.url;
    extension.applySettings();
    expect(ctx.registered.label).toBe('Sign in with Dex');
    extension.stop();
    expect(ctx.registered).toBeNull();
  });

  it('signs in with the secret read from a file, back to the public URL, and logs no secret', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-oidc-'));
    fs.writeFileSync(path.join(dir, 'secret'), SECRET + '\n');
    const ctx = fakeCtx({ ...base(), 'oidc.clientSecret': `file:${path.join(dir, 'secret')}`, 'oidc.publicUrl': 'https://public.test' });
    extension.start(ctx);
    const { url, data } = await ctx.registered.start({ state: 'st', callbackPath: '/api/auth/external/oidc/callback', request: new Request('http://x/') });
    expect(new URL(url).searchParams.get('redirect_uri')).toBe('https://public.test/api/auth/external/oidc/callback');
    expect(await ctx.registered.finish({ params: approve(url), data })).toEqual({ ok: true, name: 'owner@example.com' });
    expect(ctx.logs.join('\n')).not.toContain(SECRET);
    extension.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('refuses with failed when the secret reference resolves to nothing', async () => {
    const ctx = fakeCtx({ ...base(), 'oidc.clientSecret': 'env:HOOKED_OIDC_TEST_UNSET' });
    extension.start(ctx);
    const { url, data } = await ctx.registered.start({ state: 'st', callbackPath: '/cb', request: new Request('http://x/') });
    expect(await ctx.registered.finish({ params: approve(url), data })).toMatchObject({ ok: false, reason: 'failed' });
    expect(ctx.logs.at(-1)).toContain('$HOOKED_OIDC_TEST_UNSET is not set');
    extension.stop();
  });
});
