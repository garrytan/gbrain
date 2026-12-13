import { describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { configBooleanFlag, postgresBooleanInput } from '../src/core/pg-boolean-input.ts';

/** Every text over this alphabet up to three characters, plus whitespace and non-ASCII spellings Postgres decides one way or the other. */
function inputs(): string[] {
  const alphabet = ['t', 'r', 'u', 'e', 'f', 'a', 'l', 's', 'y', 'n', 'o', 'T', 'O', 'N', '1', '0', '2', ' '];
  const out = new Set<string>(['', '\t', '\n', '\v', '\f', '\r', ' true ', '\t\nyes\r', '\v\foff\v', '\u00a0true', 'true\u00a0', '\u3000on\u3000',
    't\u200brue', '\u212aes', 'TRUE', 'False', 'oN', 'oFf', 'of', 'tru', 'true', 'trux', 'fals', 'false', 'falsE', 'fals ', ' ye', 'yess', 'noo', 'onn', 'offf', 'off ', 'tru e', '+1', '-1', '01', '1.0', 'truE', 'YeS', 'nO']);
  let layer = [''];
  for (let length = 1; length <= 3; length++) {
    layer = layer.flatMap(prefix => alphabet.map(c => prefix + c));
    for (const text of layer) out.add(text);
  }
  return [...out];
}

describe('postgresBooleanInput', () => {
  test('agrees with the ::boolean cast of a real Postgres engine on every input, including the refusals', async () => {
    const db = new PGlite();
    try {
      const mismatches: Array<{ text: string; postgres: boolean | null; helper: boolean | null }> = [];
      for (const text of inputs()) {
        let postgres: boolean | null;
        try { postgres = ((await db.query<{ v: boolean }>('SELECT $1::text::boolean AS v', [text])).rows[0]).v; } catch { postgres = null; }
        const helper = postgresBooleanInput(text);
        if (helper !== postgres) mismatches.push({ text, postgres, helper });
      }
      expect(mismatches).toEqual([]);
    } finally { await db.close(); }
  }, 120_000);
});

describe('configBooleanFlag', () => {
  test('reads a missing key, a JSON null, and a config given as JSON text the way COALESCE((config->>key)::boolean, false) does', () => {
    expect(configBooleanFlag({}, 'owner_only')).toBe(false);
    expect(configBooleanFlag({ owner_only: null }, 'owner_only')).toBe(false);
    expect(configBooleanFlag('{"owner_only":"ye"}', 'owner_only')).toBe(true);
    expect(configBooleanFlag('not json', 'owner_only')).toBe(false);
    expect(configBooleanFlag(null, 'owner_only')).toBe(false);
    expect(configBooleanFlag({ owner_only: true }, 'owner_only')).toBe(true);
    expect(configBooleanFlag({ owner_only: 1 }, 'owner_only')).toBe(true);
    expect(configBooleanFlag({ owner_only: 0 }, 'owner_only')).toBe(false);
  });
  test('refuses what the cast refuses with SQLSTATE 22P02, including an object or an array', () => {
    for (const flag of ['maybe', '', 'o', 2, -1, {}, [], [true]]) {
      expect(() => configBooleanFlag({ owner_only: flag }, 'owner_only')).toThrow(expect.objectContaining({ code: '22P02' }));
    }
  });
});
