import { describe, expect, test } from 'bun:test';
import { normalizeSlot, normalizeSlotScope } from '../src/core/facts/slots.ts';

describe('#12026: normalizeSlotScope rejects separator-only scopes', () => {
  test('returns null for separator-only scopes instead of widening to unscoped slot', () => {
    expect(normalizeSlotScope(undefined, 'vendor')).toBe('');
    expect(normalizeSlotScope('', 'vendor')).toBe('');
    expect(normalizeSlotScope('   ', 'vendor')).toBe('');
    expect(normalizeSlotScope('---', 'vendor')).toBeNull();
    expect(normalizeSlotScope('_-_', 'vendor')).toBeNull();
    expect(normalizeSlotScope(' _- ', 'lead')).toBeNull();
    expect(normalizeSlot('vendor', 'Example', 'projects/demo')?.dimension).toBe('vendor');
    expect(normalizeSlot('vendor:cloud', 'Example', 'projects/demo')?.dimension).toBe('vendor:cloud');
    expect(normalizeSlot('vendor:---', 'Example', 'projects/demo')).toBeNull();
    expect(normalizeSlot('vendor', 'Example', 'projects/demo', '_-_')).toBeNull();
  });
});
