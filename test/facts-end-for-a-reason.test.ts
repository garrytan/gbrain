/**
 * A shared fact ends only when the page or the user ends it (#13053, #14735).
 *   - An agent that reads a page, adds a code block and sends the text back keeps the block and every fact below it; and
 *     a facts table that lands in a code block some other way is held for the user, not read as deleted.
 *   - A fact saved before its page existed is the fact the new page states, so correcting it there corrects it.
 */
import { describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { withCoordinatedWrite, withTrustPromotion } from '../src/core/persistence/context.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const T = '```';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const call = (ctx: OperationContext, name: string, params: Record<string, unknown>) =>
  operationsByName[name]!.handler(ctx, { request_id: randomUUID(), wait_ms: 30_000, ...params }) as Promise<Record<string, any>>;
const recalled = async (ctx: OperationContext, entity: string) => ((await call(ctx, 'recall', { entity })).facts as Array<{ fact: string }>).map(f => f.fact).sort();
const revisionOf = async (engine: ManagedBrain['engine'], slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;

const ALICE = 'people/alice-example', INTRO = 'Works on the harbour project.';
const FACTS = ['Alice Example leads the harbour project', 'Alice Example prefers calls before nine'];
const BLOCK = `${T}\ngate open 4512\n${T}`;

const NOTE = 'notes/kitchen-remodel', SOURCE = 'chat 2026-12-01', MARCH = 'The kitchen remodel starts in March.', APRIL = 'The kitchen remodel starts in April.';
const row = (n: number, claim: string, cells: { visibility?: string; until?: string; source?: string; context?: string } = {}) =>
  `| ${n} | ${claim} | fact | 1.0 | ${cells.visibility ?? 'world'} | medium |  | ${cells.until ?? ''} | ${cells.source ?? SOURCE} | ${cells.context ?? ''} |`;
const note = (...rows: string[]) => ['---', 'type: note', 'title: Kitchen remodel', '---', '', 'Notes about the remodel.', '', '## Facts', '',
  '<!--- gbrain:facts:begin -->', '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
  '|---|---|---|---|---|---|---|---|---|---|', ...rows, '<!--- gbrain:facts:end -->', ''].join('\n');
const active = ({ engine }: ManagedBrain) => engine.executeRaw<{ id: string; fact: string; row_num: number | null }>(
  'SELECT id::text AS id, fact, row_num FROM facts WHERE entity_slug=$1 AND expired_at IS NULL ORDER BY id', [NOTE]);

for (const backend of testBackends()) describe(`[${backend}]`, () => {
  const brain = (run: (b: ManagedBrain) => Promise<void>) => managedBrain(run, { databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined });

  describe('an agent sends back a page it read', () => {
    const inside = (text: string) => (content: string) => content.replace(INTRO, `${INTRO}\n\n${text}`);
    const cases: Array<[string, (content: string) => string, string]> = [
      ['with a bare code block added above the facts', inside(BLOCK), `${INTRO}\n\n${BLOCK}\n\n## Facts`],
      ['with a block of four backticks added', inside(`${T}\`\ngate open 4512\n${T}\``), `${INTRO}\n\n${T}\`\ngate open 4512\n${T}\`\n\n## Facts`],
      ['with a bare block added and text right under the quote', content => `${inside(BLOCK)(content)}\nAdded below.`, `${INTRO}\n\n${BLOCK}\n\n## Facts`],
      ['with a bare block right under the quote', content => `${content}\nRun this:\n${BLOCK}`, `<!--- gbrain:facts:end -->\n\nRun this:\n${BLOCK}`],
    ];
    for (const [name, edit, want] of cases) test(`${name}: the block and the facts are kept`, () => brain(async ({ ctx, root }) => {
      const agent = { ...ctx, remote: true } as OperationContext;
      await call(ctx, 'put_page', { slug: ALICE, content: `---\ntype: person\ntitle: Alice Example\n---\n\n${INTRO}\n` });
      for (const fact of FACTS) await call(ctx, 'remember', { fact, entity: ALICE, provenance: 'chat', visibility: 'world' });
      const page = await call(agent, 'get_page', { slug: ALICE, include_content: true });
      expect(page.quoted).toBe('transcript');
      expect(await call(agent, 'put_page', { slug: ALICE, content: edit(String(page.content)), expected_revision: page.revision })).toMatchObject({ state: 'committed' });
      expect(readFileSync(join(root, `${ALICE}.md`), 'utf8')).toContain(want);
      expect(await recalled(ctx, ALICE)).toEqual(FACTS);
    }), 120_000);
  });

  test('a facts table that a write puts inside a code block keeps its facts, and doctor asks', () => brain(async ({ ctx, engine }) => {
    await call(ctx, 'put_page', { slug: ALICE, content: `---\ntype: person\ntitle: Alice Example\n---\n\n${INTRO}\n` });
    for (const fact of FACTS) await call(ctx, 'remember', { fact, entity: ALICE, provenance: 'chat', visibility: 'world' });
    const whole = (await call(ctx, 'get_page', { slug: ALICE, include_content: true })).content as string;
    await call(ctx, 'put_page', { slug: ALICE, content: `${whole.replace('## Facts', `${T}\n\n## Facts`)}\n${T}\n`, expected_revision: await revisionOf(engine, ALICE) });
    expect(await recalled(ctx, ALICE)).toEqual(FACTS);
    expect(await engine.executeRaw(`SELECT held_reason FROM derived_generations WHERE owner_key=$1 AND state='held'`, [`page:${ALICE}`])).toEqual([{ held_reason: 'fence_absent' }]);
    await call(ctx, 'put_page', { slug: ALICE, content: whole, expected_revision: await revisionOf(engine, ALICE) });
    expect(await recalled(ctx, ALICE)).toEqual(FACTS);
    expect(await engine.executeRaw(`SELECT held_reason FROM derived_generations WHERE owner_key=$1 AND state='held'`, [`page:${ALICE}`])).toEqual([]);
  }), 120_000);

  for (const who of ['an agent', 'the owner']) test(`a code block ${who} leaves open above the facts and closes below them in a later save keeps the facts, and doctor asks`, () => brain(async ({ ctx, engine }) => {
    const writer = who === 'an agent' ? { ...ctx, remote: true } as OperationContext : ctx;
    await call(ctx, 'put_page', { slug: ALICE, content: `---\ntype: person\ntitle: Alice Example\n---\n\n${INTRO}\n` });
    for (const fact of FACTS) await call(ctx, 'remember', { fact, entity: ALICE, provenance: 'chat', visibility: 'world' });
    for (const [from, to] of [[INTRO, `${INTRO}\n\n${T}\ngate open 4512`], ['<!--- gbrain:facts:end -->', `<!--- gbrain:facts:end -->\n\nMore below.\n${T}`]] as const) {
      const page = await call(writer, 'get_page', { slug: ALICE, include_content: true });
      expect(await call(writer, 'put_page', { slug: ALICE, content: String(page.content).replace(from, to), expected_revision: page.revision })).toMatchObject({ state: 'committed' });
      expect(await recalled(ctx, ALICE)).toEqual(FACTS);
    }
    expect(await engine.executeRaw(`SELECT held_reason FROM derived_generations WHERE owner_key=$1 AND state='held'`, [`page:${ALICE}`])).toEqual([{ held_reason: 'fence_absent' }]);
  }), 120_000);

  test('on a page stored in segments, such a block keeps the facts too', () => brain(async (b) => {
    await b.engine.setConfig('pages.segmented_storage', 'true');
    const filler = Array.from({ length: 400 }, (_, i) => `Paragraph ${i}: planning notes, milestone ${i}. `.repeat(64)).join('\n\n');
    const page = `${note(row(1, MARCH))}\nThe end.\n\n${filler}\n`, size = 128 * 1024;
    const opened = page.replace('Notes about the remodel.', `Notes about the remodel.\n\n${T}\nsix sockets`);
    for (const text of [page, opened, opened.replace('The end.', `The end.\n${T}`)]) {
      const { upload_id } = await call(b.ctx, 'begin_page_upload', { slug: NOTE, total_bytes: text.length, sha256: sha(text),
        ...(text === page ? { mode: 'create' } : { mode: 'replace', expected_revision: await revisionOf(b.engine, NOTE) }) });
      for (let part = 0; part * size < text.length; part++) {
        const piece = text.slice(part * size, (part + 1) * size);
        await call(b.ctx, 'upload_page_part', { upload_id, part, text: piece, part_sha256: sha(piece) });
      }
      expect(await call(b.ctx, 'commit_page_upload', { upload_id })).toMatchObject({ state: 'committed' });
      expect(await b.engine.executeRaw('SELECT body_storage FROM pages WHERE slug=$1', [NOTE])).toEqual([{ body_storage: 'segmented' }]);
      expect((await active(b)).map(f => f.fact)).toEqual([MARCH]);
    }
  }), 120_000);

  test('an example that a lost closing line made live ends when its block is closed again', () => brain(async (b) => {
    const example = note(row(1, MARCH)).replace('## Facts', `${T}\n## Facts`), closed = `${example}${T}\n\nThe end.\n`;
    const save = async (content: string) => call(b.ctx, 'put_page', { slug: NOTE, content, ...(await b.engine.readPageSnapshot(NOTE, { sourceId: 'default' }) ? { expected_revision: await revisionOf(b.engine, NOTE) } : {}) });
    await save(closed);
    expect(await active(b)).toEqual([]);
    await save(`${example}\nThe end.\n`);
    expect((await active(b)).map(f => f.fact)).toEqual([MARCH]);
    await save(closed);
    expect(await active(b)).toEqual([]);
  }), 120_000);

  describe('a fact saved before its page existed', () => {
    const remember = async (b: ManagedBrain, params: Record<string, unknown> = {}) => String((await call(b.ctx, 'remember', { fact: MARCH, entity: NOTE, provenance: SOURCE, visibility: 'world', ...params })).id);
    const put = async (b: ManagedBrain, content: string, ctx = b.ctx) => call(ctx, 'put_page', { slug: NOTE, content, ...(await b.engine.readPageSnapshot(NOTE, { sourceId: 'default' }) ? { expected_revision: await revisionOf(b.engine, NOTE) } : {}) });

    const owner = (b: ManagedBrain, sql: string, id: string) => b.engine.transaction(tx => withCoordinatedWrite(tx, ['default'],
      () => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw(sql, [id])), TEST_WRITE_ATTRIBUTION));

    test('is the fact the page states, and a correction there leaves only the new value', () => brain(async b => {
      const id = await remember(b);
      await put(b, note(row(1, MARCH)));
      expect(await active(b)).toEqual([{ id, fact: MARCH, row_num: 1 }]);
      await put(b, note(row(1, APRIL)));
      expect(await recalled(b.ctx, NOTE)).toEqual([APRIL]);
      await runExtractFacts(b.engine, { sourceId: 'default' });
      expect(await recalled(b.ctx, NOTE)).toEqual([APRIL]);
      expect(readFileSync(join(b.root, `${NOTE}.md`), 'utf8')).not.toContain(MARCH);
    }), 120_000);

    test('stays apart from a row with another source, another visibility, or one that leaves out its end date', () => brain(async b => {
      const saved = [await remember(b), await remember(b, { fact: APRIL, visibility: 'private' }), await remember(b, { fact: 'The builder is booked.' })];
      await owner(b, "UPDATE facts SET valid_until='2030-05-01' WHERE id=$1::bigint", saved[2]!);
      await put(b, note(row(1, MARCH, { source: 'a letter' }), row(2, APRIL), row(3, 'The builder is booked.')));
      const rows = await active(b);
      expect(rows.filter(r => saved.includes(r.id)).map(r => r.row_num)).toEqual([null, null, null]);
      expect(rows).toHaveLength(6);
      expect(await b.engine.executeRaw('SELECT valid_until::date::text AS until FROM facts WHERE id=$1::bigint', [saved[2]])).toEqual([{ until: '2030-05-01' }]);
    }), 120_000);

    test('of the owner stays as it is whatever an agent writes on the page: the same row, other details, a correction', () => brain(async b => {
      const agent = { ...b.ctx, remote: true } as OperationContext;
      const claims = ['The kitchen is blue.', 'The oven is new.', 'The sink leaks.', 'The key is under the mat.', MARCH];
      const ids: string[] = [];
      for (const [i, fact] of claims.entries()) {
        ids.push(await remember(b, { fact, visibility: i === 3 ? 'private' : 'world' }));
        await owner(b, "UPDATE facts SET trust_tier='user_confirmed' WHERE id=$1::bigint", ids[i]!);
      }
      const saved = () => b.engine.executeRaw(`SELECT id::text AS id, fact, kind, context, valid_until, trust_tier, source_markdown_slug, expired_at FROM facts WHERE id=ANY($1::bigint[]) ORDER BY id`, [ids]);
      const before = await saved();
      await put(b, note(row(1, claims[0]!).replace('| fact |', '| belief |'), row(2, claims[1]!, { context: 'noted' }), row(3, claims[2]!, { until: '2020-01-01' }), row(4, claims[3]!, { visibility: 'private' }), row(5, MARCH)), agent);
      expect(await saved()).toEqual(before);
      await put(b, note(row(5, MARCH).replace('| fact |', '| belief |')), agent);
      await put(b, note(row(1, APRIL)), agent);
      expect(await saved()).toEqual(before);
    }), 120_000);

    test('stays apart from a row the page shows as ended', () => brain(async b => {
      const id = await remember(b);
      await put(b, note(row(1, `~~${MARCH}~~`)));
      expect((await active(b)).filter(r => r.id === id)).toEqual([{ id, fact: MARCH, row_num: null }]);
    }), 120_000);
  });
});
