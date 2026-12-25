/*
 * Idle reaper of the `acp` engine (server/engines/acp.js): an idle session has its agent process
 * stopped but stays live and idle; the next message spawns the agent again and reloads the session
 * through session/load. Never while a turn runs or a permission waits. A resume with no prompt
 * starts dormant (no process at all). Against the fake ACP agent (test/fixtures/acp/fake-agent.cjs).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-acp-idle-'));
process.env.HOOKED_AGENT_SESSIONS_DIR = path.join(TMP, 'journals');
process.env.HOOKED_DATA_DIR = path.join(TMP, 'data');
const AGENT = path.join(import.meta.dirname, 'fixtures', 'acp', 'fake-agent.cjs');
const LOG = path.join(TMP, 'agent.log');
vi.mock('../server/followup.js', () => ({ followupsOn: () => false, suggestFollowup: async () => null }));
const CWD = path.join(TMP, 'project');
fs.mkdirSync(CWD, { recursive: true });

let acpEngine, acpIdleMs, journal, writeSettings;
beforeAll(async () => {
  ({ acpEngine, acpIdleMs } = await import('../server/engines/acp.js'));
  journal = await import('../server/engines/journal.js');
  ({ writeSettings } = await import('../server/settings.js'));
});
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }); });
afterEach(() => { delete process.env.HOOKED_ACP_IDLE_MS; });

const PROVIDER = {
  id: 'fake', engine: 'acp', label: 'Fake agent', command: process.execPath, args: [AGENT],
  env: { FAKE_ACP_LOG: LOG },
};

function newSt() {
  return {
    id: null, provider: 'fake', engine: 'acp', providerConfig: PROVIDER, cwd: CWD,
    autoApprove: false, busy: false, sdkState: 'idle', pendingAsk: null, stream: null, permissionMode: 'default',
  };
}

function start(st, opts = {}) {
  return new Promise((resolve, reject) => {
    acpEngine.driver.start(st, { env: process.env, ...opts }, {
      setLive() {}, persistLaunch() {}, emit() {},
      done: (s) => resolve(s || st),
      failStartup: () => reject(new Error(st.error || 'start failed')),
    });
  });
}

async function until(fn, ms = 10_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('condition not reached in time');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logLines = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const received = () => logLines().filter((m) => m.dir === 'in');
const spawns = () => logLines().filter((m) => m.note === 'pid').length;
const gone = (proc) => proc.exitCode !== null || proc.signalCode !== null;
const dormant = (st) => !st.acp && st.acpDormant === true;
const conversation = (id) => journal.journalConversation(journal.scanJournal(['fake']).find((s) => s.id === id).file);

describe('acp idle reaper', () => {
  let st;

  it('reads the timeout from the settings (minutes, 15 by default, 0 = off)', () => {
    expect(acpIdleMs()).toBe(15 * 60_000);
    writeSettings({ acpIdleTimeoutMin: 0 });
    expect(acpIdleMs()).toBe(0);
    writeSettings({ acpIdleTimeoutMin: 2 });
    expect(acpIdleMs()).toBe(2 * 60_000);
    process.env.HOOKED_ACP_IDLE_MS = '150';
    expect(acpIdleMs()).toBe(150);
  });

  it('stops the agent of an idle session, which stays live and idle', async () => {
    process.env.HOOKED_ACP_IDLE_MS = '150';
    st = newSt();
    await start(st, { prompt: 'done', model: 'smart' });
    const proc = st.acp.proc;
    await until(() => dormant(st));
    await until(() => gone(proc));
    expect(st.ended).toBeFalsy();
    expect(st.busy).toBe(false);
    expect(st.sdkState).toBe('idle');
    expect(st.acpSessionId).toBe(st.id);
  });

  it('spawns the agent again on the next message and reloads the session through session/load', async () => {
    process.env.HOOKED_ACP_IDLE_MS = '150';
    const before = conversation(st.id).length;
    const n = spawns();
    const loads = received().filter((m) => m.method === 'session/load').length;
    const res = await acpEngine.driver.prompt(st, 'done again');
    expect(res.stopReason).toBe('end_turn');
    expect(spawns()).toBe(n + 1);
    const load = received().filter((m) => m.method === 'session/load');
    expect(load).toHaveLength(loads + 1);
    expect(load.at(-1).params.sessionId).toBe(st.id);
    // The replay is not journaled again: only the new exchange is added.
    expect(conversation(st.id).length).toBe(before + 2);
    // The model and permission mode the session had come back (the new process starts on its defaults).
    expect(st.model).toBe('smart');
    expect(st.permissionMode).toBe('default');
    const sets = received().filter((m) => m.method === 'session/set_config_option');
    expect(sets.at(-1).params).toMatchObject({ sessionId: st.id, configId: 'model', value: 'smart' });
    expect(received().filter((m) => m.method === 'session/set_mode').at(-1).params.modeId).toBe('ask');
    // Idle again: reaped again.
    await until(() => dormant(st));
  });

  it('does not stop the agent while a turn runs', async () => {
    process.env.HOOKED_ACP_IDLE_MS = '100';
    const p = acpEngine.driver.prompt(st, 'slow');
    await until(() => st.acpTurn && st.acp);
    await sleep(400);
    expect(st.acp).toBeTruthy();
    expect(gone(st.acp.proc)).toBe(false);
    await acpEngine.driver.cancel(st);
    expect((await p).stopReason).toBe('cancelled');
    await until(() => dormant(st));
  });

  it('does not stop the agent while a permission waits for the user', async () => {
    process.env.HOOKED_ACP_IDLE_MS = '100';
    const p = acpEngine.driver.prompt(st, 'write it');
    await until(() => st.pendingAsk && st.pendingAsk.kind === 'permission');
    await sleep(400);
    expect(st.acp).toBeTruthy();
    expect(gone(st.acp.proc)).toBe(false);
    st.pendingAsk.resolve({ behavior: 'allow' });
    expect((await p).stopReason).toBe('end_turn');
    await until(() => dormant(st));
  });

  it('wakes the agent for a mode change, then stops it again', async () => {
    process.env.HOOKED_ACP_IDLE_MS = '150';
    await acpEngine.driver.setMode(st, 'plan');
    expect(st.permissionMode).toBe('plan');
    expect(st.acp).toBeTruthy();
    await until(() => dormant(st));
  });

  it('kills a dormant session without spawning anything', async () => {
    const n = spawns();
    await acpEngine.driver.kill(st);
    expect(st.ended).toBe(true);
    expect(spawns()).toBe(n);
  });

  it('resumes with no prompt without spawning the agent, which starts on the first message', async () => {
    process.env.HOOKED_ACP_IDLE_MS = '60000';
    const n = spawns();
    const st2 = newSt();
    await start(st2, { resumeId: st.id, permissionMode: 'acceptEdits' });
    expect(spawns()).toBe(n);
    expect(dormant(st2)).toBe(true);
    expect(st2.id).toBe(st.id);
    expect(st2.sawMsg).toBe(true);
    expect(st2.busy).toBe(false);
    expect(st2.sdkState).toBe('idle');
    expect(st2.permissionMode).toBe('acceptEdits');
    const res = await acpEngine.driver.prompt(st2, 'done');
    expect(res.stopReason).toBe('end_turn');
    expect(spawns()).toBe(n + 1);
    expect(st2.permissionMode).toBe('acceptEdits');
    await acpEngine.driver.kill(st2);
  });

  it('keeps the agent when the reaper is off', async () => {
    process.env.HOOKED_ACP_IDLE_MS = '0';
    const n = spawns();
    const st3 = newSt();
    await start(st3, { resumeId: st.id });
    expect(spawns()).toBe(n + 1);
    await sleep(300);
    expect(st3.acp).toBeTruthy();
    expect(gone(st3.acp.proc)).toBe(false);
    await acpEngine.driver.kill(st3);
  });
});
