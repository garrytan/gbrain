/**
 * Instruction text gbrain installed earlier follows the current release and the saving setting
 * (src/core/setup/instruction-refresh.ts, src/commands/config-agent-writeback.ts), and text the user removed, edited,
 * declined or never approved stays as it is.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applySavingToInstructions, carrySavingChoiceToInstructions } from '../src/commands/config-agent-writeback.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { SAVING_FACTS_LINE, SAVING_FACTS_PROMPT, SAVING_OFF_LINE } from '../src/core/saving-facts.ts';
import { brainFirstTargetAt, brainFirstTurnRule, BRAIN_FIRST_BEGIN, BRAIN_FIRST_END, removeBrainFirst, syncBrainFirst, type BrainFirstHarness } from '../src/core/setup/brain-first.ts';
import { hermesTurnHookCommand, syncHermesTurnHook } from '../src/core/setup/hermes-turn-hook.ts';
import { refreshInstalledInstructions } from '../src/core/setup/instruction-refresh.ts';
import { openclawTurnPluginDir, syncOpenclawTurnPlugin } from '../src/core/setup/openclaw-turn-plugin.ts';
import { withEnv } from './helpers/with-env.ts';

const access = { kind: 'mcp', server: 'gbrain' } as const;
const roots: string[] = [];
let home = '';
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'gbrain-refresh-')); roots.push(home); mkdirSync(join(home, '.gbrain')); });
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const inHome = (fn: () => Promise<void> | void) => withEnv({ HOME: home, GBRAIN_HOME: home, OPENCLAW_STATE_DIR: join(home, '.openclaw'), OPENCLAW_PROFILE: undefined, GBRAIN_AGENT_INSTRUCTIONS: undefined }, async () => { await fn(); });
const read = (p: string) => readFileSync(p, 'utf8');
const config = () => JSON.parse(read(join(home, '.gbrain', 'config.json')));
const setConfig = (memory: Record<string, string>) => writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, 'brain'), memory }));

function install(harness: BrainFirstHarness, name: string, before = '# Mine\n'): string {
  const path = join(home, name);
  writeFileSync(path, before);
  syncBrainFirst({ target: brainFirstTargetAt(harness, path), access, decision: { value: 'accepted', source: 'default' }, writer: 'test', dryRun: false });
  return path;
}
const age = (path: string) => writeFileSync(path, read(path).replace(SAVING_FACTS_PROMPT, 'Save only what the user asks you to keep.'));
const refresh = () => { const log: string[] = []; refreshInstalledInstructions(line => log.push(line)); return log; };

describe('text gbrain installed is rewritten in place', () => {
  test('a block without the saving rules gets them once, and the user\'s text around it stays', () => inHome(() => {
    for (const [harness, name] of [['claude-code', 'CLAUDE.md'], ['codex', 'AGENTS.md'], ['openclaw', 'claw.md']] as const) {
      const path = install(harness, name);
      const current = read(path);
      age(path);
      writeFileSync(path, `${read(path)}\n## After\nkeep me\n`);
      expect(refresh().join('\n')).toContain(path);
      expect(read(path)).toBe(`${current}\n## After\nkeep me\n`);
      expect(refresh()).toEqual([]);
    }
  }));

  test('a deleted or declined block does not come back', () => inHome(() => {
    const deleted = install('codex', 'AGENTS.md');
    writeFileSync(deleted, '# Mine\n');
    const declined = install('claude-code', 'CLAUDE.md');
    syncBrainFirst({ target: brainFirstTargetAt('claude-code', declined), access, decision: { value: 'declined', source: 'flag' }, writer: 'test', dryRun: false });
    const removed = install('openclaw', 'claw.md');
    removeBrainFirst({ harness: 'openclaw', path: removed, dryRun: false });
    const before = [deleted, declined, removed].map(read);
    refresh();
    expect([deleted, declined, removed].map(read)).toEqual(before);
    for (const text of before) expect(text).not.toContain(BRAIN_FIRST_BEGIN);
  }));

  test('a block whose markers were edited is left alone', () => inHome(() => {
    const path = install('codex', 'AGENTS.md');
    writeFileSync(path, read(path).replace(BRAIN_FIRST_END, ''));
    const before = read(path);
    refresh();
    expect(read(path)).toBe(before);
  }));

  test('the OpenClaw plugin and an approved Hermes hook follow; an unapproved Hermes hook stays out', () => inHome(() => {
    mkdirSync(join(home, '.openclaw'));
    syncOpenclawTurnPlugin({ access, dryRun: false, openclawBin: null });
    const plugin = join(openclawTurnPluginDir(), 'index.js');
    expect(read(plugin)).toContain(SAVING_FACTS_LINE);
    const soul = install('hermes', 'SOUL.md', 'You are Hermes.\n');
    writeFileSync(join(home, 'config.yaml'), 'model: x\n');
    setConfig({ agent_writeback: 'off' });
    refresh();
    expect(read(plugin)).toContain(SAVING_OFF_LINE);
    expect(read(plugin)).not.toContain(SAVING_FACTS_LINE);
    expect(read(soul)).toContain(SAVING_OFF_LINE);
    expect(read(join(home, 'config.yaml'))).toBe('model: x\n');

    expect(syncHermesTurnHook({ hermesHome: home, access: { ...access, saving: undefined }, dryRun: false }).action).toBe('write');
    setConfig({});
    refresh();
    expect(read(join(home, 'config.yaml'))).toContain('without being asked');
    expect(existsSync(join(home, 'shell-hooks-allowlist.json'))).toBe(true);
    expect(read(join(home, 'shell-hooks-allowlist.json'))).toContain(JSON.stringify(hermesTurnHookCommand(access)).slice(1, -1));
  }));
});

describe('turning saving off reaches every installed text', () => {
  test('off, all and inherit: the block, the per-turn rule and config.json agree', () => inHome(async () => {
    setConfig({});
    const path = install('claude-code', 'CLAUDE.md');
    expect(brainFirstTurnRule('claude-code')).toContain(SAVING_FACTS_LINE);
    await applySavingToInstructions('off');
    expect(config().memory).toEqual({ agent_writeback: 'off' });
    expect(read(path)).toContain(SAVING_OFF_LINE);
    expect(read(path)).not.toContain(SAVING_FACTS_PROMPT);
    expect(brainFirstTurnRule('claude-code')).toContain(SAVING_OFF_LINE);
    await applySavingToInstructions('inherit');
    expect(config().memory).toEqual({});
    expect(read(path)).toContain(SAVING_FACTS_PROMPT);
  }));

  test('memory.auto_writeback off counts until memory.agent_writeback says otherwise', () => inHome(async () => {
    setConfig({ auto_writeback: 'off' });
    const path = install('claude-code', 'CLAUDE.md');
    expect(read(path)).toContain(SAVING_OFF_LINE);
    await applySavingToInstructions('salient');
    expect(read(path)).toContain(SAVING_FACTS_PROMPT);
  }));

  test('an off that only the database holds reaches the installed text on upgrade', () => inHome(async () => {
    for (const rows of [{ 'memory.agent_writeback': 'off' }, { 'memory.auto_writeback': 'off' }] as Record<string, string>[]) {
      setConfig({});
      const path = install('claude-code', 'CLAUDE.md');
      await carrySavingChoiceToInstructions({ getConfig: async (key: string) => rows[key] ?? null } as unknown as BrainEngine);
      expect(read(path)).toContain(SAVING_OFF_LINE);
    }
    setConfig({});
    const path = install('claude-code', 'CLAUDE.md');
    await carrySavingChoiceToInstructions({ getConfig: async () => null } as unknown as BrainEngine);
    expect(read(path)).toContain(SAVING_FACTS_PROMPT);
  }));
});
