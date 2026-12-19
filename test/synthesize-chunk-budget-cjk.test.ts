/**
 * Dream synthesis splits each transcript into chunks of at most `computeChunkCharBudget(model)` characters: the
 * model's context window × 0.9 headroom × CHARS_PER_TOKEN (3.5), a characters-per-token ratio for English text.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: every chunk stays within the token budget the character budget stands for, by gbrain's own
 *     estimateTokens (CJK one token per character); English transcripts split exactly as before; chunks rejoin to the
 *     transcript and repeat byte-identical for the same inputs (D9).
 *  2. Regression: the split counted characters only, so a Japanese transcript of 400,000 characters stayed one chunk for
 *     a 200,000-token model (budget 630,000 characters): about 355,000 tokens against the 180,000 the budget allows,
 *     more than the model's whole window. Fails on master.
 *  3. Existing coverage: cycle-synthesize-chunker and synthesize-chunk-budget use ASCII text (one non-BMP character).
 *  4. Seam: `computeChunkCharBudget` + `splitTranscriptByBudget`, both pure.
 */
import { describe, expect, test } from 'bun:test';
import { computeChunkCharBudget, splitTranscriptByBudget } from '../src/core/cycle/synthesize.ts';
import { estimateTokens } from '../src/core/search/token-budget.ts';

const MODEL = 'anthropic:claude-sonnet-4-6'; // 200,000-token window in the official recipe
const BUDGET_TOKENS = 200_000 * 0.9;
const HASH = 'cafebabedeadbeef';
const repeatTo = (line: string, chars: number) => line.repeat(Math.ceil(chars / line.length));

describe('splitTranscriptByBudget keeps every chunk inside the token budget', () => {
  const maxChars = computeChunkCharBudget(MODEL, null);

  test('a 400,000-character Japanese transcript splits into chunks within the budget', () => {
    const japanese = repeatTo('ユーザー：来期の予算について確認したいです。\nアシスタント：承知しました。資料を確認します。\n', 400_000);
    expect(estimateTokens(japanese)).toBeGreaterThan(BUDGET_TOKENS);
    const chunks = splitTranscriptByBudget(japanese, HASH, maxChars);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(estimateTokens(chunk)).toBeLessThanOrEqual(BUDGET_TOKENS);
    expect(chunks.join('')).toBe(japanese);
    expect(JSON.stringify(splitTranscriptByBudget(japanese, HASH, maxChars))).toBe(JSON.stringify(chunks));
  });

  test('a mixed English and Chinese transcript stays within the budget too', () => {
    const mixed = repeatTo('User: please check the 2026 budget review notes.\n助手：好的，我会检查二零二六年的预算审查记录，并整理要点。\n', 600_000);
    for (const chunk of splitTranscriptByBudget(mixed, HASH, maxChars)) expect(estimateTokens(chunk)).toBeLessThanOrEqual(BUDGET_TOKENS);
  });

  test('an English transcript splits on the character budget, as before', () => {
    const english = repeatTo('User: please check the budget review notes.\nAssistant: sure, reading them now.\n', 1_000_000);
    const chunks = splitTranscriptByBudget(english, HASH, maxChars);
    expect(chunks.length).toBe(2);
    expect(chunks[0]!.length).toBeGreaterThan(maxChars / 2);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(maxChars);
  });

  test('a transcript under the budget stays one chunk', () => {
    const short = repeatTo('ユーザー：こんにちは。\n', 1_000);
    expect(splitTranscriptByBudget(short, HASH, maxChars)).toEqual([short]);
  });
});
