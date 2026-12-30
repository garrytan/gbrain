/**
 * get_page over many pages: a list of slugs, or a common beginning ending in `*`.
 *
 * 1. What it protects: one call reads the same extract of every page the caller may read, says which pages it covers,
 *    which had no match and how to get the rest, and drops nothing in silence; a page the caller may not read is the same
 *    as one that does not exist, in the text and in the counts; one page reads as before.
 * 2. Fails when: a page or a match is lost between two parts, an answer outgrows its size, a hidden page changes a byte.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations, OperationError, type OperationContext } from '../src/core/operations.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { asOwner } from './helpers/owner-tier.ts';

const get_page = operations.find(o => o.name === 'get_page')!;
type Answer = Record<string, any>;

async function put(engine: BrainEngine, slug: string, body: string, o: { sourceId?: string; frontmatter?: Record<string, unknown>; title?: string } = {}) {
  await asOwner(engine, tx => importFromContent(tx, slug, serializeMarkdown(o.frontmatter ?? {}, body, '', { type: 'note', title: o.title ?? `About ${slug}`, tags: [] }),
    { sourceId: o.sourceId ?? 'default', noEmbed: true, forceRechunk: true }));
}

const chat = (n: number, turns = 3) => Array.from({ length: turns }, (_, i) => `**User:** question ${n}-${i} about widget-co\n\n**Assistant:** answer ${n}-${i}`).join('\n\n');
const day = (n: number) => `chats/2026-01-${String(n).padStart(2, '0')}`;

function suite(name: string, open: () => Promise<BrainEngine>) {
  describe(name, () => {
    let engine: BrainEngine;
    const ctx = (o: Partial<OperationContext> = {}): OperationContext => ({ engine, config: {} as any, logger: { info() {}, warn() {}, error() {} }, dryRun: false,
      remote: true, transport: 'stdio', sourceId: 'default', ...o }) as OperationContext;
    const get = async (p: Record<string, unknown>, c = ctx()) => await get_page.handler(c, p) as Answer;
    const refusal = async (p: Promise<unknown>): Promise<OperationError> => {
      try { await p; } catch (e) { if (e instanceof OperationError) return e; throw e; }
      throw new Error('expected a refusal');
    };
    /** Follows `next` to the end; every part must stay inside `size`. */
    const all = async (p: Record<string, unknown>, size: number) => {
      const parts: Answer[] = [];
      for (let next: Record<string, unknown> | undefined = p; next;) {
        const r = await get(next);
        expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThanOrEqual(size);
        parts.push(r);
        next = r.next?.arguments ?? (r.next ? { ...p, ...r.next.same_call_with } : undefined);
        expect(parts.length).toBeLessThan(200);
      }
      return parts;
    };

    beforeAll(async () => {
      engine = await open();
      for (let n = 1; n <= 20; n++) await put(engine, day(n), chat(n));
      await put(engine, 'chats/2026-01-21', 'Nothing of the kind.');
      await put(engine, 'chats/2026-01-22', chat(22), { frontmatter: { visibility: 'private' } });
      await put(engine, 'long/one', chat(1, 900));
      await put(engine, 'long/wall', `needle ${'x'.repeat(90_000)}\n\nneedle after the wall`);
      await put(engine, 'star/really*', 'The page whose name ends in a star.');
      await put(engine, 'star/really-not', 'Another page.');
      await put(engine, 'plans/a', '# A\n\n## Goals\n\nShip the widget.\n\n## Risks\n\nNone.');
      await put(engine, 'plans/b', '# B\n\n## Risks\n\nSome.');
    }, 120_000);
    afterAll(async () => { await engine.disconnect(); });

    test('a common beginning reads the matching lines of every page in one call, in order of name', async () => {
      const r = await get({ slug: 'chats/2026-*', grep: '**User:**', context: 0 });
      expect(r.pages.map((p: Answer) => p.slug)).toEqual(Array.from({ length: 20 }, (_, i) => day(i + 1)));
      expect(r.pages[4].text).toBe('[1] **User:** question 5-0 about widget-co\n\n[5] **User:** question 5-1 about widget-co\n\n[9] **User:** question 5-2 about widget-co');
      expect(r.covered).toBe('Pages 1-21 of 21, a common beginning in order of name.');
      expect(r.no_match).toBe('chats/2026-01-21');
      expect(r.source_id).toBe('default');
      expect(r.next).toBeUndefined();
      expect(r.pages[0].revision).toBeUndefined();
    });

    test('names come back as asked; a missing one is named and the rest are read', async () => {
      const r = await get({ slug: [day(3), 'chats/none', day(1)], grep: 'question' });
      expect(r.pages.map((p: Answer) => p.slug)).toEqual([day(3), day(1)]);
      expect(r.not_found).toBe('chats/none');
      expect(r.covered).toBe('Pages 1-3 of 3, in the order asked.');
    });

    test('names, beginnings and other spellings mix, and a page is read once', async () => {
      const r = await get({ slug: [day(2), 'Chats/2026-01-0*', 'chats/2026-01-02*'], grep: '-0 about' });
      expect(r.pages.map((p: Answer) => p.slug)).toEqual([day(2), day(1), ...[3, 4, 5, 6, 7, 8, 9].map(day)]);
      expect((await get({ slug: 'CHATS/2026-01-0*', grep: '-0 about' })).pages.length).toBe(9);
    });

    test('a page the caller may not read counts as one that does not exist', async () => {
      expect((await get({ slug: 'chats/2026-*', grep: 'question' })).covered).toBe('Pages 1-21 of 21, a common beginning in order of name.');
      expect((await get({ slug: 'chats/2026-*', grep: 'question' }, ctx({ remote: false, transport: undefined }))).covered).toBe('Pages 1-22 of 22, a common beginning in order of name.');
      const hidden = await get({ slug: [day(1), 'chats/2026-01-22'], grep: 'question' });
      const none = await get({ slug: [day(1), 'chats/2026-01-99'], grep: 'question' });
      expect(JSON.stringify(hidden).replaceAll('2026-01-22', '2026-01-99')).toBe(JSON.stringify(none));
      const a = await refusal(get({ slug: 'chats/2026-01-22*' }));
      const b = await refusal(get({ slug: 'chats/2026-01-99*' }));
      expect(a.code).toBe('page_not_found');
      expect(JSON.stringify(a.toJSON()).replaceAll('2026-01-22', '2026-01-99')).toBe(JSON.stringify(b.toJSON()));
    });

    test('what does not fit comes with next, and no page or match is lost', async () => {
      const parts = await all({ slug: 'chats/2026-*', grep: 'question', max_bytes: 6_000 }, 6_000);
      expect(parts.length).toBeGreaterThan(1);
      expect(parts.flatMap(r => r.pages.map((p: Answer) => p.slug))).toEqual(Array.from({ length: 20 }, (_, i) => day(i + 1)));
      expect(parts.at(-1)!.covered).toEndWith('-21 of 21, a common beginning in order of name.');
      expect(parts.map(r => r.no_match).filter(Boolean)).toEqual(['chats/2026-01-21']);
      const named = await all({ slug: Array.from({ length: 20 }, (_, i) => day(i + 1)), max_bytes: 6_000 }, 6_000);
      expect(named.flatMap(r => r.pages).length).toBe(20);
    });

    test('a page longer than an answer goes on in next: every match, and the whole text', async () => {
      const parts = await all({ slug: ['long/*'], grep: '**User:**', context: 0 }, 45_000);
      const lines = parts.flatMap(r => r.pages).filter((p: Answer) => p.slug === 'long/one').map((p: Answer) => p.text).join('\n\n').split('\n\n');
      expect(lines.length).toBe(900);
      expect(new Set(lines).size).toBe(900);
      const whole = await all({ slug: ['long/one', day(1)] }, 45_000);
      expect(whole.flatMap(r => r.pages).filter((p: Answer) => p.slug === 'long/one').map((p: Answer) => p.text).join('')).toBe(chat(1, 900));
      expect(whole.at(-1)!.pages.at(-1).slug).toBe(day(1));
    });

    test('one paragraph longer than an answer is cut, says so, and the read goes on after it', async () => {
      const parts = await all({ slug: ['long/wall'], grep: 'needle' }, 45_000);
      expect(parts[0]!.pages[0].cut).toContain('longer than an answer');
      expect(parts.at(-1)!.pages[0].text).toContain('needle after the wall');
    });

    test('a section of many pages', async () => {
      const r = await get({ slug: 'plans/*', section: 'Goals' });
      expect(r.pages.map((p: Answer) => [p.slug, p.text])).toEqual([['plans/a', '## Goals\n\nShip the widget.']]);
      expect(r.no_match).toBe('plans/b');
    });

    test('a page whose own name ends in a star is still that page, and one page reads as before', async () => {
      expect((await get({ slug: 'star/really*' })).compiled_truth).toBe('The page whose name ends in a star.');
      expect((await get({ slug: ['star/really*'] })).pages.length).toBe(2);
      expect(Object.keys(await get({ slug: day(1), grep: 'question' }))).toContain('revision');
      expect((await refusal(get({ slug: 'nobody/here*' }))).code).toBe('page_not_found');
    });

    test('options of one page are refused by name, and include_content is set aside', async () => {
      for (const extra of [{ as_of: '2026-01-01' }, { body: 'outline' }, { view: 'markdown' }, { fuzzy: true }, { cursor: 'gpw1.x' }]) {
        const e = await refusal(get({ slug: ['plans/*'], ...extra }));
        expect(e.code).toBe('invalid_params');
        expect(e.message).toContain(Object.keys(extra)[0]!);
      }
      expect((await refusal(get({ slug: [] }))).code).toBe('invalid_params');
      expect((await get({ slug: ['plans/*'], include_content: true })).note).toContain('read it alone');
    });

    test('several sources: each page keeps its source, and a grant reads only its own', async () => {
      for (const id of ['team-a', 'team-b']) {
        await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated":true}'::jsonb) ON CONFLICT DO NOTHING`, [id]);
        for (const slug of ['shared/one', 'shared/two']) await put(engine, slug, `needle of ${id}`, { sourceId: id });
      }
      const grant = (allowedSources: string[]) => ctx({ sourceId: allowedSources[0], auth: { token: 't', clientId: 'c', scopes: ['read'], sourceId: allowedSources[0], allowedSources } as any });
      const both = await get({ slug: 'shared/*', grep: 'needle' }, grant(['team-a', 'team-b']));
      expect(both.pages.map((p: Answer) => [p.slug, p.source_id])).toEqual([['shared/one', 'team-a'], ['shared/one', 'team-b'], ['shared/two', 'team-a'], ['shared/two', 'team-b']]);
      const one = await get({ slug: 'shared/*', grep: 'needle' }, grant(['team-b']));
      expect(one.covered).toBe('Pages 1-2 of 2, a common beginning in order of name.');
      expect(JSON.stringify(one)).not.toContain('team-a');
    });

    test('a trust floor leaves out what a single read leaves out', async () => {
      await engine.executeRaw(`UPDATE pages SET trust_tier = 'agent_written' WHERE slug = $1`, [day(7)]);
      const r = await get({ slug: 'chats/2026-*', grep: 'question', min_trust: 'operator_curated' });
      const single = await get({ slug: day(7), min_trust: 'operator_curated' }).then(() => true, () => false);
      expect(r.pages.some((p: Answer) => p.slug === day(7))).toBe(single);
      expect(r.covered).toBe(`Pages 1-${single ? 21 : 20} of ${single ? 21 : 20}, a common beginning in order of name.`);
    });
  });
}

suite('PGLite', async () => {
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  return engine;
});

const url = process.env.DATABASE_URL;
if (url) suite('Postgres', async () => {
  const engine = new PostgresEngine();
  await engine.connect({ database_url: url });
  await engine.initSchema();
  await engine.executeRaw('DELETE FROM pages');
  return engine;
});
