import { describe, expect, test } from 'bun:test';
import { dump } from 'js-yaml';
import {
  FRONTMATTER_SCHEMA,
  dumpFrontmatterYaml,
  parseDataFrontmatter,
  stringifyDataFrontmatter,
} from '../src/core/data-frontmatter.ts';
import { frontmatterIdentity } from '../src/core/sync-rename-identity.ts';

describe('frontmatter unsafe integer preservation (#11920)', () => {
  test('keeps integers outside Number.MAX_SAFE_INTEGER as exact strings and quotes them on YAML round-trip', () => {
    const src = [
      '---',
      'discord_id: 1234567890123456789',
      'neg_id: -1234567890123456789',
      'safe_id: 9007199254740991',
      '---',
      'Body',
      '',
    ].join('\n');

    const parsed = parseDataFrontmatter(src);
    expect(parsed.data.discord_id).toBe('1234567890123456789');
    expect(parsed.data.neg_id).toBe('-1234567890123456789');
    expect(parsed.data.safe_id).toBe(9007199254740991);

    const yaml = dumpFrontmatterYaml(parsed.data);
    expect(yaml).toContain("discord_id: '1234567890123456789'");
    expect(yaml).toContain("neg_id: '-1234567890123456789'");

    const roundTripped = parseDataFrontmatter(stringifyDataFrontmatter(parsed.content, parsed.data));
    expect(roundTripped.data.discord_id).toBe('1234567890123456789');
    expect(roundTripped.data.neg_id).toBe('-1234567890123456789');
    expect(roundTripped.data.safe_id).toBe(9007199254740991);
    expect(dump({ count: 42 }, { schema: FRONTMATTER_SCHEMA })).toContain('count: 42');
  });
});

describe('frontmatter lone surrogate replacement (#11929)', () => {
  test('replaces lone high and low surrogates with U+FFFD while preserving valid surrogate pairs', () => {
    const src = [
      '---',
      'high: "a\\ud83cb"',
      'low: "c\\udc00d"',
      'emoji: "ok \\ud83d\\ude00"',
      'nested:',
      '  - "x\\ud800y"',
      '---',
      'Body',
      '',
    ].join('\n');

    const parsed = parseDataFrontmatter(src);
    expect(parsed.data.high).toBe('a\ufffdb');
    expect(parsed.data.low).toBe('c\ufffdd');
    expect(parsed.data.emoji).toBe('ok \u{1f600}');
    expect(parsed.data.nested).toEqual(['x\ufffdy']);
  });

  test('replaces consecutive lone surrogates cleanly with U+FFFD', () => {
    const src = '---\nlows: "\\ude80\\ude80"\nhighs: "\\ud800\\ud800"\n---\nBody\n';
    const parsed = parseDataFrontmatter(src);
    expect(parsed.data.lows).toBe('\ufffd\ufffd');
    expect(parsed.data.highs).toBe('\ufffd\ufffd');
  });

  test('rejects keys that collide once lone surrogates are replaced', () => {
    const src = '---\n"k\\ud800": 1\n"k\\ud801": 2\n---\nBody\n';
    expect(() => parseDataFrontmatter(src)).toThrow(/appears twice/);
  });

  test('preserves S-51 frontmatterIdentity absence for lone surrogates in title while keeping clean titles alongside lone surrogates in other keys', () => {
    expect(frontmatterIdentity('---\ntitle: "a\\uD800b"\nid: "\\uDC00"\n---\nbody')).toMatchObject({ title: null, id: null });
    expect(frontmatterIdentity('---json\n{"title": "a\\uD800b"}\n---\nbody')).toMatchObject({ title: null });
    expect(frontmatterIdentity('---\ntitle: "Clean title"\nsummary: "party \\ud83c"\n---\nbody')).toMatchObject({ title: 'Clean title' });
  });
});
