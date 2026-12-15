/**
 * C1 carry parity: the saved facts a `search` shows for the entity it names (search/entity-facts.ts
 * entitySavedFacts) read through the typed member `readEntityNewestFacts`, so they reach the caller on every engine.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a search that names a person returns that person's newest saved facts in `saved_facts`, the
 *    same rows on every arm. The local CLI also reads a private fact and a fact saved from a private page; a remote
 *    (MCP) caller with no private-facts grant reads neither. A refusal of the member is rethrown, never shown as "no facts".
 *  - Regression: the reader ran its own SQL text and caught every error, so on a Rust brain the refusal of that SQL
 *    left `saved_facts` empty with no sign.
 *  - Why existing coverage misses it: the c1-carry-saved-facts tests pin the word-match block (matchSavedFacts); main's
 *    slot-ends-callers.test.ts calls the reader alone and also needs members the carry does not serve yet.
 *  - Seam: the search op with a response-meta sink (`query` also returns these facts as fact rows from its facts arm,
 *    which hides this read there); the refusal case wraps the engine so the member refuses.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { operations } from '../../src/core/operations.ts';
import { resolveQueryEntities } from '../../src/core/search/alias-fanout.ts';
import { entitySavedFacts } from '../../src/core/search/entity-facts.ts';
import { remoteCallerAccess } from '../../src/core/access/caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ALICE = 'people/alice-example';
const CHAT = 'meetings/chat-a';
const DIARY = 'notes/alice-diary';
// The fact texts share no word with the query, so only the entity read (not the word match) can return them.
const TEA = 'Prefers green tea in the morning.';
const BOAT = 'Owns a small sailing boat.';
const SECRET = 'Keeps a spare key under the mat.';
// A world fact saved from a private page: a remote caller's private-provenance rule hides it.
const DIARY_FACT = 'Walks the dog at dawn.';

async function seed(engine: BrainEngine): Promise<void> {
  await engine.putPage(ALICE, { type: 'person' as const, title: 'Alice Example', compiled_truth: 'Alice Example is a person.', timeline: '' });
  // The page the facts were saved from: a private fact reads under a grant only while its page is open.
  await engine.putPage(CHAT, { type: 'note', title: 'Chat A', compiled_truth: 'Chat notes.', timeline: '', frontmatter: {} });
  await engine.putPage(DIARY, { type: 'note', title: 'Diary', compiled_truth: 'Diary notes.', timeline: '', frontmatter: { visibility: 'private' } });
  const fact = (text: string, visibility: 'world' | 'private', row: number, page = CHAT) => ({ fact: text, entity_slug: ALICE, visibility,
    source: 'fixture', embedding: null, valid_from: new Date('2024-03-01T00:00:00Z'), source_markdown_slug: page, row_num: row }) as never;
  await engine.insertFacts([fact(TEA, 'world', 1), fact(BOAT, 'world', 2), fact(SECRET, 'private', 3)], { source_id: 'default' });
  await engine.insertFacts([fact(DIARY_FACT, 'world', 1, DIARY)], { source_id: 'default' });
}

function ctxFor(engine: BrainEngine, meta: Record<string, unknown>, isRemote: boolean): OperationContext {
  const base = { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: 'default',
    logger: { info() {}, warn() {}, error() {} }, emitNotice: () => {}, emitResponseMeta: (k: string, v: unknown) => { meta[k] = v; } };
  return (isRemote ? { ...base, remote: true, transport: 'stdio', takesHoldersAllowList: ['world'] } : base) as unknown as OperationContext;
}

const shown = (facts: unknown) => ((facts ?? []) as Array<{ fact: string }>).map(f => /```text\n([^\n]*)\n```/.exec(f.fact)?.[1] ?? f.fact).sort();

describe('engine parity: the saved facts of the entity a search names', () => {
  parityTest('a search that names a person shows its saved facts: the local CLI with the private ones, a remote caller without them', {
    methods: ['putPage', 'insertFacts', 'readEntityNewestFacts'],
  }, async (engine) => {
    await seed(engine);
    const out: Record<string, string[]> = {};
    for (const [who, isRemote] of [['local', false], ['remote', true]] as const) {
      const meta: Record<string, unknown> = {};
      await operations.find(o => o.name === 'search')!.handler(ctxFor(engine, meta, isRemote), { query: 'Alice Example' });
      out[who] = shown((meta.retrieval as { saved_facts?: unknown } | undefined)?.saved_facts);
    }
    expect(out).toEqual({ local: [BOAT, DIARY_FACT, SECRET, TEA].sort(), remote: [BOAT, TEA].sort() });
    return out;
  });

  parityTest('a refusal of the entity facts read is rethrown, not shown as no facts', {
    methods: ['putPage', 'insertFacts'],
  }, async (engine) => {
    await seed(engine);
    const entity = (await resolveQueryEntities(engine, 'Alice Example', { sourceId: 'default', excludePrivate: false }))[0]!;
    const refusing = new Proxy(engine, { get(target, key) {
      if (key === 'readEntityNewestFacts') return async () => { throw Object.assign(new Error('readEntityNewestFacts refused'), { code: 'engine_capability_missing' }); };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const got = await entitySavedFacts(refusing, entity, { remote: false, excludePrivate: false }).then(f => ({ facts: shown(f) }), (e: { code?: string }) => ({ code: e.code }));
    expect(got).toEqual({ code: 'engine_capability_missing' });
    return got;
  });

  parityTest('a remote caller whose private-facts grant names the source reads the private fact on SQL and is refused by name on Rust', {
    methods: ['putPage', 'insertFacts', 'readEntityNewestFacts'],
  }, async (engine, backend) => {
    await seed(engine);
    const entity = (await resolveQueryEntities(engine, 'Alice Example', { sourceId: 'default', excludePrivate: false }))[0]!;
    const access = { ...(await remoteCallerAccess(engine, undefined, [], 'stdio')), privateFactSources: ['default'] };
    const read = () => withCallerAccess(access, () => entitySavedFacts(engine, entity, { remote: true, excludePrivate: true }));
    if (backend !== 'rust') {
      expect(shown(await read())).toEqual([BOAT, SECRET, TEA].sort());
      return [];
    }
    // A store that served this without the grant rule would answer world-only: it must refuse instead.
    try { await read(); } catch (error) {
      expect({ code: (error as { code?: string }).code, names: /readEntityNewestFacts/.test(String((error as Error).message)), why: /grant/.test(String((error as Error).message)) })
        .toEqual({ code: 'engine_capability_missing', names: true, why: true });
      throw error;
    }
    throw new Error('Rust must refuse an entity facts read that a private-facts grant widens');
  });
});

test('the Rust arm compares the search and refusal cases and refuses only the grant-widened one', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-entity-saved-facts.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 1, diverged: 0 });
});
