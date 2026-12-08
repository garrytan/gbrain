/**
 * captureIntact (src/shadow/capture-hooks.ts) reads the trigger catalog, then the current generation's marker row. A read
 * that fails because the capture tables are gone reads as "not marked", so a repair runs; an engine capability refusal
 * is not that, and must reach the caller instead of reading as a capture that needs repair.
 */
import { describe, expect, test } from 'bun:test';
import { captureIntact, CAPTURE_MARKED_SQL } from '../src/shadow/capture-hooks.ts';
import type { BrainEngine } from '../src/core/engine.ts';

/** A primary whose catalog shows `pages` fully hooked, and whose marker read fails with `markerError`. */
function primary(markerError: unknown): BrainEngine {
  const executeRaw = async (sql: string): Promise<unknown[]> => {
    if (sql.includes(CAPTURE_MARKED_SQL)) throw markerError;
    if (sql.includes('count(')) return [{ name: 'pages', n: 4 }];
    return [{ name: 'pages' }];
  };
  return { executeRaw } as unknown as BrainEngine;
}

describe('captureIntact: the marker read', () => {
  test('an engine capability refusal reaches the caller', async () => {
    const refusal = Object.assign(new Error('the engine cannot run raw SQL'), { code: 'engine_capability_missing' });
    await expect(captureIntact(primary(refusal))).rejects.toBe(refusal);
  });

  test('missing capture tables read as not intact, so a repair runs', async () => {
    const missing = Object.assign(new Error('relation "engine_shadow_capture_state" does not exist'), { code: '42P01' });
    expect(await captureIntact(primary(missing))).toBe(false);
  });
});
