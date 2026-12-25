/*
 * Model & effort capabilities, derived LIVE from the installed claude binary instead of a
 * hardcoded list (which silently goes stale — e.g. a new model version, or `ultracode`).
 *
 *   - efforts : parsed from `claude --help` (the `--effort` option documents its choices), plus
 *     `ultracode` appended when the bundle implements it (session-level `/effort ultracode`, xhigh +
 *     auto-workflows — NOT among the plain --effort choices). Detected FROM THE BINARY, not a version
 *     number (ultracode shipped in 2.1.202, not the 2.1.203 first assumed → a version gate drifts).
 *   - models  : asked to the binary through the Agent SDK (`supportedModels()`, the CLI's /model list),
 *     with a scan of the claude bundle as the fallback until that answers. Grouped by family, family
 *     alias first (the account default), concrete non-dated versions newest-first.
 *
 * The scraped binary is resolveDrivenClaudeBin() — the CLI the Agent SDK vendors and actually spawns
 * for driven sessions — NOT the PATH install. The two drift (brew cask lagging behind the SDK), and
 * capabilities must answer "what can a driven session do", not "what is installed".
 *
 * NO hardcoded fallback: no resolvable claude → empty lists. hooked exists only to drive claude, so
 * "no claude" legitimately means "nothing to offer". The strict per-token charset checks below are
 * the anti-injection guard (values are interpolated into `claude --model/--effort` and typed into
 * the Agent SDK), NOT a fallback list.
 *
 * Statically depends solely on commands.resolveDrivenClaudeBin() — must NOT import claudeUpdate.js
 * (claudeUpdate → stats → agent, and agent imports THIS module → import cycle). Hence the small inline
 * version read rather than reusing claudeUpdate.installedVersion. The model probe loads the SDK and
 * agent.js (loginEnv) with dynamic imports, at call time, for the same reason.
 */
import fs from 'node:fs';
import os from 'node:os';
import cp from 'node:child_process';
import { resolveDrivenClaudeBin } from './commands.js';

const FAMILIES = ['opus', 'sonnet', 'haiku', 'fable'];
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// ---------- pure parsers (unit-tested on fixtures, no binary needed) ----------

// The `--effort` option lists its choices in parentheses:
//   --effort <level>   Effort level for the current session (low, medium, high, xhigh, max)
// Return them in order; '' / unparseable → []. Each token must be lowercase alpha (anti-injection).
export function parseEffortsFromHelp(help) {
  const m = String(help || '').match(/--effort\b[\s\S]*?\(([^)]*)\)/);
  if (!m) return [];
  return m[1].split(/[,|]/).map((s) => s.trim()).filter((s) => /^[a-z]+$/.test(s));
}

// Build the grouped selector structure from a flat list of model ids (family aliases like "opus"
// plus concrete ids like "claude-opus-4-8"). Groups follow FAMILIES order; within a family the alias
// comes first (labelled "Opus (default)"), then concrete versions newest-first (labelled "4.8").
export function buildModelGroups(ids) {
  const set = new Set((ids || []).filter((s) => typeof s === 'string'));
  const verNums = (id) => (id.match(/\d+/g) || []).map(Number);
  const cmpDesc = (a, b) => {
    const va = verNums(a), vb = verNums(b);
    for (let i = 0; i < Math.max(va.length, vb.length); i++) {
      const d = (vb[i] || 0) - (va[i] || 0);
      if (d) return d;
    }
    return 0;
  };
  const groups = [];
  for (const fam of FAMILIES) {
    const opts = [];
    if (set.has(fam)) opts.push([fam, `${cap(fam)} (default)`]);
    // Concrete versions: "claude-<fam>-<major>-<minor>" or a bare-major rolling id "claude-<fam>-<n>".
    // Bare majors are valid for fable (that IS its rolling id) AND for the 5+ generation of the other
    // families: "claude-opus-5" / "claude-sonnet-5" dropped the minor, like fable. A bare "claude-opus-4"
    // stays excluded — Opus 4 always shipped a minor (4.5/4.8), so "4" is a meaningless label. Exclude
    // dated snapshots (a run of >=5 digits = YYYYMMDD), which the coarse bundle grep can still let through.
    const verRe = new RegExp(`^claude-${fam}-\\d+(-\\d+)?$`);
    const isBareMajor = (id) => !id.slice(`claude-${fam}-`.length).includes('-');
    const versions = [...set]
      .filter((id) => verRe.test(id) && !/\d{5,}/.test(id))
      .filter((id) => !isBareMajor(id) || fam === 'fable' || Number(id.slice(`claude-${fam}-`.length)) >= 5)
      .sort(cmpDesc);
    for (const id of versions) opts.push([id, id.slice(`claude-${fam}-`.length).replace(/-/g, '.')]);
    if (opts.length) groups.push({ label: cap(fam), opts });
  }
  return groups;
}

// ---------- binary readers (cached by binary mtime → re-run only on a claude upgrade) ----------

function binStat() {
  const bin = resolveDrivenClaudeBin();
  if (!bin) return null;
  try { return { bin, mtime: fs.statSync(bin).mtimeMs }; } catch (_) { return null; }
}

// Does the claude bundle implement session-level ultracode? Grep the binary for distinctive markers
// (same read technique as fetchModelGroups). Version-agnostic → no threshold to drift. grep exits 1
// with no match → execFileSync throws; treat that (empty stdout) as "not found".
function bundleHasUltracode(bin) {
  try {
    const out = cp.execFileSync('grep', ['-aoE', 'ultracodeKeywordTrigger|ultracode \\(xhigh', bin],
      { encoding: 'utf8', maxBuffer: 1 << 20 });
    return out.trim().length > 0;
  } catch (e) { return !!(e && e.stdout && String(e.stdout).trim()); }
}

