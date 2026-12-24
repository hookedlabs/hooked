/*
 * Installing an extension from git through the service (server/extensions.js installExtension,
 * POST /api/extensions/install): the fixture `hello` lives in a folder of a local git repo, is
 * installed into a temporary HOOKED_EXTENSIONS_DIR, updated, and a version that does not load is
 * rolled back. Also the guard of the route (server/auth.js canInstallExtensions).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-ext-install-test-'));
const DATA = path.join(TMP, 'data');
const INSTALLED = path.join(TMP, 'installed');
const BUNDLED = path.join(TMP, 'bundled');
const REPO = path.join(TMP, 'repo');
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'extensions', 'hello');
process.env.HOOKED_DATA_DIR = DATA;
process.env.HOOKED_EXTENSIONS_DIR = INSTALLED;
process.env.HOOKED_BUNDLED_EXTENSIONS_DIR = BUNDLED;
for (const d of [DATA, INSTALLED, BUNDLED]) fs.mkdirSync(d, { recursive: true });

const ext = await import('../server/extensions.js');
const { canInstallExtensions } = await import('../server/auth.js');
const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: REPO, stdio: 'pipe' }).toString().trim();
const SRC = { repo: 'file://' + REPO, ref: 'main', path: 'extensions/hello' };
const manifestPath = path.join(REPO, 'extensions', 'hello', 'extension.json');
const editManifest = (patch) => fs.writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifestPath, 'utf8')), ...patch }, null, 2));

beforeAll(async () => {
  fs.cpSync(FIXTURE, path.join(REPO, 'extensions', 'hello'), { recursive: true });
  execFileSync('git', ['init', '--quiet', '-b', 'main'], { cwd: REPO });
  git('add', '.');
  git('commit', '--quiet', '-m', 'hello v1');
  await ext.bootExtensions({ service: true });
});
afterAll(async () => {
  fs.rmSync(path.join(INSTALLED, 'hello'), { recursive: true, force: true });
  await ext.reloadExtension('hello');
  fs.rmSync(TMP, { recursive: true, force: true });
});

describe('installExtension', () => {
  it('describes an extension without installing it (dry run)', async () => {
    const r = await ext.installExtension({ ...SRC, dryRun: true });
    expect(r).toMatchObject({ id: 'hello', state: 'preview', updated: false, commit: git('rev-parse', 'HEAD') });
    expect(r.preview).toMatchObject({ label: 'Hello', version: '1.0.0', page: false, tools: true, settings: 2, background: true, sessionMenu: 1 });
    expect(fs.readdirSync(INSTALLED)).toEqual([]);
  });

  it('fetches a folder of a git repo, places it with its origin and loads it', async () => {
    const commit = git('rev-parse', 'HEAD');
    expect(await ext.installExtension(SRC)).toEqual({ id: 'hello', commit, state: 'loaded', updated: false });
    const [hello] = ext.listExtensions().extensions;
    expect(hello).toMatchObject({ id: 'hello', source: 'installed', active: true, errors: [] });
    expect(hello.origin).toMatchObject({ repo: SRC.repo, ref: 'main', path: 'extensions/hello', commit });
    expect(fs.existsSync(path.join(INSTALLED, 'hello', '.git'))).toBe(false);
    expect(fs.readdirSync(INSTALLED)).toEqual(['hello']);
  });

  it('updates it in place when the repo moves on', async () => {
    editManifest({ version: '1.1.0' });
    git('commit', '--quiet', '-am', 'hello v1.1');
    const r = await ext.installExtension({ ...SRC, id: 'hello' });
    expect(r).toMatchObject({ id: 'hello', state: 'loaded', updated: true, commit: git('rev-parse', 'HEAD') });
    expect(ext.listExtensions().extensions[0]).toMatchObject({ version: '1.1.0' });
  });

  it('puts the previous version back when the new one does not load', async () => {
    editManifest({ version: '2.0.0', page: { key: 'bad key' } });
    git('commit', '--quiet', '-am', 'broken');
    await expect(ext.installExtension(SRC)).rejects.toThrow(/does not load: .*page\.key.*previous version is back/);
    expect(ext.listExtensions().extensions[0]).toMatchObject({ id: 'hello', version: '1.1.0', active: true });
    expect(fs.readdirSync(INSTALLED)).toEqual(['hello']);
    git('revert', '--no-edit', 'HEAD');
  });

  it('refuses what it cannot or should not install, and leaves the installed one alone', async () => {
    await expect(ext.installExtension({ ...SRC, repo: '--upload-pack=touch /tmp/x' })).rejects.toThrow(/repo:/);
    await expect(ext.installExtension({ ...SRC, ref: '-x' })).rejects.toThrow(/ref:/);
    await expect(ext.installExtension({ ...SRC, path: '../outside' })).rejects.toThrow(/path:/);
    await expect(ext.installExtension({ ...SRC, path: 'nope' })).rejects.toThrow();
    await expect(ext.installExtension({ ...SRC, id: 'other' })).rejects.toThrow(/expected "other"/);

    editManifest({ api: 99 });
    git('commit', '--quiet', '-am', 'api 99');
    await expect(ext.installExtension(SRC)).rejects.toThrow(/api 99, hooked offers 1/);
    editManifest({ api: 1, desktop: { rust: true } });
    git('commit', '--quiet', '-am', 'rust page');
    await expect(ext.installExtension(SRC)).rejects.toThrow(/launcher/);
    editManifest({ desktop: undefined });
    git('commit', '--quiet', '-am', 'back');

    fs.cpSync(FIXTURE, path.join(BUNDLED, 'hello'), { recursive: true });
    await expect(ext.installExtension(SRC)).rejects.toThrow(/already ships/);
    fs.rmSync(path.join(BUNDLED, 'hello'), { recursive: true });

    expect(ext.listExtensions().extensions[0]).toMatchObject({ id: 'hello', version: '1.1.0', active: true });
    expect(fs.readdirSync(INSTALLED)).toEqual(['hello']);
  });
});

describe('listVersions', () => {
  it('lists the tags newest version first, the branches and the default branch', async () => {
    for (const t of ['v1.0.0', 'v1.2.0', 'v1.10.0', 'v2.0.0-rc.1', 'nightly']) git('tag', '-a', t, '-m', t);
    git('branch', 'dev');
    const v = await ext.listVersions(SRC.repo);
    expect(v.tags.map((t) => t.name)).toEqual(['v2.0.0-rc.1', 'v1.10.0', 'v1.2.0', 'v1.0.0', 'nightly']);
    expect(v.tags[0]).toMatchObject({ prerelease: true, version: true, commit: git('rev-parse', 'HEAD') });
    expect(v.latest).toBe('v1.10.0');
    expect(v.defaultBranch).toBe('main');
    expect(v.branches.map((b) => b.name)).toEqual(['main', 'dev']);
  });

  it('installs a tag it listed', async () => {
    const r = await ext.installExtension({ ...SRC, ref: 'v1.10.0', id: 'hello' });
    expect(r).toMatchObject({ id: 'hello', state: expect.stringMatching(/loaded|unchanged/) });
    expect(ext.listExtensions().extensions[0].origin).toMatchObject({ ref: 'v1.10.0' });
  });

  it('refuses what is not a git URL, and says when the repository does not answer', async () => {
    await expect(ext.listVersions('--upload-pack=x')).rejects.toThrow(/repo:/);
    await expect(ext.listVersions('file:///nowhere/at/all')).rejects.toThrow();
  });
});

describe('updates', () => {
  const hello = () => ext.listExtensions().extensions.find((e) => e.id === 'hello');

  it('offers the newer release to an extension installed from a version tag, and applies it', async () => {
    await ext.installExtension({ ...SRC, ref: 'v1.2.0', id: 'hello' });
    await ext.checkUpdates({ force: true });
    expect(hello().update).toMatchObject({ kind: 'release', to: 'v1.10.0' });
    expect(ext.listExtensions().updatesCheckedAt).toEqual(expect.any(String));
    const [r] = await ext.applyUpdates([]);
    expect(r).toMatchObject({ id: 'hello', ok: true, to: 'v1.10.0' });
    expect(hello().origin.ref).toBe('v1.10.0');
    expect(hello().update).toBeNull();
  });

  it('a pre-release newer than the latest release is not an update, and is not offered one', async () => {
    await ext.installExtension({ ...SRC, ref: 'v2.0.0-rc.1', id: 'hello' });
    await ext.checkUpdates({ force: true });
    expect(hello().update).toBeNull();
  });

  it('offers the newest commit to an extension that follows a branch', async () => {
    await ext.installExtension({ ...SRC, ref: 'main', id: 'hello' });
    editManifest({ version: '1.11.0' });
    git('commit', '--quiet', '-am', 'on main');
    await ext.checkUpdates({ force: true });
    expect(hello().update).toMatchObject({ kind: 'branch', to: 'main', commit: git('rev-parse', 'HEAD') });
    expect(await ext.applyUpdates(['hello'])).toEqual([expect.objectContaining({ id: 'hello', ok: true })]);
    expect(hello()).toMatchObject({ version: '1.11.0', update: null });
    expect(await ext.applyUpdates(['hello'])).toEqual([{ id: 'hello', ok: false, error: 'no update' }]);
  });
});

describe('readStore', () => {
  it('lists the usable entries of the index, with what this hooked has of each', async () => {
    const index = path.join(TMP, 'index.json');
    fs.writeFileSync(index, JSON.stringify({ extensions: [
      { id: 'hello', label: 'Hello', description: 'Says hello.', repo: 'https://example.com/hello.git', publisher: 'hookedlabs', verified: true },
      { id: 'hello', label: 'Duplicate', repo: 'https://example.com/other.git' },
      { id: 'shipped', label: 'Shipped', repo: 'https://example.com/shipped.git' },
      { id: 'fresh', label: 'Fresh', repo: 'https://example.com/fresh.git', path: 'ext/fresh', tags: ['ops'] },
      { id: 'local', repo: 'file:///etc' },
      { id: 'sshed', repo: 'git@example.com:x/y.git' },
      { id: 'Bad Id', repo: 'https://example.com/x.git' },
      { id: 'escape', repo: 'https://example.com/x.git', path: '../up' },
    ] }));
    fs.mkdirSync(path.join(BUNDLED, 'shipped'), { recursive: true });
    fs.writeFileSync(path.join(BUNDLED, 'shipped', 'extension.json'), '{}');
    process.env.HOOKED_EXTENSION_STORE_URL = 'file://' + index;
    try {
      const st = await ext.readStore({ refresh: true });
      expect(st.error).toBeNull();
      expect(st.extensions.map((e) => e.id)).toEqual(['hello', 'shipped', 'fresh']);
      const [hello, shipped, fresh] = st.extensions;
      expect(hello).toMatchObject({ label: 'Hello', verified: true, bundled: false, installed: { fromStore: false, version: expect.any(String) } });
      expect(shipped).toMatchObject({ bundled: true, installed: null });
      expect(fresh).toMatchObject({ path: 'ext/fresh', tags: ['ops'], verified: false, installed: null });

      fs.writeFileSync(index, 'not json');
      const again = await ext.readStore({ refresh: true });
      expect(again.error).toMatch(/JSON/);
      expect(again.extensions.map((e) => e.id)).toEqual(['hello', 'shipped', 'fresh']);
    } finally {
      delete process.env.HOOKED_EXTENSION_STORE_URL;
      fs.rmSync(path.join(BUNDLED, 'shipped'), { recursive: true, force: true });
    }
  });
});

describe('canInstallExtensions', () => {
  const local = { host: 'localhost:4123' };
  it('refuses a request another site sent, whatever the mode', () => {
    expect(canInstallExtensions({ mode: 'off', ...local, origin: 'https://evil.example' })).toBe(false);
    expect(canInstallExtensions({ mode: 'off', ...local, origin: 'null' })).toBe(false);
    expect(canInstallExtensions({ mode: 'off', ...local, referer: 'https://evil.example/page' })).toBe(false);
  });
  it('lets hooked itself and local tools install with auth off', () => {
    expect(canInstallExtensions({ mode: 'off', ...local, origin: 'http://localhost:4123' })).toBe(true);
    expect(canInstallExtensions({ mode: 'off', ...local })).toBe(true);
  });
  it('with auth on: the owner, or an admin device token, never the internal token', () => {
    expect(canInstallExtensions({ mode: 'login', ...local, principal: { kind: 'user', scopes: ['admin'] } })).toBe(true);
    expect(canInstallExtensions({ mode: 'tokens', ...local, principal: { kind: 'device', id: 'phone', scopes: ['admin'] } })).toBe(true);
    expect(canInstallExtensions({ mode: 'tokens', ...local, principal: { kind: 'device', id: 'phone', scopes: ['drive'] } })).toBe(false);
    expect(canInstallExtensions({ mode: 'tokens', ...local, principal: { kind: 'device', id: 'internal', scopes: ['admin'] } })).toBe(false);
    expect(canInstallExtensions({ mode: 'tokens', ...local, principal: null })).toBe(false);
  });
});
