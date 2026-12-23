/**
 * What moves to the user's agent is announced before it goes: each command, setting and MCP tool says so when it is
 * used, still works, and has a deprecation record with the same date.
 */
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NOTICE_CODES } from '../src/core/error-registry.ts';
import { MOVING_REMOVAL_DATE, MOVING_SETTINGS, movingCommandText, movingToolNotice } from '../src/core/moving-to-agent.ts';
import { operations } from '../src/core/operations.ts';
import type { Notice } from '../src/core/agent-output.ts';

const ROOT = join(import.meta.dir, '..');

test('the calls that go say so, and their neighbours that stay say nothing', () => {
  for (const [command, ...args] of [
    ['agent', 'run', 'do it'], ['extract-conversation-facts'], ['takes', 'propose'], ['jobs', 'submit', 'facts-absorb'],
    ['dream', '--phase', 'sync', '--phase', 'synthesize_concepts'], ['dream', '--phase', 'extract_atoms'], ['dream', '--drain'], ['jobs', 'submit', 'subagent'],
    ['config', 'set', 'cycle.extract_atoms.budget_usd', '1'], ['config', 'set', 'facts.extraction_enabled', 'true'],
  ] as const) {
    const text = movingCommandText(command, args);
    expect(text).toContain(`on or after ${MOVING_REMOVAL_DATE}`);
    expect(text).toContain('Instead: ');
  }
  for (const [command, ...args] of [
    ['agent', 'register'], ['agent', 'logs'], ['dream'], ['dream', '--phase', 'sync'], ['takes', 'add'], ['jobs', 'submit', 'sync'], ['facts', 'relink'],
    ['config', 'get', 'facts.extraction_enabled'], ['config', 'set', 'facts.extraction_enabled', 'false'], ['book-mirror'], ['chronicle-backfill'], ['dream', '--phase', 'synthesize'], ['dream', '--phase', 'patterns'], ['jobs', 'submit', 'patterns'], ['config', 'set', 'auto_chronicle', 'true'], ['config', 'set', 'chronicle.tz', 'UTC'], ['config', 'set', 'facts.default_visibility', 'world'], ['search', 'dream retriage'],
  ] as const) expect([command, ...args, movingCommandText(command, args)]).toEqual([command, ...args, null]);
});

test('every setting and tool that goes has a deprecation record with the announced date', () => {
  const dir = join(ROOT, 'deprecations.d');
  const records = readdirSync(dir).filter(f => f.startsWith('moves_to_agent_')).map(f => readFileSync(join(dir, f), 'utf8'));
  for (const record of records) expect(record).toContain(`remove_after: ${MOVING_REMOVAL_DATE}`);
  const named = new Set(records.map(r => `${/^surface: (.*)$/m.exec(r)![1]} ${/^name: (.*)$/m.exec(r)![1]}`));
  for (const key of MOVING_SETTINGS) expect(named).toContain(`config-key ${key}`);
  for (const tool of ['extract_facts', 'submit_agent']) expect(named).toContain(`mcp-tool ${tool}`);
});

test('extract_facts emits the notice and still answers', async () => {
  expect(NOTICE_CODES.fact_finding_moves_to_agent).toMatchObject({ kind: 'coaching' });
  const notices: Notice[] = [];
  const op = operations.find(o => o.name === 'extract_facts')!;
  const out = await op.handler({ dryRun: true, emitNotice: (n: Notice) => notices.push(n) } as never, { turn_text: 'x' });
  expect(out).toEqual({ dry_run: true, action: 'extract_facts' });
  expect(notices).toEqual([movingToolNotice('extract_facts')]);
});
