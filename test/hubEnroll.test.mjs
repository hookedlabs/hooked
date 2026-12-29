/*
 * Node-side enrollment (scripts/hub/enroll.js, behind `mise run hub-join|hub-status|hub-leave` and the
 * container entrypoint): against a temporary HOOKED_DATA_DIR and stub node:http servers playing the
 * hub and the local hooked. The node extension (hookedlabs/hooked-ext-node) reads the hub.json it
 * writes; that side is tested there, on the same shapes.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
// Test credentials are generated per run: no literal in the repo looks like a secret.
const fake = (prefix = '') => prefix + randomBytes(9).toString('base64url');
const NODE_TOKEN = fake('hkn_');
import { parseArgs, parseAllow, UsageError, writeFileAtomic, localCandidates, enableFlagViaApi, enableFlagInFile, runJoin, runStatus, runLeave, directUrlProblem } from '../scripts/hub/enroll.js';
import { hubUrlProblem } from '../scripts/hub/hubUrl.js';

// A stub server: `routes['METHOD /path'] = (req, body) => [status, json]`; records every request.
async function stub(routes) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch (_) { body = raw; }
      calls.push({ method: req.method, url: req.url, headers: req.headers, body });
      const h = routes[`${req.method} ${req.url}`];
      const [status, payload] = h ? h(req, body) : [404, { error: 'not found' }];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((r) => server.close(r)) };
}

// A port nothing listens on.
async function deadPort() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

// A local hooked: settings with featureFlags and extensions, /api/node/info answering while the node
// extension is on, with a tunnel after a settings POST.
function localHooked({ auth = null, flags = { dockActions: true }, extensions = {}, tunnel = 'connected' } = {}) {
  const state = { settings: { theme: 'x', featureFlags: { ...flags }, extensions: { ...extensions } }, posted: [] };
  const authed = (req) => !auth || req.headers.authorization === `Bearer ${auth}`;
  const routes = {
    'GET /api/settings': (req) => (authed(req) ? [200, state.settings] : [401, { error: 'unauthorized' }]),
    'POST /api/settings': (req, body) => {
      if (!authed(req)) return [401, { error: 'unauthorized' }];
      state.posted.push(body);
      state.settings = { ...state.settings, ...body }; // shallow merge, like writeSettings
      return [200, { ok: true, settings: state.settings }];
    },
    'GET /api/node/info': () => (state.settings.extensions?.node
      ? [200, { id: 'n', hub: state.posted.length ? { url: 'h', status: tunnel, lastContact: 1700000000000 } : null }]
      : [404, { error: 'not found' }]),
  };
  return { routes, state };
}

const hubRoutes = (over = {}) => ({
  'POST /api/hub/enroll': (req, body) => [200, { ok: true, nodeId: body.nodeId, token: NODE_TOKEN }],
  'POST /api/hub/tunnel/leave': () => [200, { ok: true }],
  ...over,
});

let dir, env, out, servers;
const lines = () => out.join('\n');
const io = () => ({ env, out: (s) => out.push(s), err: (s) => out.push(s), hostname: 'MyBox', pollTimeoutMs: 2000, pollIntervalMs: 50 });
const mode = (f) => fs.statSync(f).mode & 0o777;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-enroll-'));
  env = { HOOKED_DATA_DIR: dir, HOOKED_PORT: String(await deadPort()) };
  out = [];
  servers = [];
});
afterEach(async () => {
  await Promise.all(servers.map((s) => s.close()));
  fs.rmSync(dir, { recursive: true, force: true });
});
const serve = async (routes) => { const s = await stub(routes); servers.push(s); return s; };

describe('parseArgs', () => {
  const spec = { code: 'string', force: 'boolean' };
  it('reads positionals, `--x v`, `--x=v` and booleans', () => {
    expect(parseArgs(['https://h', '--code', 'AB-CD', '--force'], spec)).toEqual({ positional: ['https://h'], flags: { code: 'AB-CD', force: true } });
    expect(parseArgs(['--code=AB'], spec).flags.code).toBe('AB');
  });
  it('refuses unknown flags and missing values', () => {
    expect(() => parseArgs(['--nope'], spec)).toThrow(UsageError);
    expect(() => parseArgs(['--code'], spec)).toThrow(/needs a value/);
    expect(() => parseArgs(['--code', '--force'], spec)).toThrow(/needs a value/);
  });
});

describe('hub URL rule (shared with the node extension)', () => {
  it('takes https and loopback http only', () => {
    expect(hubUrlProblem('https://hub.example')).toBeNull();
    expect(hubUrlProblem('http://127.0.0.1:4190')).toBeNull();
    expect(hubUrlProblem('http://[::1]:1')).toBeNull();
    expect(hubUrlProblem('http://hub.example')).toMatch(/plain http/);
  });
});

describe('--allow and the cluster rule (Che workspaces)', () => {
  it('turns on the named allow keys only', () => {
    expect(parseAllow(undefined).allow).toEqual({ terminal: false, runCommand: false, launch: false, bypassPermissions: false });
    expect(parseAllow('launch').allow).toEqual({ terminal: false, runCommand: false, launch: true, bypassPermissions: false });
    expect(parseAllow('launch,nope').error).toMatch(/nope/);
  });
  it('accepts plain http to a cluster Service with HOOKED_HUB_CLUSTER_HTTP=1', () => {
    expect(hubUrlProblem('http://hooked.ns.svc:4123')).toMatch(/plain http/);
    expect(hubUrlProblem('http://hooked.ns.svc:4123', { cluster: true })).toBeNull();
    expect(hubUrlProblem('http://hooked.ns.svc.cluster.local:4123', { cluster: true })).toBeNull();
    expect(hubUrlProblem('http://hub.example', { cluster: true })).toMatch(/plain http/);
  });
});

describe('writeFileAtomic', () => {
  it('writes 0600 and leaves no temporary file', () => {
    const f = path.join(dir, 'sub', 'x.json');
    writeFileAtomic(f, 'a');
    writeFileAtomic(f, 'b');
    expect(fs.readFileSync(f, 'utf8')).toBe('b');
    expect(mode(f)).toBe(0o600);
    expect(fs.readdirSync(path.dirname(f))).toEqual(['x.json']);
  });
});

describe('localCandidates', () => {
  it('uses --local-url alone, else both loopback families on HOOKED_PORT', () => {
    expect(localCandidates({ localUrl: 'http://localhost:9/', env })).toEqual(['http://localhost:9']);
    expect(localCandidates({ env: { HOOKED_PORT: '5' } })).toEqual(['http://localhost:5', 'http://127.0.0.1:5', 'http://[::1]:5']);
  });
});

describe('switching the node extension on', () => {
  it('POSTs the FULL extensions and featureFlags objects, with Origin and the bearer token', async () => {
    const lh = localHooked({ auth: 'tok' });
    const s = await serve(lh.routes);
    const r = await enableFlagViaApi([s.url], { env: { HOOKED_TOKEN: 'tok' } });
    expect(r).toEqual({ applied: true, base: s.url });
    expect(lh.state.posted).toEqual([{ featureFlags: { dockActions: true }, extensions: { node: true } }]);
    const post = s.calls.find((c) => c.method === 'POST');
    expect(post.headers.origin).toBe(s.url);
    expect(post.headers.authorization).toBe('Bearer tok');
  });

  it('reports an auth refusal and an unreachable hooked', async () => {
    const s = await serve(localHooked({ auth: 'tok' }).routes);
    expect((await enableFlagViaApi([s.url], { env: {} })).authBlocked).toBe(true);
    expect((await enableFlagViaApi([`http://127.0.0.1:${env.HOOKED_PORT}`], { env: {} })).unreachable).toBeTruthy();
  });

  it('edits settings.json in place, keeping every other key', () => {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ theme: 'dark', featureFlags: { dockActions: true } }));
    const f = enableFlagInFile(env);
    expect(JSON.parse(fs.readFileSync(f, 'utf8'))).toEqual({ theme: 'dark', featureFlags: { dockActions: true }, extensions: { node: true } });
    expect(mode(f)).toBe(0o600);
  });
});

describe('hub-join', () => {
  it('enrolls, writes hub.json + token 0600, turns the flag on live and waits for the tunnel', async () => {
    const hub = await serve(hubRoutes());
    const lh = localHooked();
    const local = await serve(lh.routes);
    const code = await runJoin([hub.url + '/', '--code', 'ABCD-EFGH', '--local-url', local.url], io());
    expect(code).toBe(0);
    // No --label: the hub keeps the label typed when the code was created (or the node id).
    expect(hub.calls[0].body).toEqual({ code: 'ABCD-EFGH', nodeId: 'mybox' });
    const hubFile = path.join(dir, 'hub.json');
    const tokenFile = path.join(dir, 'hub-token');
    expect(JSON.parse(fs.readFileSync(hubFile, 'utf8'))).toEqual({
      nodeId: 'mybox', hubUrl: hub.url, tokenFile, tunnel: true, localUrl: local.url,
      allow: { terminal: false, runCommand: false, launch: false, bypassPermissions: false },
    });
    expect(fs.readFileSync(tokenFile, 'utf8').trim()).toBe(NODE_TOKEN);
    expect(mode(hubFile)).toBe(0o600);
    expect(mode(tokenFile)).toBe(0o600);
    expect(lh.state.settings.featureFlags).toEqual({ dockActions: true });
    expect(lh.state.settings.extensions).toEqual({ node: true });
    expect(lines()).toMatch(/Tunnel connected/);
  });

  it('--allow and --drive: a Che workspace that lets the hub launch and turns remote driving on', async () => {
    const hub = await serve(hubRoutes());
    const lh = localHooked();
    const local = await serve(lh.routes);
    expect(await runJoin([hub.url, '--code', 'ABCD-EFGH', '--local-url', local.url, '--allow', 'launch', '--drive'], io())).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'hub.json'), 'utf8')).allow).toEqual({ terminal: false, runCommand: false, launch: true, bypassPermissions: false });
    expect(lh.state.settings.featureFlags).toEqual({ dockActions: true, multiMachineDrive: true });
    expect(lh.state.settings.extensions).toEqual({ node: true });
    expect(await runJoin([hub.url, '--code', 'ABCD-EFGH', '--allow', 'root'], io())).toBe(2);
  });

  it('refuses a plain-http hub, a missing code and a bad name without calling anything', async () => {
    expect(await runJoin(['http://hub.example', '--code', 'X'], io())).toBe(2);
    expect(await runJoin(['https://hub.example'], io())).toBe(2);
    expect(await runJoin(['https://hub.example', '--code', 'X', '--name', 'Bad Name!'], io())).toBe(2);
    expect(fs.existsSync(path.join(dir, 'hub.json'))).toBe(false);
  });

  it('refuses to replace an enrollment with another hub unless --force', async () => {
    fs.writeFileSync(path.join(dir, 'hub.json'), JSON.stringify({ nodeId: 'old', hubUrl: 'https://other.example' }));
    const hub = await serve(hubRoutes());
    expect(await runJoin([hub.url, '--code', 'X'], io())).toBe(1);
    expect(lines()).toMatch(/already enrolled with https:\/\/other\.example/);
    expect(hub.calls).toHaveLength(0);
    expect(await runJoin([hub.url, '--code', 'X', '--force'], io())).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'hub.json'), 'utf8')).hubUrl).toBe(hub.url);
  });

  it('surfaces the hub\'s refusal and writes nothing', async () => {
    const hub = await serve(hubRoutes({ 'POST /api/hub/enroll': () => [409, { error: 'node id taken' }] }));
    expect(await runJoin([hub.url, '--code', 'X'], io())).toBe(1);
    expect(lines()).toMatch(/already taken.*--name.*node id taken/);
    expect(fs.existsSync(path.join(dir, 'hub.json'))).toBe(false);
    const hub2 = await serve(hubRoutes({ 'POST /api/hub/enroll': () => [401, { error: 'bad code' }] }));
    expect(await runJoin([hub2.url, '--code', 'X'], io())).toBe(1);
    expect(lines()).toMatch(/code was refused.*bad code/);
    expect(await runJoin([`http://127.0.0.1:${env.HOOKED_PORT}`, '--code', 'X'], io())).toBe(1);
    expect(lines()).toMatch(/cannot reach the hub/);
  });

  it('falls back to settings.json when hooked is not running', async () => {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ theme: 'dark', featureFlags: { showPanels: true } }));
    const hub = await serve(hubRoutes());
    expect(await runJoin([hub.url, '--code', 'X'], io())).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'))).toEqual({ theme: 'dark', featureFlags: { showPanels: true }, extensions: { node: true } });
    expect(lines()).toMatch(/not reachable.*\n.*service-restart/);
  });

  it('falls back to settings.json when auth refuses the call, and says to set HOOKED_TOKEN', async () => {
    const hub = await serve(hubRoutes());
    const lh = localHooked({ auth: 'tok' });
    const local = await serve(lh.routes);
    expect(await runJoin([hub.url, '--code', 'X', '--local-url', local.url], io())).toBe(0);
    expect(lh.state.posted).toHaveLength(0);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).extensions.node).toBe(true);
    expect(lines()).toMatch(/HOOKED_TOKEN/);
  });
});

describe('hub-status', () => {
  it('summarises hub.json and exits 0 only when the tunnel is connected', async () => {
    expect(await runStatus([], io())).toBe(1);
    expect(lines()).toMatch(/Not enrolled/);
    const lh = localHooked({ extensions: { node: true } });
    lh.state.posted.push({});
    const local = await serve(lh.routes);
    fs.writeFileSync(path.join(dir, 'hub-token'), 't');
    fs.writeFileSync(path.join(dir, 'hub.json'), JSON.stringify({ nodeId: 'n', hubUrl: 'https://h', tokenFile: path.join(dir, 'hub-token'), localUrl: local.url, allow: { terminal: true } }));
    out = [];
    expect(await runStatus([], io())).toBe(0);
    expect(lines()).toMatch(/Hub: +https:\/\/h/);
    expect(lines()).toMatch(/\(present\)/);
    expect(lines()).toMatch(/Allow: +terminal/);
    expect(lines()).toMatch(/Tunnel: +connected \(last contact 2023-/);
  });
});

describe('hub-leave', () => {
  it('signs out of the hub, deletes hub.json + token and makes hooked drop the tunnel', async () => {
    const hub = await serve(hubRoutes());
    const lh = localHooked({ extensions: { node: true } });
    const local = await serve(lh.routes);
    const tokenFile = path.join(dir, 'hub-token');
    fs.writeFileSync(tokenFile, NODE_TOKEN + '\n');
    fs.writeFileSync(path.join(dir, 'hub.json'), JSON.stringify({ nodeId: 'mybox', hubUrl: hub.url, tokenFile, localUrl: local.url }));
    expect(await runLeave([], io())).toBe(0);
    const leave = hub.calls.find((c) => c.url === '/api/hub/tunnel/leave');
    expect(leave.headers.authorization).toBe(`Bearer ${NODE_TOKEN}`);
    expect(leave.headers['x-hooked-node']).toBe('mybox');
    expect(fs.existsSync(path.join(dir, 'hub.json'))).toBe(false);
    expect(fs.existsSync(tokenFile)).toBe(false);
    expect(lh.state.posted).toEqual([{}]);
    expect(lh.state.settings.extensions.node).toBe(true); // this instance may be a hub too
  });

  it('cleans up and warns when the hub is unreachable', async () => {
    const tokenFile = path.join(dir, 'hub-token');
    fs.writeFileSync(tokenFile, 't');
    fs.writeFileSync(path.join(dir, 'hub.json'), JSON.stringify({ nodeId: 'mybox', hubUrl: `http://127.0.0.1:${env.HOOKED_PORT}`, tokenFile }));
    expect(await runLeave([], io())).toBe(0);
    expect(lines()).toMatch(/cannot reach.*must revoke "mybox"/);
    expect(fs.existsSync(path.join(dir, 'hub.json'))).toBe(false);
    expect(fs.existsSync(tokenFile)).toBe(false);
    expect(lines()).toMatch(/not running/);
  });
});

// ─── hub-join --direct ───────────────────────────────────────────────────────────────────────

const sha256 = (v) => createHash('sha256').update(v).digest('hex');
const ALLOW_OFF = { terminal: false, runCommand: false, launch: false, bypassPermissions: false };

describe('hub-join --direct', () => {
  let dir, env, out, servers;
  const io = () => ({ env, out: (s) => out.push(s), err: (s) => out.push(s), hostname: 'srv', pollTimeoutMs: 1000, pollIntervalMs: 50 });
  const lines = () => out.join('\n');
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-direct-join-'));
    env = { HOOKED_DATA_DIR: dir, HOOKED_PORT: '9' };
    out = [];
    servers = [];
  });
  afterEach(async () => {
    await Promise.all(servers.map((s) => s.close()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const serve = async (routes) => { const s = await stub(routes); servers.push(s); return s; };
  const hubRoutes = { 'POST /api/hub/enroll': (req, body) => [200, { ok: true, nodeId: body.nodeId, token: NODE_TOKEN, mode: body.mode }] };

  it('checks the URL rule', () => {
    expect(directUrlProblem('https://srv.example:4123')).toBeNull();
    expect(directUrlProblem('http://localhost:4181')).toBeNull();
    expect(directUrlProblem('http://192.168.0.2:4123')).toMatch(/plain http/);
  });

  it('refuses while the local auth is off, before spending the code', async () => {
    const hub = await serve(hubRoutes);
    expect(await runJoin([hub.url, '--code', 'ABCD-EFGH', '--direct', 'https://srv.example'], io())).toBe(1);
    expect(lines()).toMatch(/authentication is off/);
    expect(hub.calls).toHaveLength(0);
    expect(fs.existsSync(path.join(dir, 'hub.json'))).toBe(false);
  });

  it('refuses a plain-http LAN URL', async () => {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ auth: 'tokens' }));
    expect(await runJoin(['https://hub.example', '--code', 'ABCD-EFGH', '--direct', 'http://10.0.0.5:4123'], io())).toBe(2);
    expect(lines()).toMatch(/plain http/);
  });

  it('enrols in direct mode: sends the hub token, keeps only its hash', async () => {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ auth: 'tokens', featureFlags: { dockActions: true } }));
    const hub = await serve(hubRoutes);
    expect(await runJoin([hub.url, '--code', 'ABCD-EFGH', '--direct', 'https://srv.example:4123/'], io())).toBe(0);
    const sent = hub.calls[0].body;
    expect(sent).toMatchObject({ code: 'ABCD-EFGH', nodeId: 'srv', mode: 'direct', url: 'https://srv.example:4123', hubToken: expect.stringMatching(/^hkh_[A-Za-z0-9_-]{43}$/) });
    const hubJson = JSON.parse(fs.readFileSync(path.join(dir, 'hub.json'), 'utf8'));
    expect(hubJson).toMatchObject({ nodeId: 'srv', hubUrl: hub.url, mode: 'direct', tunnel: false, url: 'https://srv.example:4123', hubTokenHash: sha256(sent.hubToken), allow: ALLOW_OFF });
    expect(JSON.stringify(hubJson)).not.toContain(sent.hubToken);
    expect(fs.readFileSync(path.join(dir, 'hub-token'), 'utf8').trim()).toBe(NODE_TOKEN);
    expect(fs.statSync(path.join(dir, 'hub.json')).mode & 0o777).toBe(0o600);
    // hooked is down: the switch went into settings.json, the other keys kept.
    const settings = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    expect(settings).toMatchObject({ auth: 'tokens', featureFlags: { dockActions: true }, extensions: { node: true } });
  });

  it('hub-status reports direct mode and exits 0', async () => {
    fs.writeFileSync(path.join(dir, 'hub.json'), JSON.stringify({ nodeId: 'srv', hubUrl: 'https://hub.example', mode: 'direct', tunnel: false, url: 'https://srv.example', hubTokenHash: 'a'.repeat(64) }));
    const local = await serve({ 'GET /api/node/info': () => [200, { id: 'srv', hub: { url: 'https://hub.example', status: 'direct', mode: 'direct', lastContact: null } }] });
    expect(await runStatus(['--local-url', local.url], io())).toBe(0);
    expect(lines()).toMatch(/Mode: +direct/);
    expect(lines()).toMatch(/Direct: +active/);
  });
});
