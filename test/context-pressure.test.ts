import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decidePressure, readTranscriptPressure, resetClaudeCodePressure, resolveContextWindow, scanTranscriptPressure, shouldWarn, validatePressureConfigValue,
  type PressureGate,
} from '../src/core/context/pressure.ts';

const gate: PressureGate = { enabled: true, warn_ratio: 0.8, context_window: null, remember_callable: true };
const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'gbrain-pressure-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const assistant = (used: number, model = 'claude-sonnet-5-5') => JSON.stringify({
  type: 'assistant', message: { role: 'assistant', model, usage: { input_tokens: used - 1000, cache_creation_input_tokens: 400, cache_read_input_tokens: 600, output_tokens: 50 } },
});
const boundary = (uuid: string) => JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid });

describe('transcript scan', () => {
  test('newest assistant usage sums input, cache creation and cache read', () => {
    const r = scanTranscriptPressure([assistant(10_000), assistant(170_000)].join('\n'));
    expect(r).toEqual({ usedTokens: 170_000, model: 'claude-sonnet-5-5', boundary: null });
  });
  test('the newest compact boundary keys the segment', () => {
    const r = scanTranscriptPressure([assistant(190_000), boundary('b-1'), assistant(30_000)].join('\n'));
    expect(r?.boundary).toBe('b-1');
    expect(r?.usedTokens).toBe(30_000);
  });
  test('nothing measured since the last compaction means no reading', () => {
    expect(scanTranscriptPressure([assistant(190_000), boundary('b-1')].join('\n'))).toBeNull();
  });
  test('reads only a bounded tail of a large file', () => {
    const dir = tmp();
    const path = join(dir, 't.jsonl');
    writeFileSync(path, `${'x'.repeat(600 * 1024)}\n${assistant(120_000)}\n`);
    expect(readTranscriptPressure(path)?.usedTokens).toBe(120_000);
  });
  test('finds the newest boundary and usage however much was written after them (#15068)', () => {
    const path = join(tmp(), 't.jsonl');
    const output = (kb: number) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'é'.repeat(kb * 512) }] } });
    for (const kb of [100, 300, 3 * 1024]) {
      writeFileSync(path, [assistant(190_000), boundary('b-1'), assistant(20_000), boundary('b-2'), output(kb), output(1), assistant(30_000), output(kb)].join('\n') + '\n');
      expect(readTranscriptPressure(path)).toEqual({ usedTokens: 30_000, model: 'claude-sonnet-5-5', boundary: 'b-2' });
    }
  });
  test('a boundary that is only quoted in a message starts no segment', () => {
    const quoted = JSON.stringify({ type: 'user', message: { role: 'user', content: boundary('b-9') }, toolUseResult: { type: 'system', subtype: 'compact_boundary', uuid: 'b-9' } });
    expect(scanTranscriptPressure([boundary('b-1'), quoted, assistant(30_000), quoted].join('\n'))?.boundary).toBe('b-1');
  });
});

describe('window and decision', () => {
  test('window: config, then 1M marker, then observed fill, else 200k', () => {
    expect(resolveContextWindow({ configured: 32_000, model: null, maxSeen: 0 })).toBe(32_000);
    expect(resolveContextWindow({ configured: null, model: 'claude-sonnet-5-5[1m]', maxSeen: 0 })).toBe(1_000_000);
    expect(resolveContextWindow({ configured: null, model: null, maxSeen: 250_000 })).toBe(1_000_000);
    expect(resolveContextWindow({ configured: null, model: null, maxSeen: 50_000 })).toBe(200_000);
  });

  test('fires once per segment at the threshold, again after a new compaction', () => {
    const stateDir = tmp();
    const base = { gate, sessionKey: 's1', stateDir, model: null };
    expect(decidePressure({ ...base, usedTokens: 100_000, boundary: null }).notice).toBeNull();
    const first = decidePressure({ ...base, usedTokens: 165_000, boundary: null });
    expect(first.notice).toContain('remember');
    expect(first.notice).toContain('items');
    expect(first.percent).toBe(83);
    expect(decidePressure({ ...base, usedTokens: 175_000, boundary: null }).reason).toBe('already_warned');
    expect(decidePressure({ ...base, usedTokens: 20_000, boundary: 'b-2' }).notice).toBeNull();
    expect(decidePressure({ ...base, usedTokens: 170_000, boundary: 'b-2' }).notice).not.toBeNull();
  });

  test('#15068: a compaction past the read tail still lets the next segment warn once the hook resets the state', () => {
    const stateDir = tmp();
    const base = { gate, sessionKey: 'claude-s-15068', stateDir, model: null };
    expect(decidePressure({ ...base, usedTokens: 165_000, boundary: 'a' }).notice).toContain('remember');
    expect(decidePressure({ ...base, usedTokens: 175_000, boundary: 'a' }).reason).toBe('already_warned');
    // The compaction's boundary is now beyond the 256 KB read tail, so the lane reports boundary: null; the
    // stored segment continues and the warned flag carries across the compaction, leaving the new segment quiet.
    expect(decidePressure({ ...base, usedTokens: 170_000, boundary: null }).reason).toBe('already_warned');
    // The PreCompact hook drops the session's pressure state, so the next prompt warns once for the new segment.
    resetClaudeCodePressure('s-15068', stateDir);
    expect(decidePressure({ ...base, usedTokens: 170_000, boundary: null }).notice).toContain('remember');
  });

  test('a large observed fill keeps the 1M window for the session', () => {
    const stateDir = tmp();
    const base = { gate, sessionKey: 's2', stateDir, model: null, boundary: null };
    expect(decidePressure({ ...base, usedTokens: 260_000 }).window).toBe(1_000_000);
    expect(decidePressure({ ...base, usedTokens: 180_000 }).notice).toBeNull();
  });

  test('disabled, missing gate, or remember not callable never warn', () => {
    const stateDir = tmp();
    const base = { sessionKey: 's3', stateDir, model: null, boundary: null, usedTokens: 190_000 };
    expect(decidePressure({ ...base, gate: { ...gate, enabled: false } }).reason).toBe('disabled');
    expect(decidePressure({ ...base, gate: null }).reason).toBe('no_gate');
    expect(decidePressure({ ...base, gate: { ...gate, remember_callable: false } }).reason).toBe('remember_unavailable');
  });

  test('config validation bounds', () => {
    expect(validatePressureConfigValue('memory.pressure.warn_ratio', '0.8')).toBeNull();
    expect(validatePressureConfigValue('memory.pressure.warn_ratio', '1.2')).toContain('0.5 to 0.95');
    expect(validatePressureConfigValue('memory.pressure.context_window', '32000')).toBeNull();
    expect(validatePressureConfigValue('memory.pressure.context_window', 'big')).not.toBeNull();
    expect(validatePressureConfigValue('memory.pressure.enabled', 'maybe')).not.toBeNull();
  });
});

