/**
 * Tests for the whitespace false-positive in confirmDiskLeakLocally (#12954):
 * a claim whose only disk/live difference is spacing still has the same
 * normalized occurrence count on both sides, so nothing was removed.
 */
import { describe, test, expect } from 'bun:test';
import { confirmDiskLeakLocally } from '../src/core/context/compiled-withdrawal-digest.ts';

describe('confirmDiskLeakLocally: whitespace-only live differences (#12954)', () => {
  test('double-spaced live copy is not a removal', () => {
    // disk has "Blue copper forms here"; live has the same words with two
    // spaces. The raw text count says disk 1 > live 0, but the normalized
    // counts are equal (1 on both sides) — the claim still lives, reworded.
    const result = confirmDiskLeakLocally(
      'Blue copper forms here',
      'Blue  copper forms here',
      new Set(),
      ['Blue copper forms here'],
    );
    expect(result).toBeNull();
  });

  test('a genuinely removed claim still confirms', () => {
    const result = confirmDiskLeakLocally(
      'Blue copper forms here',
      'Blue rain forms here',
      new Set(),
      ['Blue copper forms here'],
    );
    expect(result).not.toBeNull();
    expect(result?.confirmation).toBe('withdrawn_text');
    expect(result?.matches).toBe(1);
  });

  test('a claim removed while a different sentence stays still confirms', () => {
    const result = confirmDiskLeakLocally(
      'Blue copper forms here\nRain gathers at dawn',
      'Rain gathers at dawn',
      new Set(),
      ['Blue copper forms here'],
    );
    expect(result).not.toBeNull();
    expect(result?.confirmation).toBe('withdrawn_text');
  });
});
