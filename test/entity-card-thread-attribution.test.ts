/**
 * Open threads keep the speaker of the commitment fact behind them.
 *
 * Protects: an entity card's commitment thread built from a saved fact carries
 * the fact's `attributed_to`, and the thread renderers mark an
 * assistant-attributed one "(assistant said)", as the context pack already
 * marks the same fact under "## Entity facts" (renderFactLine): the pack's
 * "## Open threads" line and the `gbrain entity` text. A user's commitment and
 * one with no recorded speaker stay unmarked. Regression: the thread dropped
 * the speaker, so an assistant's own commitment (for example a rule it set
 * itself) read as the person's open commitment.
 * Seams: none (in-memory PGLite, the real context_pack and entity ops).
 * Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { __resetHotMemoryCacheForTests } from '../src/core/facts/meta-hook.ts';
import { formatEntityResult } from '../src/cli/entity-format.ts';
import type { FactAttribution } from '../src/core/engine.ts';

const ASSISTANT = 'The assistant will only edit the file alice-example names';
const USER = 'Send the deck to acme-example by Friday';
const UNATTRIBUTED = 'Review the fund-a term sheet';

let engine: PGLiteEngine;
const noop = { info() {}, warn() {}, error() {} };
const ctx = () => ({ engine, config: { engine: 'pglite' }, logger: noop, dryRun: false, remote: true, sourceId: 'default',
  takesHoldersAllowList: ['world'] }) as unknown as OperationContext;

async function commitment(text: string, attributed_to?: FactAttribution): Promise<void> {
  await engine.insertFact({ fact: text, kind: 'commitment', entity_slug: 'people/alice-example', visibility: 'world',
    source: 'thread-attribution-test', ...(attributed_to ? { attributed_to } : {}) }, { source_id: 'default' });
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline)
    VALUES ('people/alice-example', 'default', 'person', 'Alice Example', 'Alice Example, a founder at acme-example.', '')`);
  await commitment(ASSISTANT, 'assistant');
  await commitment(USER, 'user');
  await commitment(UNATTRIBUTED);
}, 120_000);
afterAll(async () => { await engine.disconnect(); });

describe('open threads keep the speaker of a commitment fact', () => {
  test('context_pack: the Open threads line marks the assistant\'s commitment, not the user\'s or an unattributed one', async () => {
    __resetHotMemoryCacheForTests();
    const res = await operationsByName.context_pack!.handler(ctx(), { entities: 'Alice Example' }) as {
      text: string; open_threads: Array<{ text: string; attributed_to?: string }>;
    };
    const speakers = Object.fromEntries(res.open_threads.map((t) => [t.text, t.attributed_to ?? null]));
    expect(speakers).toEqual({ [ASSISTANT]: 'assistant', [USER]: 'user', [UNATTRIBUTED]: null });
    const threadLines = res.text.split('\n').filter((l) => l.startsWith('- [commitment] '));
    expect(threadLines).toHaveLength(3);
    const lineOf = (text: string) => threadLines.find((l) => l.includes(text))!;
    expect(lineOf(ASSISTANT).startsWith('- [commitment] (assistant said) ')).toBe(true);
    expect(lineOf(USER)).not.toContain('(assistant said)');
    expect(lineOf(UNATTRIBUTED)).not.toContain('(assistant said)');
  });

  test('gbrain entity text marks the assistant\'s commitment thread the same way', async () => {
    const res = await operationsByName.entity!.handler(ctx(), { name: 'Alice Example' });
    const threadLines = formatEntityResult(res).split('\n').filter((l) => l.startsWith('    [commitment] '));
    expect(threadLines).toHaveLength(3);
    const lineOf = (text: string) => threadLines.find((l) => l.includes(text))!;
    expect(lineOf(ASSISTANT).startsWith(`    [commitment] (assistant said) ${ASSISTANT}`)).toBe(true);
    expect(lineOf(USER).startsWith(`    [commitment] ${USER}`)).toBe(true);
    expect(lineOf(UNATTRIBUTED).startsWith(`    [commitment] ${UNATTRIBUTED}`)).toBe(true);
  });
});
