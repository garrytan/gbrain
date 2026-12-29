/**
 * A page is cut into pieces for search, and a piece can be older than the moment one of its facts was taken back. No
 * answer gives such a fact as one that still holds (eligibility/stamp.ts `heldFenceLines`), whatever left the piece behind.
 *
 * 1. Protects: a fact forgotten in the source a page is moved to, or by a withdrawal read from Git, is gone or struck out
 *    in every read that shows a page's pieces: on a short page, a long one, one kept in segments, and where a piece
 *    begins or ends inside the fact's row. Other facts, struck rows and a person's own table stay.
 * 2. Fails when: a read shows a forgotten claim, or part of one, as current, or loses what nobody forgot.
 * 3. Real seams: `gbrain pages move` and `loadWithdrawalFiles` on managed Git sources, then the operations as the owner
 *    and as a remote caller, on PGLite and, with DATABASE_URL, on Postgres.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atOneMoment, nothingSent, readBrain, survey } from '../src/core/brain-copy/read-postgres.ts';
import { defaultEvidenceRetriever } from '../src/core/cycle/grade-takes.ts';
import type { JudgeOutput } from '../src/core/eval-contradictions/judge.ts';
import { runContradictionProbe } from '../src/core/eval-contradictions/runner.ts';
import type { BrainEngine, Take } from '../src/core/engine.ts';
import { withEngineScope } from '../src/core/engine-scope.ts';
import { stampPageTrust } from '../src/core/eligibility/stamp.ts';
import { loadWithdrawalFiles, serializeWithdrawal, withdrawalPath, type FiledWithdrawal } from '../src/core/facts/withdrawal-files.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { runThink, type ThinkLLMClient } from '../src/core/think/index.ts';
import { git } from './helpers/git-publication.ts';
import { settleManagedGitEffects } from './helpers/managed-brain.ts';
import { move, op, SOURCES, twoSources, type Two } from './helpers/pages-move.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const HEAD = ['<!--- gbrain:facts:begin -->', '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |', '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|'];
const table = (claims: string[]) => [...HEAD, ...claims.map((claim, i) => `| ${i + 1} | ${claim} | fact | 1.0 | world | medium |  |  | test |  |`), '<!--- gbrain:facts:end -->'].join('\n');
const days = (from: number, count: number) => Array.from({ length: count }, (_, i) => `${i % 8 ? '' : '\n\n## Week\n\n'}On day ${from + i} supplier ${from + i} sent a pallet, and we counted the crates, the seals and the invoice before we stored it.`).join(' ');
const body = (title: string, text: string, claims: string[]) => `---\ntype: company\ntitle: ${title}\n---\n# ${title}\n${text}\n\n## Facts\n\n${table(claims)}\n`;
/** A claim whose words are its own from the first to the last, so that any part of it can be told from another's. */
const long = (n: number) => `Widget-co rebate ${Array.from({ length: 340 }, (_, i) => `term${n}x${i}`).join(' ')}`;
/** What an answer gives as current: a struck row is no longer a fact. */
const current = (answer: unknown) => JSON.stringify(answer).replaceAll(/~~[^~]*~~/g, '');

const READS: Array<[string, Record<string, unknown>]> = [['search', {}], ['recall', {}], ...['auto', 'chunk', 'window', 'section', 'page'].map((return_unit): [string, Record<string, unknown>] => ['query', { expand: false, return_unit }])];

/** Every read that shows a page's pieces, as `reader`, in one text. */
async function answers({ ctx, engine }: Two, sourceId: string, slug: string, query: string, exact: string, remote: boolean): Promise<Record<string, string>> {
  const reader: OperationContext = { ...ctx, remote, sourceId };
  const out: Record<string, string> = {};
  for (const [name, args] of READS) out[args.return_unit ? `${name} ${args.return_unit}` : name] = current(await op(name).handler(reader, { query, limit: 30, ...args }));
  out.get_chunks = current(await op('get_chunks').handler(reader, { slug, limit: 50 }));
  out.search_exact = current((await op('search_exact').handler(reader, { phrase: exact }) as { matches: unknown }).matches);
  const pieces = await engine.executeRaw<{ id: number }>("SELECT c.id FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.source_id = $1 AND p.slug = $2 AND c.chunk_text LIKE '%| world |%' ORDER BY c.id", [sourceId, slug]);
  for (const { id } of pieces) out[`get_page around ${id}`] = current(await op('get_page').handler(reader, { slug, body: 'window', around_chunk_id: Number(id) }));
  return out;
}

