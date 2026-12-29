// What the extension registry does for settings at load, without loading the extensions: every
// bundled extension's settings.json (and default-nav page) handed to server/settings.js. For tests
// of the settings alone; they must import server/settings.js after HOOKED_DATA_DIR is set.
import fs from 'node:fs';
import path from 'node:path';

const BUNDLED = path.join(import.meta.dirname, '..', 'extensions');
// Extensions that left the bundle for a repository of their own after the fixtures were captured
// (pr-gate, grafana, show-work, digest, flows, github, remote-control: hookedlabs/hooked-ext-<id>),
// kept here at the version that moved (their runtime files only): tests that replay those fixtures
// install them, as a user installs them from the store.
export const MOVED = path.join(import.meta.dirname, 'fixtures', 'moved-extensions');

/** Copies the moved extensions into an installed root (HOOKED_EXTENSIONS_DIR), before a boot. */
export function installMoved(root) {
  for (const id of fs.readdirSync(MOVED)) fs.cpSync(path.join(MOVED, id), path.join(root, id), { recursive: true });
}

export async function registerBundledSettings() {
  const { registerExtensionSettings } = await import('../server/settings.js');
  const { settingsSchemaError } = await import('../server/settingsSchema.js');
  const dirs = [BUNDLED, MOVED].flatMap((root) => fs.readdirSync(root).map((id) => [id, path.join(root, id)]))
    .filter(([, dir]) => fs.existsSync(path.join(dir, 'extension.json')))
    .sort((a, b) => a[0].localeCompare(b[0]));
  const ids = dirs.map(([id]) => id);
  for (const [id, ROOT_DIR] of dirs) {
    const ROOT = path.dirname(ROOT_DIR);
    const m = JSON.parse(fs.readFileSync(path.join(ROOT, id, 'extension.json'), 'utf8'));
    const file = path.join(ROOT, id, 'settings.json');
    const spec = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    const err = settingsSchemaError(spec) || registerExtensionSettings(id, {
      on: m.default, spec, nav: m.page?.defaultNav ? { key: m.page.key, order: m.page.order ?? 1000 } : null,
    });
    if (err) throw new Error(`${id}: ${err}`);
  }
  return ids;
}

// Extensions that were on by default when the settings and tools fixtures were captured, and are
// off by default since. Tests that replay those fixtures switch them on, as they were then.
export const ON_AT_CAPTURE = Object.freeze({
  digest: true, flows: true, github: true, grafana: true, 'pr-gate': true,
});
