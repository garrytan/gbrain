/**
 * #13047: a claim that holds its own `<br>`, or `~~` around all of it, was written into the page's Facts table as it
 * stands, and the table read it back with a line break, or as a struck row. The next edit of the page then saved it as a
 * second fact, and a forgotten one came back. It now reads back as written, also in a table an older gbrain wrote.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runExtractFacts } from '../../src/core/cycle/extract-facts.ts';
import { parseFactsFence, renderFactsTable } from '../../src/core/facts-fence.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { runPersistenceEffects } from '../../src/core/persistence/effects.ts';
import { localHostId } from '../../src/core/persistence/identity.ts';
import { parseTakesFence, renderTakesFence } from '../../src/core/takes-fence.ts';
import { durableGitRepo } from '../helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from '../helpers/managed-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';

const ENTITY = 'companies/acme-example';
const BREAK = 'Opening hours: Mon-Fri 9-17<br>Sat 10-14.';
const WRAPPED = '~~Closed on Mondays~~';
const CLAIMS = [BREAK, WRAPPED, '~~Old plan~~ was replaced by ~~new plan~~', 'Write &#60;br> and not <BR /> in this mail'];

describe('a table cell reads back as written', () => {
  const texts = [...CLAIMS, 'two\nlines', 'a<br\n>b', '&#126;~x~~', '&amp;#126;~x~~', '&amp;#60;br/>', '~~~~', '~~a~~ and b', '~~<br>~~', '\\<br>|', 'gbrain:facts:begin<br>'];
  for (const active of [true, false]) test(active ? 'active rows' : 'struck rows', () => {
    const facts = texts.map((claim, i) => ({ rowNum: i + 1, claim, active, kind: 'fact' as const, visibility: 'world' as const, confidence: 1, notability: 'medium' as const }));
    const read = parseFactsFence(renderFactsTable(facts));
    expect([read.warnings, read.facts.map(f => [f.claim, f.active])]).toEqual([[], texts.map(text => [text, active])]);
    const takes = parseTakesFence(renderTakesFence(texts.map((claim, i) => ({ rowNum: i + 1, claim, active, kind: 'take' as const, holder: 'world', weight: 0.5 }))));
    expect(takes.takes.map(t => [t.claim, t.active])).toEqual(texts.map(text => [text, active]));
  });
});

for (const backend of testBackends()) describe(`a claim with its own markup (${backend})`, () => {
  const inBrain = (run: (b: ReturnType<typeof tools>) => Promise<void>) => () => managedBrain(async brain => {
    const b = tools(brain);
    await b.save('---\ntitle: Acme Example\ntype: company\n---\n# Acme Example\n\nA bike shop.\n');
    await run(b);
  }, { setup: ({ root }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); }, ...(backend === 'postgres' ? { databaseUrl: process.env.DATABASE_URL } : {}) });
  function tools({ engine, ctx, root }: ManagedBrain) {
    let edits = 0;
    const call = (name: string, params: Record<string, unknown>) => operationsByName[name]!.handler(ctx, { request_id: randomUUID(), wait_ms: 30_000, ...params }) as Promise<Record<string, any>>;
    const file = () => readFileSync(join(root, `${ENTITY}.md`), 'utf8');
    const save = async (content: string) => {
      const now = await engine.readPageSnapshot(ENTITY, { sourceId: 'default' });
      await call('put_page', { slug: ENTITY, content, ...(now ? { expected_revision: now.revision } : {}) });
      await settleManagedGitEffects(engine);
    };
    return {
      engine, file, save,
      edit: () => save(file().replace(/A bike shop[^\n]*/, `A bike shop, visited ${++edits} times.`)),
      remember: async (fact: string) => (await call('remember', { fact, entity: ENTITY, visibility: 'world', provenance: 'shop sign' })).id as string,
      forget: async (id: string) => { expect(await call('forget', { id })).toMatchObject({ expired: true }); await settleManagedGitEffects(engine); },
      purge: async (id: string) => {
        const dry = await call('purge_fact', { id: Number(id), dry_run: true });
        expect(await call('purge_fact', { id: Number(id), confirm: dry.confirm_token, expected_revision: dry.expected_revision })).toMatchObject({ state: 'committed' });
        while (await runPersistenceEffects(engine, { engine: engine.kind }, { hostId: localHostId(), limit: 10 }) > 0);
        await settleManagedGitEffects(engine);
      },
      facts: () => engine.executeRaw<{ id: number; fact: string; active: boolean; row_num: number | null }>('SELECT id::int AS id, fact, expired_at IS NULL AS active, row_num::int AS row_num FROM facts ORDER BY id'),
    };
  }

  for (const claim of CLAIMS) test(`"${claim}" stays one fact when its page is edited, and stays forgotten`, inBrain(async b => {
    const id = await b.remember(claim);
    await b.remember('Repair desk opens 9am.');
    const before = b.file();
    await b.edit();
    await b.edit();
    expect((await b.facts()).map(f => [f.fact, f.active, f.row_num])).toEqual([[claim, true, 1], ['Repair desk opens 9am.', true, 2]]);
    await b.forget(id);
    await b.edit();
    expect((await b.facts()).filter(f => f.active).map(f => f.fact)).toEqual(['Repair desk opens 9am.']);
    await b.save(before);
    expect((await b.facts()).filter(f => f.active).map(f => f.fact)).toEqual(['Repair desk opens 9am.']);
    expect(parseFactsFence(b.file()).facts.map(f => [f.claim, f.active])).toEqual([[claim, false], ['Repair desk opens 9am.', true]]);
  }), 180_000);

  for (const claim of [BREAK, WRAPPED]) test(`"${claim}" is gone from its page after a purge`, inBrain(async b => {
    const id = await b.remember(claim);
    await b.remember('Repair desk opens 9am.');
    await b.purge(id);
    await b.edit();
    expect((await b.facts()).map(f => f.fact)).toEqual(['Repair desk opens 9am.']);
    expect(parseFactsFence(b.file()).facts.map(f => f.claim)).toEqual(['Repair desk opens 9am.']);
    expect(b.file()).not.toMatch(/Sat 10-14|Closed on Mondays/);
  }), 180_000);

  /** The page and the fact as a gbrain from before this change left them: the claim stands in its row as it is. */
  const older = async (b: ReturnType<typeof tools>, claim: string) => {
    const id = await b.remember('Placeholder for the claim');
    await b.remember('Repair desk opens 9am.');
    await b.engine.transaction(async tx => {
      await tx.executeRaw("SELECT set_config('session_replication_role', 'replica', true)");
      await tx.executeRaw('UPDATE facts SET fact = $1 WHERE id = $2::bigint', [claim, id]);
    });
    return { id, text: b.file().replace('| Placeholder for the claim |', `| ${claim} |`) };
  };
  for (const claim of [BREAK, WRAPPED]) test(`an older table with "${claim}" gives no second fact, and a forget holds`, inBrain(async b => {
    const { id, text } = await older(b, claim);
    await b.save(text);
    await b.edit();
    expect((await b.facts()).map(f => [f.fact, f.active, f.row_num])).toEqual([[claim, true, 1], ['Repair desk opens 9am.', true, 2]]);
    await b.forget(id);
    await b.edit();
    expect((await b.facts()).filter(f => f.active).map(f => f.fact)).toEqual(['Repair desk opens 9am.']);
    expect(parseFactsFence(b.file()).facts.map(f => f.active)).toEqual([false, true]);
  }), 180_000);

  test('a second fact that an older gbrain saved for a line break ends when the page is read again', inBrain(async b => {
    const { id, text } = await older(b, BREAK);
    await b.engine.transaction(async tx => {
      await tx.executeRaw("SELECT set_config('session_replication_role', 'replica', true)");
      await tx.executeRaw('UPDATE facts SET row_num = 9 WHERE id = $1::bigint', [id]);
    });
    await b.save(text);
    await runExtractFacts(b.engine, { slugs: [ENTITY] });
    expect((await b.facts()).filter(f => f.active).map(f => f.fact)).toEqual(['Repair desk opens 9am.', BREAK.replace('<br>', '\n')]);
  }), 180_000);
});
