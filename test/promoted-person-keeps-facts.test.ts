/**
 * #14227: `gbrain people promote` moves the facts about "my sister" to her page, and they stay there when one of the chats
 * gets another message and is read again: in the same words, in other words, and when the model names the subject or not.
 * What the promote didn't settle stays where it is: a name only some facts of which were moved, a name two people share, an
 * undone promote, a line the assistant said, a fact for every agent when the page is private, and another person's fact.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { OWNER_FALLBACK_NOTE } from '../src/core/facts/conversation-owner-guard.ts';
import { inheritRelinkedEntities } from '../src/core/facts/conversation-relink-carry.ts';
import type { ExtractedFact } from '../src/core/facts/extract.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { candidateId } from '../src/core/people/names.ts';
import { recordPeopleVerdict } from '../src/core/people/decisions.ts';
import { promote, undoPromote } from '../src/core/people/promote.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const SRC = 'default', DANA = 'people/dana-example', SISTER = candidateId(SRC, 'relationship/sister');
const fact = (text: string, entity: string | null = null, said: 'user' | 'assistant' = 'user') =>
  ({ fact: text, kind: 'fact', entity_slug: entity, confidence: 0.9, source: 'test', notability: 'high', attributed_to: said }) as ExtractedFact;
const CHATS = ["User's sister is allergic to peanuts.", "User's sister moved to Porto.", "User's sister adopted a dog."];
const page = (i: number) => `conversations/2026-03-0${i + 1}/chat`;

for (const backend of testBackends()) describe(backend, () => {
  let engine: BrainEngine, pglite: PGLiteEngine | undefined, close: (() => Promise<void>) | undefined;
  let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
  beforeAll(async () => {
    if (backend === 'postgres') template = await persistencePostgresTemplate(requirePostgresTestDatabase());
    else { pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); }
  }, 120_000);
  afterAll(async () => { await template?.dispose(); await pglite?.disconnect(); });
  beforeEach(async () => {
    if (pglite) { engine = pglite; await resetPgliteState(pglite); } else { const c = await template!.clone(); engine = c.engine; close = c.close; }
  }, 60_000);
  afterEach(async () => { if (close) { await disposePersistenceConsumer(engine); await close(); close = undefined; } });

  const ctx = () => ({ engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: SRC, logger: { info() {}, warn() {}, error() {} } }) as unknown as OperationContext;
  const quiet = async <T>(run: () => Promise<T>) => {
    const spy = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try { return await run(); } finally { spy.mockRestore(); }
  };
  /** The chat as it is now, read again; `facts` is what the model finds in it. */
  const read = (i: number, facts: ExtractedFact[]) => quiet(async () => {
    await engine.putPage(page(i), { type: 'conversation' as never, title: 'Chat', timeline: '', frontmatter: { date: `2026-03-0${i + 1}` }, effective_date: new Date(`2026-03-0${i + 1}`), effective_date_source: 'date',
      compiled_truth: [...facts.map(f => f.fact), 'Thanks.'].map((line, n) => `**user** (2026-03-0${i + 1} 9:0${n} AM): ${line}`).join('\n') }, { sourceId: SRC });
    await disposePersistenceConsumer(engine);
    await runExtractConversationFactsCore(engine, { sourceId: SRC, slugs: [page(i)], sleepMs: 0, overrideDisabled: true, workers: 1, force: true, extractor: async () => facts.map(f => ({ ...f })) });
  });
  const start = async (entity: string | null = "User's sister") => {
    for (const [key, value] of [['facts.extraction_enabled', 'true'], ['facts.default_visibility', 'private'], ['conversation_parser.llm_fallback_enabled', 'false']] as const) await engine.setConfig(key, value);
    for (const [i, text] of CHATS.entries()) await read(i, [fact(text, entity)]);
  };
  const move = async (opts: { facts?: number[]; slug?: string; name?: string; into?: string } = {}) => {
    const named = { sourceId: SRC, candidate: SISTER, slug: DANA, name: 'Dana Example', ...opts };
    const preview = await quiet(() => promote(ctx(), { ...named, dryRun: true }));
    return quiet(() => promote(ctx(), { ...named, expect: preview.digest }));
  };
  const dana = async () => ((await operationsByName.recall!.handler(ctx(), { entity: DANA })) as { facts: Array<{ fact: string }> }).facts.map(f => f.fact).sort();
  const live = (i: number) => engine.executeRaw<{ id: number; fact: string; entity_slug: string | null }>(
    "SELECT id::int AS id, fact, entity_slug FROM facts WHERE source_markdown_slug = $1 AND expired_at IS NULL AND fact NOT LIKE 'EXTRACTION_%' ORDER BY id", [page(i)]);

  for (const [subject, entity] of [['the model names the subject', "User's sister"], ['the model names no subject', null]] as const) {
    test(`facts stay with the person when a chat is read again: ${subject}`, async () => {
      await start(entity);
      await move();
      expect(await dana()).toEqual([...CHATS].sort());
      await read(0, [fact(CHATS[0]!, entity), fact('The weather is better now.')]);
      await read(1, [fact("User's sister lives in Porto now.", entity)]);
      await read(2, [fact("User's sister has a dog.", entity === null ? "User's sister" : null)]);
      const now = [CHATS[0]!, "User's sister lives in Porto now.", "User's sister has a dog."].sort();
      expect(await dana()).toEqual(now);
      expect((await live(0)).map(f => f.entity_slug)).toEqual([DANA, null]);
      for (let i = 0; i < 3; i++) await read(i, [fact(now.find(f => [/peanuts/, /Porto/, /dog/][i]!.test(f))!, entity)]);
      expect(await dana()).toEqual(now);
    });
  }

  test('another name, a line the assistant said and a fact for every agent do not follow', async () => {
    await start();
    await move();
    await read(0, [fact(CHATS[0]!, "User's sister"), fact('Erin Example is allergic to cats.', 'Erin Example'), fact("User's sister should try a new diet.", "User's sister", 'assistant')]);
    expect((await live(0)).map(f => f.entity_slug === DANA)).toEqual([true, false, false]);
    await engine.setConfig('facts.default_visibility', 'world');
    await read(1, [fact("User's sister lives in Porto now.", "User's sister")]);
    expect((await live(1)).map(f => f.entity_slug === DANA)).toEqual([false]);
  });

  test("the owner's own fact that mentions the person stays with the owner; a claim the promote moved follows it", async () => {
    await start();
    await move();
    const owner = 'people/alice-example', own = (text: string) => ({ fact: text, entity_slug: owner, context: `from the chat; ${OWNER_FALLBACK_NOTE}`, attributed_to: 'user' as const, visibility: 'private' });
    const rows = await inheritRelinkedEntities(engine, SRC, page(0), [own("User has a shellfish allergy that User's sister does not have."), own(CHATS[0]!)], { activeScope: { kind: 'all' } });
    expect(rows.map(r => r.entity_slug)).toEqual([owner, DANA]);
  });

  test('a promote of some facts only moves no others, until the name is promoted onto the page again', async () => {
    await start();
    await read(0, [fact(CHATS[0]!, "User's sister"), fact("User's sister hates flying.", "User's sister")]);
    const [one] = await live(0);
    await move({ facts: [one!.id] });
    await read(0, [fact(CHATS[0]!, "User's sister"), fact("User's sister is afraid of flying.", "User's sister"), fact("User's sister has a nut allergy.", "User's sister")]);
    expect(await dana()).toEqual([CHATS[0]!]);
    await move({ slug: undefined, name: undefined, into: DANA });
    expect(await dana()).toEqual([...CHATS, "User's sister is afraid of flying.", "User's sister has a nut allergy."].sort());
  });

  test('an undone promote and a name two people share move nothing', async () => {
    await start(null);
    const done = await move();
    await read(2, [fact("User's sister has a dog.")]);
    await quiet(() => undoPromote(ctx(), done.receipt_id!));
    await read(0, [fact(CHATS[0]!, "User's sister"), fact("User's sister has a nut allergy.", "User's sister")]);
    expect((await live(0)).some(f => f.entity_slug === DANA)).toBe(false);
    await read(2, [fact("User's sister has a dog.")]);
    expect((await live(2)).some(f => f.entity_slug === DANA)).toBe(false);
    await quiet(() => recordPeopleVerdict(ctx(), SRC, SISTER, 'mixed_name'));
    const ids = (await live(1)).map(f => f.id);
    const other = 'people/dana-example-sister';
    await move({ facts: ids, slug: other });
    expect((await live(1)).map(f => f.entity_slug)).toEqual([other]);
    await read(1, [fact("User's sister lives in Porto now.", "User's sister")]);
    expect((await live(1)).some(f => f.entity_slug === other)).toBe(false);
  });
});
