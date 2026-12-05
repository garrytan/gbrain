import { describe, expect, test } from 'bun:test';
import * as patterns from '../src/core/cycle/patterns.ts';

// On the base tree distinctOrigins does not exist; fall back to a per-slug count
// so the assertion fails (rather than throwing) there.
const count = (slugs: string[]): number =>
  typeof (patterns as any).distinctOrigins === 'function'
    ? (patterns as any).distinctOrigins(slugs.map(slug => ({ slug })))
    : slugs.length;

describe('patterns min_evidence counts distinct origin transcripts (#11068)', () => {
  test('three reflections from one transcript count once', () => {
    expect(count([
      'wiki/personal/reflections/2026-08-01-x-abc123',
      'wiki/personal/reflections/2026-08-01-y-abc123',
      'wiki/personal/reflections/2026-08-01-z-abc123-c2',
    ])).toBe(1);
  });

  test('different transcripts and suffix-less slugs count separately', () => {
    expect(count([
      'wiki/personal/reflections/2026-08-01-x-abc123',
      'wiki/personal/reflections/2026-08-02-x-def456',
      'wiki/personal/reflections/2026-08-03-reflection',
    ])).toBe(3);
  });
});