/** What is made from a page's pieces outside a read: the question `think` sends, the evidence a take is graded by, the pairs judged for contradictions, and the copy of a brain. */
async function material({ engine }: Two, sourceId: string, query: string, remote: boolean): Promise<Record<string, string>> {
  const sent: string[] = [];
  const client: ThinkLLMClient = { create: async params => { sent.push(JSON.stringify(params)); return { id: 'm', type: 'message', role: 'assistant', model: 'stub', stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: '{"answer":"none","citations":[],"gaps":[]}' }] } as never; } };
  await runThink(engine, { question: query, sourceId, remote, client });
  const copy = await engine.transaction(tx => withEngineScope(tx, async () => {
    await atOneMoment(tx);
    const texts: unknown[] = [];
    for await (const line of readBrain(tx, await survey(tx, (model, dims) => `${model}_${dims}`, []), 0, nothingSent())) texts.push(...((JSON.parse(line) as { page?: { chunks: Array<{ text?: string }> } }).page?.chunks ?? []).map(c => c.text));
    return texts;
  }), { readOnly: true });
  const judged: string[] = [];
  await runContradictionProbe({ engine, queries: [query], noCache: true, yesOverride: true, judgeFn: async input => {
    judged.push(JSON.stringify([input.a, input.b]));
    return { verdict: { contradicts: false, verdict: 'no_contradiction', severity: 'low', axis: '', confidence: 0.9, resolution_kind: null }, usage: { inputTokens: 1, outputTokens: 1 } } as unknown as JudgeOutput;
  } });
  return { think: current(sent), copy: current(copy), judged: current(judged),
    evidence: current(await defaultEvidenceRetriever(engine, { page_slug: 'notes/other', claim: query, holder: 'alice-example', kind: 'bet', since_date: '2026-01-01' } as unknown as Take, { sourceId })) };
}

const having = (read: Record<string, string>, words: string[]) => Object.entries(read).flatMap(([name, text]) => words.filter(word => text.includes(word)).slice(0, 3).map(word => `${name}: ${word}`));
const pieceTexts = async (engine: BrainEngine, slug: string) => (await engine.executeRaw<{ chunk_text: string }>('SELECT c.chunk_text FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.slug = $1 ORDER BY c.chunk_index', [slug])).map(c => c.chunk_text);
const forgetIn = (engine: BrainEngine, sourceId: string, subject: string, claims: string[]) => engine.executeRaw(
  "INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) SELECT $1, 'world', $2, gbrain_fact_fingerprint(c) FROM unnest($3::text[]) AS c", [sourceId, subject, claims]);

