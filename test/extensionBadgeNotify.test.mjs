/*
 * ctx.setBadge and ctx.notify (server/ext/context.js): the count an extension shows next to its
 * page, read from GET /api/extensions, and the notifications it sends to the apps over the stream.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-ext-badge-'));
process.env.HOOKED_DATA_DIR = path.join(TMP, 'data');
process.env.HOOKED_EXTENSIONS_DIR = path.join(TMP, 'installed');
process.env.HOOKED_BUNDLED_EXTENSIONS_DIR = path.join(TMP, 'bundled');
for (const d of ['data', 'installed', 'bundled']) fs.mkdirSync(path.join(TMP, d), { recursive: true });

const sent = [];
vi.mock('../src/lib/server/live.js', async (orig) => ({ ...(await orig()), broadcastEvent: (name, data) => sent.push({ name, data }) }));

const ext = await import('../server/extensions.js');
const { normalizeBadge, normalizeNotification } = await import('../server/ext/context.js');
const { writeSettings, readSettings } = await import('../server/settings.js');

const DIR = path.join(TMP, 'installed', 'badger');
const ctxOf = () => globalThis[Symbol.for('hooked.test.badger')];

beforeAll(async () => {
  fs.mkdirSync(path.join(DIR, 'server'), { recursive: true });
  fs.writeFileSync(path.join(DIR, 'extension.json'), JSON.stringify({ id: 'badger', label: 'Badger', api: 1, default: true, page: { key: 'badger' } }));
  fs.writeFileSync(path.join(DIR, 'server', 'index.js'), "export default { start(ctx) { globalThis[Symbol.for('hooked.test.badger')] = ctx; } };");
  await ext.bootExtensions({ service: true });
});
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const listed = () => ext.listExtensions().extensions.find((e) => e.id === 'badger');

describe('ctx.setBadge', () => {
  it('shows a count in the listing, and hides it at zero', () => {
    expect(listed().badge).toBeNull();
    ctxOf().setBadge({ count: 4 });
    expect(listed().badge).toEqual({ count: 4 });
    ctxOf().setBadge({ count: 0 });
    expect(listed().badge).toBeNull();
  });

  it('drops the badge when the extension is switched off', () => {
    ctxOf().setBadge({ count: 2 });
    ext.applyExtensionSettings(writeSettings({ extensions: { ...readSettings().extensions, badger: false } }));
    expect(listed().badge).toBeNull();
    ext.applyExtensionSettings(writeSettings({ extensions: { ...readSettings().extensions, badger: true } }));
    expect(listed().badge).toBeNull();
  });

  it('keeps counts sane', () => {
    expect(normalizeBadge({ count: 2.7 })).toEqual({ count: 2 });
    expect(normalizeBadge({ count: 5000 })).toEqual({ count: 999 });
    expect(normalizeBadge({ count: 'x' })).toBeNull();
    expect(normalizeBadge(null)).toBeNull();
  });
});

describe('a symlinked extension folder', () => {
  it('is found at boot, like a real folder', () => {
    const real = path.join(TMP, 'clone-of-linked');
    fs.mkdirSync(real, { recursive: true });
    fs.writeFileSync(path.join(real, 'extension.json'), JSON.stringify({ id: 'linked', label: 'Linked', api: 1 }));
    fs.symlinkSync(real, path.join(TMP, 'installed', 'linked'));
    expect(ext.listExtensions().pending).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'linked', state: 'on disk, not loaded yet' })]));
  });
});

describe('ctx.notify', () => {
  it('sends a notification to the apps, opening the page by default', () => {
    sent.length = 0;
    expect(ctxOf().notify({ key: 'inc-1', title: 'New incident INC-1', body: 'Sev 1 · Checkout down' })).toBe(true);
    expect(sent).toEqual([{ name: 'extensionNotify', data: { extensionNotify: { extension: 'badger', key: 'inc-1', title: 'New incident INC-1', body: 'Sev 1 · Checkout down', open: { view: '' } } } }]);
  });

  it('opens a path of the page, a session or a web page, never another scheme', () => {
    expect(normalizeNotification('x', { title: 't', open: { view: 'incident/42' } }).open).toEqual({ view: 'incident/42' });
    expect(normalizeNotification('x', { title: 't', open: { session: 's1' } }).open).toEqual({ session: 's1' });
    expect(normalizeNotification('x', { title: 't', open: { url: 'https://app.incident.io/x' } }).open).toEqual({ url: 'https://app.incident.io/x' });
    expect(normalizeNotification('x', { title: 't', open: { url: 'file:///etc/passwd' } }).open).toEqual({ view: '' });
  });

  it('refuses a notification without a title', () => {
    sent.length = 0;
    expect(ctxOf().notify({ body: 'no title' })).toBe(false);
    expect(sent).toEqual([]);
  });
});