describe('growth-aware trigger', () => {
  test('warns before the ratio when two more turns of the last size would reach the compaction point', () => {
    const stateDir = tmp();
    const base = { gate, sessionKey: 'g1', stateDir, model: null, boundary: null };
    expect(decidePressure({ ...base, usedTokens: 100_000 }).notice).toBeNull();
    // +40k in one turn: 140k + 2 x 40k = 220k >= 0.92 x 200k, though 140k is only 70% full.
    const early = decidePressure({ ...base, usedTokens: 140_000 });
    expect(early.notice).not.toBeNull();
    expect(early.percent).toBe(70);
  });

  test('slow growth below the ratio stays quiet', () => {
    const stateDir = tmp();
    const base = { gate, sessionKey: 'g2', stateDir, model: null, boundary: null };
    decidePressure({ ...base, usedTokens: 100_000 });
    expect(decidePressure({ ...base, usedTokens: 105_000 }).notice).toBeNull();
  });

  test('shouldWarn bounds', () => {
    expect(shouldWarn({ used: 160, window: 200, warnRatio: 0.8, growth: 0 })).toBe(true);
    expect(shouldWarn({ used: 100, window: 200, warnRatio: 0.8, growth: 0 })).toBe(false);
    expect(shouldWarn({ used: 100, window: 200, warnRatio: 0.8, growth: 42 })).toBe(true);
    expect(shouldWarn({ used: 10, window: 0, warnRatio: 0.8, growth: 99 })).toBe(false);
  });
});

describe('context window for a bare Claude model id (#9784)', () => {
  test('a model the Anthropic recipe declares at 1M resolves to 1M before the fill passes 200k', () => {
    expect(resolveContextWindow({ configured: null, model: 'claude-opus-5-5', maxSeen: 190_000 })).toBe(1_000_000);
    expect(resolveContextWindow({ configured: null, model: null, configuredModel: 'claude-sonnet-5-5', maxSeen: 0 })).toBe(1_000_000);
    expect(resolveContextWindow({ configured: null, model: 'claude-opus-5-6', maxSeen: 190_000 })).toBe(1_000_000);
    expect(resolveContextWindow({ configured: null, model: 'claude-sonnet-5-6', maxSeen: 190_000 })).toBe(1_000_000);
  });

  test('a model with no declared window keeps the 200k default', () => {
    expect(resolveContextWindow({ configured: null, model: 'claude-haiku-4-5', maxSeen: 190_000 })).toBe(200_000);
    expect(resolveContextWindow({ configured: null, model: 'some-other-model', maxSeen: 0 })).toBe(200_000);
  });

  test('a 4.x model the recipe lists at 1M keeps the 200k default until the fill passes it', () => {
    expect(resolveContextWindow({ configured: null, model: 'claude-opus-4-6', maxSeen: 150_000 })).toBe(200_000);
    expect(resolveContextWindow({ configured: null, model: 'anthropic:claude-opus-4-8', maxSeen: 0 })).toBe(200_000);
    expect(resolveContextWindow({ configured: null, model: 'claude-opus-4-6', maxSeen: 250_000 })).toBe(1_000_000);
  });

  test('the session model decides; a configured default is read only when the transcript names none', () => {
    expect(resolveContextWindow({ configured: null, model: 'claude-opus-4-6', configuredModel: 'claude-opus-5-5', maxSeen: 190_000 })).toBe(200_000);
    expect(resolveContextWindow({ configured: null, model: 'claude-haiku-4-5', configuredModel: 'claude-opus-5-5', maxSeen: 0 })).toBe(200_000);
  });

  test('explicit config still wins over the declared window', () => {
    expect(resolveContextWindow({ configured: 150_000, model: 'claude-opus-5-5', maxSeen: 0 })).toBe(150_000);
  });
});