for (const kind of testBackends()) {
  const brain = (run: (two: Two) => Promise<void>) => twoSources(kind === 'postgres' ? requirePostgresTestDatabase() : undefined, run);

  describe(`forgotten facts in older pieces (${kind})`, () => {
    test('a page moved to a source where its fact was forgotten', () => brain(async two => {
      const { engine, ctx, put } = two;
      const owner = (name: string, sourceId: string, params: Record<string, unknown>) => op(name).handler({ ...ctx, sourceId }, { request_id: randomUUID(), wait_ms: 30_000, ...params }) as Promise<Record<string, any>>;
      const sizes = { short: 2, long: 48 };
      for (const [size, count] of Object.entries(sizes)) {
        await put('default', `companies/${size}-example`, body(`Widget-co ${size}`, days(1, count), [`Widget-co ${size} gives a rebate of 24 percent`, `Widget-co ${size} gives a discount of 9 percent`]));
        const saved = await owner('remember', 'private', { fact: `Widget-co ${size} gives a rebate of 24 percent`, provenance: 'test', visibility: 'world' });
        await owner('forget', 'private', { id: String(saved.id), reason: 'wrong' });
      }
      for (const source of SOURCES) await settleManagedGitEffects(engine, source);
      const slugs = Object.keys(sizes).map(size => `companies/${size}-example`);
      await move(engine, slugs, 'default', 'private', '--open');
      for (const size of Object.keys(sizes)) {
        const slug = `companies/${size}-example`;
        expect((await pieceTexts(engine, slug)).join('\n')).toContain(`| Widget-co ${size} gives a rebate of 24 percent |`);
        for (const remote of [false, true]) {
          const read = await answers(two, 'private', slug, `What rebate and what discount does Widget-co ${size} give?`, 'gives a rebate of 24 percent', remote);
          expect({ size, remote, shown: having(read, ['rebate of 24 percent']) }).toEqual({ size, remote, shown: [] });
          for (const name of ['search', 'recall', 'query chunk', 'get_chunks']) expect({ name, kept: read[name]!.includes(`${size} gives a discount of 9 percent`) }).toEqual({ name, kept: true });
          expect(read.search_exact).toBe('[]');
          const made = await material(two, 'private', `What rebate and what discount does Widget-co ${size} give?`, remote);
          expect({ size, remote, shown: having(made, ['rebate of 24 percent']) }).toEqual({ size, remote, shown: [] });
          for (const name of ['think', 'copy', 'judged']) expect({ name, kept: made[name]!.includes(`${size} gives a discount of 9 percent`) }).toEqual({ name, kept: true });
          expect(made.evidence).toContain(slug);
        }
      }
    }), 240_000);

    test('pieces that begin or end inside the row', () => brain(async two => {
      const { engine, put } = two;
      const claims = Array.from({ length: 6 }, (_, n) => long(n));
      const gone = claims.filter((_, n) => n % 2 === 0), kept = claims.filter((_, n) => n % 2 === 1);
      await put('default', 'companies/table-example', body('Widget-co table', days(1, 4), claims));
      await settleManagedGitEffects(engine);
      await forgetIn(engine, 'private', '*', gone);
      await move(engine, ['companies/table-example'], 'default', 'private', '--open');
      const pieces = await pieceTexts(engine, 'companies/table-example');
      const cut = (claim: string) => pieces.some(text => !text.includes(claim) && claim.split(' ').slice(2).some(word => text.includes(`${word} `)));
      expect(gone.some(cut)).toBe(true);
      const words = (list: string[]) => list.flatMap(claim => claim.split(' ').slice(2).map(word => `${word} `));
      for (const remote of [false, true]) {
        const read = await answers(two, 'private', 'companies/table-example', 'Widget-co rebate', 'Widget-co rebate', remote);
        expect({ remote, shown: having(read, words(gone)) }).toEqual({ remote, shown: [] });
        expect(kept.filter(claim => !read.get_chunks!.includes(claim))).toEqual([]);
      }
    }), 240_000);

    test('a withdrawal read from Git, on a page whose facts are not read yet', () => brain(async two => {
      const { engine, put, root } = two;
      const claims = ['Widget-co gives a rebate of 24 percent', 'Widget-co gives a discount of 9 percent'];
      await put('default', 'companies/cloned-example', body('Widget-co', days(1, 48), claims));
      await settleManagedGitEffects(engine);
      await engine.transaction(async tx => {
        await tx.executeRaw('SET LOCAL session_replication_role = replica');
        await tx.executeRaw('DELETE FROM facts WHERE fact = $1', [claims[0]]);
      });
      const [hash] = await engine.executeRaw<{ hash: string }>('SELECT gbrain_fact_fingerprint($1) AS hash', [claims[0]]);
      const file: FiledWithdrawal = { visibility: 'world', subject: 'companies/cloned-example', fact_hash: hash!.hash, withdrawn_on: '2026-12-01' };
      const path = withdrawalPath(file);
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), serializeWithdrawal(file));
      git(root, 'add', '--', path);
      git(root, 'commit', '-qm', 'a fact forgotten on another computer', '--', path);
      expect(await loadWithdrawalFiles(engine, 'default', root)).toEqual({ loaded: 1, invalid: [], pagesLeft: 0 });
      expect((await pieceTexts(engine, 'companies/cloned-example')).join('\n')).toContain(`| ${claims[0]} |`);
      for (const remote of [false, true]) {
        const read = await answers(two, 'default', 'companies/cloned-example', 'What rebate and what discount does Widget-co give?', 'rebate of 24 percent', remote);
        expect({ remote, shown: having(read, ['rebate of 24 percent']) }).toEqual({ remote, shown: [] });
        expect(read.recall!).toContain('discount of 9 percent');
      }
      await engine.transaction(async tx => {
        await tx.executeRaw('SET LOCAL session_replication_role = replica');
        await tx.executeRaw("UPDATE pages SET chunker_version = 3 WHERE slug = 'companies/cloned-example'");
      });
      const found = current(await op('search_exact').handler({ ...two.ctx, remote: false, sourceId: 'default' }, { phrase: 'Widget-co' }));
      expect(found).toContain('discount of 9 percent');
      expect(found).not.toContain('rebate of 24 percent');
    }), 240_000);

    test('a page kept in segments', () => brain(async two => {
      const { engine, put } = two;
      const claims = ['Widget-co gives a rebate of 24 percent', 'Widget-co gives a discount of 9 percent'];
      await put('default', 'companies/large-example', body('Widget-co', days(1, 10_000), claims));
      expect(await engine.executeRaw<{ body_storage: string }>("SELECT body_storage FROM pages WHERE slug = 'companies/large-example'")).toMatchObject([{ body_storage: 'segmented' }]);
      await forgetIn(engine, 'default', 'companies/large-example', [claims[0]!]);
      for (const remote of [false, true]) {
        const read = await answers(two, 'default', 'companies/large-example', 'What rebate and what discount does Widget-co give?', 'rebate of 24 percent', remote);
        expect({ remote, shown: having(read, ['rebate of 24 percent']) }).toEqual({ remote, shown: [] });
        expect(read['query chunk']!).toContain('discount of 9 percent');
      }
    }), 240_000);

    test('what is not a forgotten fact stays', () => brain(async ({ engine }) => {
      const claim = 'Widget-co gives a rebate of 24 percent';
      await forgetIn(engine, 'default', 'companies/one-example', [claim]);
      const text = async (slug: string, source_id: string, chunk_text: string) => (await stampPageTrust(engine, [{ slug, source_id, chunk_text }]))[0]?.chunk_text;
      const row = `| 1 | ${claim} | fact | 1.0 | world | medium |  |  | test |  |`;
      const own = `Offers we compared\n| 1 | ${claim} | yes |\n| 2 | A pallet each spring | no |`;
      const struck = `Facts\n| 1 | ~~${claim}~~ | fact | 1.0 | world | medium |  | 2026-12-01 | test | forgotten: wrong |\nEnd`;
      expect(await text('companies/one-example', 'default', `Facts\n${row}\nEnd`)).toBe('Facts\nEnd');
      expect(await text('companies/one-example', 'default', [...HEAD, row].join('\n'))).toBeUndefined();
      for (const cells of ['', ' fa', ' fact |', ' fact | 1.0 |']) expect(await text('companies/one-example', 'default', `Facts\n| 1 | ${claim} |${cells}`)).toBe('Facts');
      for (const [slug, source, kept] of [['companies/two-example', 'default', `Facts\n${row}\nEnd`], ['companies/one-example', 'private', `Facts\n${row}\nEnd`],
        ['companies/one-example', 'default', own], ['companies/one-example', 'default', `Offers we compared\n| 1 | ${claim} | yes`], ['companies/one-example', 'default', 'Offers we compared\n| 1 | Widget-co | a pallet'],
        ...[`| 1 | ${claim} | fact | 1.0 | private | medium |  |  | test |  |`, `| 1 | ${claim} | fact | 1.0 | priv`, `| 1 | ${claim} |  | yes |`, `| 1 | ${claim} | event | 2026 | no |`, 'gives a rebate | or a discount'].map(line => ['companies/one-example', 'default', `Notes\n${line}`] as const),
        ['companies/one-example', 'default', 'gives a rebate | or a discount'], ['companies/one-example', 'default', struck]] as const) expect(await text(slug, source, kept)).toBe(kept);
    }), 120_000);
  });
}
