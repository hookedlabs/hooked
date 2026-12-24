/*
 * hooked's own tools under every engine's name: Claude `mcp__hooked__x`, pi `hooked_x`, ACP agents
 * `mcp_hooked.x` (Mistral Vibe) as the call's title, its name being a kind (`other`). Side quests,
 * the Grafana window and the PR gate read them through these helpers.
 */
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hookedTool, hookedToolName, toolSideQuest } from '../server/util.js';
import { journalConversation, journalToolCall } from '../server/engines/journal.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hooked-names-'));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

describe('hookedTool', () => {
  it('strips every engine prefix, and only those', () => {
    for (const n of ['mcp__hooked__suggest_session', 'hooked_suggest_session', 'mcp_hooked.suggest_session', 'mcp_hooked_suggest_session', 'hooked.suggest_session']) {
      expect(hookedTool(n)).toBe('suggest_session');
      expect(hookedToolName(n)).toBe('mcp__hooked__suggest_session');
    }
    expect(hookedTool('suggest_session')).toBeNull();
    expect(hookedTool('mcp__other__suggest_session')).toBeNull();
    expect(hookedTool('other')).toBeNull();
  });
});

describe('toolSideQuest', () => {
  it('reads suggest_session under Claude, pi and ACP names', () => {
    for (const n of ['mcp__hooked__suggest_session', 'hooked_suggest_session', 'mcp_hooked.suggest_session']) {
      expect(toolSideQuest(n, { title: 'Flaky test', prompt: 'Look at x' }, '/w')).toMatchObject({ title: 'Flaky test', cwd: '/w' });
    }
    expect(toolSideQuest('other', { prompt: 'Look at x' }, '/w')).toBeNull();
    expect(toolSideQuest('x_suggest_session', { prompt: 'Look at x' }, '/w')).toBeNull();
  });

  it('shows a side quest in an ACP journal, whose tool name is a kind', () => {
    const file = path.join(TMP, 'acp.jsonl');
    const rec = (r) => JSON.stringify({ ts: '2026-12-24T10:00:00Z', ...r });
    fs.writeFileSync(file, [
      rec({ t: 'session', v: 1, id: 's1', provider: 'vibe', cwd: '/w' }),
      rec({ t: 'user', id: 'u1', text: 'go' }),
      rec({ t: 'tool', id: 't1', name: 'other', title: 'mcp_hooked.suggest_session', input: { title: 'Dead code', prompt: 'Remove y' } }),
      rec({ t: 'tool_update', id: 't1', status: 'completed', output: 'Shown to the user' }),
    ].join('\n') + '\n');
    const quests = journalConversation(file).flatMap((m) => m.parts || []).map((p) => p.quest).filter(Boolean);
    expect(quests).toEqual([expect.objectContaining({ title: 'Dead code', prompt: 'Remove y' })]);
    expect(journalToolCall(file, 't1')).toMatchObject({ name: 'other', title: 'mcp_hooked.suggest_session' });
  });
});