let _effortCache = null; // { bin, mtime, list }
export function fetchEfforts() {
  const bs = binStat();
  if (!bs) return [];
  if (_effortCache && _effortCache.bin === bs.bin && _effortCache.mtime === bs.mtime) return _effortCache.list;
  let list = [];
  try {
    const help = cp.execFileSync(bs.bin, ['--help'], { encoding: 'utf8', timeout: 5000, maxBuffer: 4 << 20 });
    list = parseEffortsFromHelp(help);
  } catch (_) { list = []; }
  if (list.length && !list.includes('ultracode') && bundleHasUltracode(bs.bin)) list.push('ultracode');
  _effortCache = { bin: bs.bin, mtime: bs.mtime, list };
  return list;
}

// Flatten the SDK's `supportedModels()` rows (the CLI's own /model list) into the id list
// buildModelGroups takes. Kept: family aliases ("opus"), concrete rows ("claude-opus-5-5"; a dated
// row such as "claude-haiku-4-5-20251001" becomes its rolling id), and what each alias resolves to:
// the newest version of a family often has NO row of its own ("opus" → "claude-opus-5-6"), so
// without it the newest model could never be pinned. Anything outside the strict charset is
// dropped (anti-injection: these values reach `claude --model`).
export function idsFromSupportedModels(rows) {
  const ids = new Set();
  const ok = (v) => typeof v === 'string' && /^[a-z0-9-]{1,64}$/.test(v);
  const rolling = (v) => v.replace(/-\d{8}$/, '');
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || typeof r !== 'object') continue;
    if (ok(r.value) && (FAMILIES.includes(r.value) || r.value.startsWith('claude-'))) ids.add(FAMILIES.includes(r.value) ? r.value : rolling(r.value));
    if (ok(r.resolvedModel) && FAMILIES.includes(r.value)) ids.add(rolling(r.resolvedModel));
  }
  return [...ids];
}

// Fallback: scan the bundle for model ids. Recent bundles keep their strings unquoted in a packed
// table ("…claude-haiku-4-5claude-fable-5-2tier_…"), so a quoted-id grep misses new versions (it
// missed claude-opus-5-6 entirely). Longest match takes every numeric segment, so dated snapshots
// come out whole and buildModelGroups drops them. The family alias ("opus") is not searched: the
// CLI accepts it for every family it ships, and it is no longer quoted in the bundle either.
export function idsFromBundleScan(out) {
  const ids = new Set();
  for (const m of String(out || '').matchAll(/claude-(opus|sonnet|haiku|fable)-\d+(?:-\d+)*/g)) {
    ids.add(m[1]);
    ids.add(m[0]);
  }
  return [...ids];
}

function scanBundleIds(bin) {
  let out = '';
  try {
    out = cp.execFileSync('grep', [
      '-aoE', 'claude-(opus|sonnet|haiku|fable)-[0-9]+(-[0-9]+)*', bin,
    ], { encoding: 'utf8', maxBuffer: 8 << 20 });
  } catch (e) { out = (e && e.stdout) ? String(e.stdout) : ''; }
  return idsFromBundleScan(out);
}

// Ask the binary itself: a throwaway SDK query (no prompt, so no turn and no transcript; no setting
// sources, so no hooks) whose `supportedModels()` is the list the CLI's /model picker offers for
// this account. One spawn per binary (re-run on a claude upgrade). Skipped under Vitest, where
// nothing may spawn a real CLI.
const PROBE = Symbol.for('hooked.capabilities.modelProbe');
const probeState = globalThis[PROBE] || (globalThis[PROBE] = { key: null, rows: null, running: null });

async function probeSupportedModels(bin) {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const { loginEnv } = await import('./agent.js');
  async function* idle() { await new Promise(() => {}); }
  const q = query({
    prompt: idle(),
    options: { cwd: os.tmpdir(), settingSources: [], pathToClaudeCodeExecutable: bin, env: { ...process.env, ...(await loginEnv()) } },
  });
  try {
    return await Promise.race([
      q.supportedModels(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('supportedModels timeout')), 30000).unref()),
    ]);
  } finally {
    try { q.close(); } catch (_) { /* already gone */ }
  }
}

function probedRows(bs) {
  if (process.env.VITEST || process.env.HOOKED_NO_MODEL_PROBE) return null;
  const key = `${bs.bin}:${bs.mtime}`;
  if (probeState.key === key && probeState.rows) return probeState.rows;
  if (probeState.running !== key) {
    probeState.running = key;
    probeSupportedModels(bs.bin)
      // A CLI that cannot read the account (no keychain access) answers with the bare aliases
      // only; the bundle scan is the better list then.
      .then((rows) => {
        const full = Array.isArray(rows) && rows.some((r) => r && r.value !== 'default' && !FAMILIES.includes(r.value));
        if (full) { probeState.key = key; probeState.rows = rows; }
      })
      .catch(() => { /* keep the bundle scan */ })
      .finally(() => { if (probeState.running === key) probeState.running = null; });
  }
  return null;
}

let _scanCache = null; // { bin, mtime, ids }
export function fetchModelGroups() {
  const bs = binStat();
  if (!bs) return [];
  const rows = probedRows(bs);
  if (rows) {
    const groups = buildModelGroups(idsFromSupportedModels(rows));
    if (groups.length) return groups;
  }
  if (!_scanCache || _scanCache.bin !== bs.bin || _scanCache.mtime !== bs.mtime) {
    _scanCache = { bin: bs.bin, mtime: bs.mtime, ids: scanBundleIds(bs.bin) };
  }
  return buildModelGroups(_scanCache.ids);
}

// agent.js validates effort against this at launch / live change (charset already enforced above).
export function isValidEffort(e) { return typeof e === 'string' && fetchEfforts().includes(e); }
