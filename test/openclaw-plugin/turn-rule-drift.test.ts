/**
 * Pins packages/openclaw-plugin/src/turn-rule.ts against src/core/setup/brain-first-text.ts
 * byte-for-byte so the ClawHub plugin's built-in brain-first rule never drifts from GBrain's
 * canonical OpenClaw per-turn rule, and ensures brain-first-text.ts stays pure (zero fs/Bun).
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderBrainFirstTurnRule } from '../../src/core/setup/brain-first-text.ts';
import { CORE_INTERNAL_TURN_RULE, CORE_TURN_RULE } from '../../packages/openclaw-plugin/src/turn-rule.ts';

const REPO = join(import.meta.dir, '../..');

describe('openclaw-plugin turn-rule drift guard', () => {
  test('CORE_TURN_RULE matches canonical renderBrainFirstTurnRule(core, openclaw, reply: true) byte-for-byte', () => {
    const canonical = renderBrainFirstTurnRule(
      { kind: 'mcp', server: 'gbrain', surface: 'core' },
      'openclaw',
      { reply: true },
    );
    expect(CORE_TURN_RULE).toBe(canonical);
    expect(CORE_TURN_RULE).toContain('tool_search');
    expect(CORE_TURN_RULE).toContain('tool_describe');
    expect(CORE_TURN_RULE).toContain('dispatch_action');
    expect(CORE_TURN_RULE).toContain('MCP.gbrain');
  });

  test('CORE_INTERNAL_TURN_RULE matches canonical renderBrainFirstTurnRule(core, openclaw, reply: false) byte-for-byte', () => {
    const canonical = renderBrainFirstTurnRule(
      { kind: 'mcp', server: 'gbrain', surface: 'core' },
      'openclaw',
      { reply: false },
    );
    expect(CORE_INTERNAL_TURN_RULE).toBe(canonical);
    expect(CORE_INTERNAL_TURN_RULE).not.toEndWith(' Then answer and finish the task.');
  });

  test('src/core/setup/brain-first-text.ts stays strictly pure (zero node:fs, node:os, process, or Bun references)', () => {
    // test-reads-source-ok[structural]: enforces zero-fs, zero-process, zero-Bun leaf import boundary for standalone plugin parity
    const src = readFileSync(join(REPO, 'src/core/setup/brain-first-text.ts'), 'utf8');
    expect(src).not.toMatch(/from\s+['"]node:(fs|os|path|child_process)/);
    expect(src).not.toMatch(/\bBun\./);
    expect(src).not.toMatch(/\bprocess\./);
  });
});
