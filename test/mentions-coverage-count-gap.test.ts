/**
 * Mention coverage keeps a page that was written between the pass's count and its status write (PGLite).
 * test/e2e/mentions-coverage-count-gap.test.ts runs the same cases on Postgres; test/helpers/mention-count-gap.ts holds them.
 *
 * Protects: `mention_index_status.pending` is a count taken by one statement and `counted_at` is saved by a later one;
 * coverage adds only the due pages written at or after `counted_at`. A page written after the count and before the
 * status write has `updated_at` before `counted_at` and is in neither number, so coverage says `complete` while a page
 * is unscanned. Regression: `counted_at` was `now()` of the write. A page whose write transaction began before the
 * count and committed after it is in the same position, since its `updated_at` is its transaction's start.
 *
 * The times are fixed by SQL and a hook between the count and the write, so no case depends on how fast writes run.
 * PGLite runs one transaction at a time, so its long-transaction cases commit the page right after the count with
 * `updated_at` set back; the Postgres file runs a real second transaction.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import type { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MENTION_COUNT_MARGIN_SECONDS } from '../src/core/mentions/pass.ts';
import { backdatedWriter, defineCountGapCases } from './helpers/mention-count-gap.ts';
import { mentionBrain, resetMentionBrain } from './helpers/mention-brain.ts';

let engine: PGLiteEngine;

beforeAll(async () => { engine = await mentionBrain(); }, 120_000);
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await resetMentionBrain(engine); });

defineCountGapCases(() => engine, backdatedWriter);

test('the Rust store saves the same margin as the TypeScript pass', () => {
  const source = readFileSync(new URL('../rust/crates/gbrain-store/src/mention_state.rs', import.meta.url), 'utf8');
  const declared = /pub const MENTION_COUNT_MARGIN_US: i64 = (\d+) \* 1_000_000;/.exec(source);
  expect(declared).not.toBeNull();
  expect(Number(declared![1])).toBe(MENTION_COUNT_MARGIN_SECONDS);
});
