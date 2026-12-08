/**
 * #6262 (P2.17): on a managed brain extract_entities wrote stubs, timeline rows and backlinks directly. The writer
 * guard refused the stub with a raw P0001, the fail-open fallback was refused too, and an existing entity's timeline
 * refusal was swallowed (`status: ok, timelineAdded: false`). Every write now goes through the coordinator at the
 * source page's derived tier; a refusal reaches the caller as its envelope. G5 lane B: the timeline row is an
 * `add_timeline_entry` page mutation, so the existing entity page is seeded through the page door (a managed page has
 * its canonical file) and the stub's journal holds both requests; the backlink is the edge the bullet's markdown link
 * derives at publication, not a direct database row. G6: a new entity's stub carries its timeline bullet in its own
 * put_page (one request, one commit), and one call's entity writes are submitted as one batch, which Postgres publishes
 * as one group. Until a managed entity publishes as one write (the lane owner's ruling, part b), a name that needs a new
 * stub is refused with managed_extract_stub_unavailable before anything is written for it; the stub tests below assert
 * that refusal, and part b restores the stub halves. Synthetic content only.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate) for the F4 and F5 tests:
 *  - Contract (F4): the reply's backlinkCreated counts only the entity page's own edge, so a no-origin edge counts only
 *    when it is a markdown or wikilink-resolved edge; a purged private page's frontmatter edge (its origin_page_id SET
 *    NULL by the purge) and a frontmatter edge another live page made never answer it, while the entity page's own
 *    frontmatter edge (origin = its own row) still does.
 *  - Regression (F4): the no-origin arm matched any edge at all, so a purged private page's frontmatter edge leaked that
 *    the private page existed.
 *  - Contract (F5): a member's timeline bullet for a source page the caller cannot read names it in plain text, never
 *    as `[source](source)` markup, so the stored bullet carries no link markup naming a page the caller cannot read.
 *  - Regression (F5): the managed path's sourceLinked ignored sourceHidden, so the member's stored bullet carried the
 *    hidden page's `[slug](slug)` link markup.
 *  - Why existing coverage misses it: the hidden-source tests assert only backlinkCreated, which the reply's readable
 *    check already answers false, never the stored markup or the derived edge.
 *  - Seam: the SQL arms only — these tests run the statements, never the Rust addon. Known limit, disclosed: the
 *    plain-text source name still auto-links on the owner's own maintenance run (bare-slug prose references are an
 *    established body behavior), so this fix removes the member-visible markup, not the owner-run edge.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operations } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { extractManagedStaleLinks } from '../src/core/persistence/links-maintenance.ts';
import { testWaitMs } from './helpers/wait-for.ts';
import { startServeHttp } from './helpers/live-mcp-servers.ts';
import { memberKey, normalized, rawCall } from './engine-parity/member-hidden-fixture.ts';
import * as taint from '../src/core/trust/taint.ts';
import * as derivedGate from '../src/core/trust/derived-gate.ts';

const op = operations.find(o => o.name === 'extract_entities')!;
const run = (ctx: OperationContext, text: string) => op.handler(ctx, { text, source_slug: 'meetings/notes' }) as Promise<{
  status: string; quarantined: number; entities: Array<{ slug: string; action: string; timelineAdded: boolean; backlinkCreated: boolean; quarantined?: boolean }> }>;

const ALICE = '---\ntype: person\ntitle: Alice Example\n---\n\nA person.\n';
async function seed(engine: BrainEngine) {
  await engine.putPage('meetings/notes', { type: 'meeting', title: 'Notes', compiled_truth: 'Met people.', timeline: '', frontmatter: {} });
}
/** The existing entity page, written through put_page: the page door on a managed brain, so it has its canonical file. */
const seedEntity = (ctx: OperationContext) => operations.find(o => o.name === 'put_page')!.handler(ctx, { slug: 'people/alice-example', content: ALICE });
const seedCedar = (ctx: OperationContext) => operations.find(o => o.name === 'put_page')!.handler(ctx,
  { slug: 'people/cedar-example', content: '---\ntype: person\ntitle: Cedar Example\n---\n\nA person.\n' });
type Refusal = { code?: string; message?: string; why?: string };
const refusal = (p: Promise<unknown>) => p.then(() => null, e => e as Refusal);
const page = async (engine: BrainEngine, slug: string) => (await engine.executeRaw<{ trust_tier: string; frontmatter: Record<string, unknown> }>(
  "SELECT trust_tier, frontmatter FROM pages WHERE slug=$1 AND deleted_at IS NULL", [slug]))[0];
const timeline = async (engine: BrainEngine, slug: string) => engine.executeRaw<{ trust_tier: string }>(
  'SELECT t.trust_tier FROM timeline_entries t JOIN pages p ON p.id=t.page_id WHERE p.slug=$1', [slug]);
/** Every entity -> source edge, by type and producer. */
const backlinks = async (engine: BrainEngine, slug: string) => engine.executeRaw<{ link_type: string; link_source: string | null }>(
  `SELECT l.link_type, l.link_source FROM links l JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id
    WHERE f.slug=$1 AND t.slug='meetings/notes' ORDER BY l.link_type, l.link_source`, [slug]);
/** The unmanaged brain's direct backlink. */
const DIRECT_EDGE = [{ link_type: '', link_source: 'markdown' }];
/** G5: a managed brain writes no direct backlink; the edge is the one the timeline bullet's `[source](source)` link derives. */
const BULLET_EDGE = { link_type: 'mentions', link_source: 'markdown' };

const snapshot = async (engine: BrainEngine) => Object.fromEntries(await Promise.all(['people/cedar-example', 'people/alice-example'].map(async slug => {
  const row = await page(engine, slug);
  return [slug, { tier: row?.trust_tier, provenance: row?.frontmatter.provenance, status: row?.frontmatter.status,
    timeline: (await timeline(engine, slug)).map(t => t.trust_tier), backlinks: await backlinks(engine, slug) }];
})));
const TEXT = 'Lunch with Cedar Example and Alice Example today.';
const ALICE_TEXT = 'Lunch with Alice Example today.';
const UNTRUSTED_TEXT = 'Lunch with Cedar Example and Alice Example today.';
type Baseline = { result: Awaited<ReturnType<typeof run>>; rows: Awaited<ReturnType<typeof snapshot>> };
const plainEngines: PGLiteEngine[] = [];
let baseline: Baseline;
let untrustedBaseline: Baseline;
beforeAll(async () => {
  baseline = await unmanaged(TEXT, false);
  untrustedBaseline = await unmanaged(UNTRUSTED_TEXT, true);
}, 120_000);
afterAll(async () => { for (const engine of plainEngines) await engine.disconnect(); });
afterEach(() => { installFaultHook(undefined); });
/** The same call on an unmanaged brain: the managed result must match it row for row. */
async function unmanaged(text: string, untrusted: boolean): Promise<Baseline> {
  const plain = new PGLiteEngine();
  plainEngines.push(plain);
  await plain.connect({}); await plain.initSchema();
  await seed(plain);
  if (untrusted) await plain.executeRaw("UPDATE pages SET trust_tier='external_untrusted' WHERE slug='meetings/notes'");
  const ctx = { engine: plain, config: { engine: 'pglite', embedding_disabled: true }, sourceId: 'default', remote: false, dryRun: false,
    logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
  await seedEntity(ctx);
  const result = await run(ctx, text);
  return { result, rows: await snapshot(plain) };
}

for (const databaseUrl of [undefined, ...(process.env.DATABASE_URL ? [process.env.DATABASE_URL] : [])])
describe(`extract_entities on a managed brain (#6262, ${databaseUrl ? 'postgres' : 'pglite'})`, () => {
  test('a new entity is refused with managed_extract_stub_unavailable and nothing is written for it; an existing entity gets its timeline row', async () => {
    const plain = baseline;
    expect(plain.rows['people/cedar-example']).toMatchObject({ provenance: 'auto-extracted', status: 'unverified' });
    expect(plain.rows['people/alice-example']!.timeline).toHaveLength(1);
    expect(plain.rows['people/alice-example']!.backlinks).toEqual(DIRECT_EDGE);
    await managedBrain(async ({ engine, ctx }) => {
      await seedEntity(ctx);
      // The interim guard: Cedar would need a stub, so the call stops before any write for it, with the typed refusal.
      const error = await refusal(run(ctx, TEXT));
      expect({ code: error?.code, names: error?.message?.includes('people/cedar-example') }).toEqual({ code: 'managed_extract_stub_unavailable', names: true });
      const journal = await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE slug='people/cedar-example'");
      expect({ page: (await page(engine, 'people/cedar-example')) !== undefined, timeline: await timeline(engine, 'people/cedar-example'), journal })
        .toEqual({ page: false, timeline: [], journal: [] });
      // The existing entity alone still matches the unmanaged brain row for row (the edge is the bullet's, as in G5).
      const result = await run(ctx, ALICE_TEXT);
      expect(result.status).toBe('ok');
      const alice = plain.result.entities.find(e => e.slug === 'people/alice-example')!;
      expect(result.entities.map(({ slug, action, timelineAdded, backlinkCreated }) => ({ slug, action, timelineAdded, backlinkCreated })))
        .toEqual([{ slug: alice.slug, action: alice.action, timelineAdded: alice.timelineAdded, backlinkCreated: alice.backlinkCreated }]);
      expect((await snapshot(engine))['people/alice-example']).toEqual({ ...plain.rows['people/alice-example'], backlinks: [BULLET_EDGE] });
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 180_000);

  // A name refused while planning stops the call, but the existing entities planned before it are still written, and
  // the refusal names them, so a retry knows they are done.
  test('an existing entity planned before a refused new entity gets its timeline entry, and the refusal names it', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      await seedEntity(ctx);
      const error = await refusal(run(ctx, 'Lunch with Alice Example and Cedar Example today.'));
      expect({ code: error?.code, namesAlice: (error?.why ?? '').includes('people/alice-example'), alice: (await timeline(engine, 'people/alice-example')).length,
        cedar: (await page(engine, 'people/cedar-example')) !== undefined })
        .toEqual({ code: 'managed_extract_stub_unavailable', namesAlice: true, alice: 1, cedar: false });
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 180_000);

  test('an untrusted source page caps the timeline tier as on an unmanaged brain; a new entity is still refused', async () => {
    const plain = untrustedBaseline;
    expect(plain.rows['people/cedar-example']!.tier).toBe('external_untrusted');
    expect(plain.rows['people/alice-example']!.timeline).toEqual(['external_untrusted']);
    await managedBrain(async ({ engine, ctx }) => {
      await seedEntity(ctx);
      expect((await refusal(run(ctx, UNTRUSTED_TEXT)))?.code).toBe('managed_extract_stub_unavailable');
      await run(ctx, ALICE_TEXT);
      const rows = await snapshot(engine);
      expect(rows['people/cedar-example']!.tier).toBeUndefined();
      expect(rows['people/alice-example']).toEqual({ ...plain.rows['people/alice-example'], backlinks: [BULLET_EDGE] });
    }, { databaseUrl, setup: async ({ engine }) => {
      await seed(engine);
      await engine.executeRaw("UPDATE pages SET trust_tier='external_untrusted' WHERE slug='meetings/notes'");
    } });
  }, 180_000);

  test('a refused write returns its envelope, never a raw guard error, and writes no timeline row', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      await seedEntity(ctx);
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true),set_config('gbrain.persistence_protocol','2',true)");
        await tx.executeRaw("UPDATE sources SET archived=true WHERE id='default'");
      });
      const error = await refusal(run(ctx, ALICE_TEXT));
      expect(error?.code).toBe('source_changed');
      expect(error?.message).not.toContain('writer_coordinator_required');
      expect(await timeline(engine, 'people/alice-example')).toEqual([]);
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 180_000);

  test('a timeline write still pending stops the batch with write_pending and names what was already written', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      await seedEntity(ctx);
      await seedCedar(ctx);
      // Both entities exist, so each is one add_timeline_entry; only the second (Cedar's) is held, past the reply deadline.
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      let seen = 0;
      installFaultHook(async (point, detail) => { if (point === 'consumer:preparing' && detail.operation === 'add_timeline_entry' && ++seen === 2) await held; });
      const error = await refusal(run({ ...ctx, writeWaitMs: testWaitMs(5_000) }, 'Lunch with Alice Example and Cedar Example today.')
        .finally(() => { installFaultHook(undefined); release(); }));
      expect(error?.code).toBe('write_pending');
      if (!databaseUrl) {
        expect(error?.why).toContain('1 of 2 entities were written before Cedar Example: people/alice-example');
        expect(await timeline(engine, 'people/alice-example')).toHaveLength(1);
        return;
      }
      // G6 on Postgres: both bullets are one publication group, so the held bullet holds Alice's too: nothing was
      // written yet, and the reply claims no entity as written.
      expect(error?.why ?? '').not.toContain('were written before');
      expect(await timeline(engine, 'people/alice-example')).toEqual([]);
      // Released, both accepted writes publish together, each committed, in one transaction.
      let rows: Array<{ slug: string; state: string; published: string | null }> = [];
      for (const start = Date.now(); Date.now() - start < 30_000; await new Promise(r => setTimeout(r, 200))) {
        rows = await engine.executeRaw("SELECT slug,state,published_at::text AS published FROM persistence_requests WHERE slug IN ('people/alice-example','people/cedar-example') AND operation='add_timeline_entry' AND intent ? 'page_batch' ORDER BY slug");
        if (rows.length === 2 && rows.every(row => row.state === 'committed')) break;
      }
      expect(rows.map(row => [row.slug, row.state])).toEqual([['people/alice-example', 'committed'], ['people/cedar-example', 'committed']]);
      expect(rows[0]!.published).toBe(rows[1]!.published);
      expect(await timeline(engine, 'people/alice-example')).toHaveLength(1);
      expect(await timeline(engine, 'people/cedar-example')).toHaveLength(1);
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 180_000);

  // A member key's call takes the same interim refusal: no stub, so no page without the member's reader label.
  test('a member key\'s new entity is refused with managed_extract_stub_unavailable and no page is written', async () => {
    await managedBrain(async ({ engine }) => {
      await memberKey(engine);
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        const reply = await rawCall(live.base, 'extract_entities', { text: 'Lunch with Cedar Example today.', source_slug: 'meetings/notes' });
        expect({ ok: reply.ok, code: reply.code, page: (await page(engine, 'people/cedar-example')) !== undefined })
          .toEqual({ ok: false, code: 'managed_extract_stub_unavailable', page: false });
      } finally { await live.close(); }
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 180_000);

  // An entity page the member cannot read stops the call as a missing one does: the same refusal, and the readable
  // entity planned before it is written in both cases, so neither the reply nor that entity's page tells them apart.
  test('a member key\'s call naming an entity page it cannot read gets the reply a missing entity gets, and the same writes', async () => {
    const outcome = async (hiddenCedar: boolean) => {
      let out: unknown;
      await managedBrain(async ({ engine, ctx }) => {
        await operations.find(o => o.name === 'put_page')!.handler(ctx, { slug: 'people/dell-example', content: '---\ntype: person\ntitle: Dell Example\n---\n\nA person.\n' });
        await memberKey(engine);
        const live = await startServeHttp(engine, { surface: 'full' });
        try {
          const reply = await rawCall(live.base, 'extract_entities', { text: 'Lunch with Dell Example and Cedar Example today.', source_slug: 'meetings/notes' });
          out = { ok: reply.ok, code: reply.code, reply: normalized(reply.text, []), dell: (await timeline(engine, 'people/dell-example')).length };
        } finally { await live.close(); }
      }, { databaseUrl, setup: async ({ engine }) => {
        await seed(engine);
        if (hiddenCedar) await engine.putPage('people/cedar-example', { type: 'person', title: 'Cedar Example', compiled_truth: 'Private notes.', timeline: '',
          frontmatter: { readable_by: ['member:alice-example'] } });
      } });
      return out;
    };
    const missing = await outcome(false);
    expect(missing).toMatchObject({ ok: false, code: 'managed_extract_stub_unavailable', dell: 1 });
    expect(await outcome(true)).toEqual(missing);
  }, 240_000);

  // A timeline entry from a source of unknown trust is lowered in a second write; when that write fails, a retry of the
  // same call finds the entry already written and still lowers it.
  test('a retry after a failed lowering leaves the existing entity\'s timeline entry at the unknown tier', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      await seedEntity(ctx);
      const call = () => op.handler(ctx, { text: ALICE_TEXT, source_slug: 'meetings/absent' });
      const lowering = taint.lowerToDerivedTier;
      let faults = 0;
      const spy = spyOn(taint, 'lowerToDerivedTier').mockImplementation(async (...args) => {
        if (args[1] === 'timeline_entries') { faults++; throw new Error('lowering fault'); }
        return lowering(...args);
      });
      let error: Refusal | null;
      try { error = await refusal(call()); } finally { spy.mockRestore(); }
      const afterFault = (await timeline(engine, 'people/alice-example')).map(t => t.trust_tier);
      await call();
      expect({ faults, refused: error !== null, afterFaultRows: afterFault.length, afterRetry: (await timeline(engine, 'people/alice-example')).map(t => t.trust_tier) })
        .toEqual({ faults: 1, refused: true, afterFaultRows: 1, afterRetry: ['unknown'] });
      expect(afterFault).not.toEqual(['unknown']);
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 180_000);

  // A hidden page resolves as a missing one: a member's reply never names the slug an alias leads to when the page there
  // is private, and a hidden page at the name's slug does not stop the name reaching a readable older page that a
  // missing one reaches. Each case compares the member's reply and the readable pages' timelines with and without it.
  const memberOutcome = async (text: string, readable: string[], setup: (engine: BrainEngine) => Promise<unknown>, counted: string[] = [],
    during?: (engine: BrainEngine, ctx: OperationContext) => unknown) => {
    let out: unknown;
    await managedBrain(async ({ engine, ctx }) => {
      for (const [slug, title] of [['people/dell-example', 'Dell Example'], ...readable.map(r => r.split('|') as [string, string])]) {
        await operations.find(o => o.name === 'put_page')!.handler(ctx, { slug, content: `---\ntype: person\ntitle: ${title}\n---\n\nA person.\n` });
      }
      await memberKey(engine);
      await during?.(engine, ctx);
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        const reply = await rawCall(live.base, 'extract_entities', { text, source_slug: 'meetings/notes' });
        out = { ok: reply.ok, code: reply.code, reply: normalized(reply.text, []),
          timelines: await Promise.all(['people/dell-example', ...readable.map(r => r.split('|')[0]!), ...counted].map(async slug => (await timeline(engine, slug)).length)) };
      } finally { await live.close(); }
    }, { databaseUrl, setup: async ({ engine }) => { await seed(engine); await setup(engine); } });
    return out as { ok: boolean; code: string; reply: string; timelines: number[] };
  };
  const hiddenPage = (engine: BrainEngine, slug: string, title: string) => engine.putPage(slug, { type: 'person', title, compiled_truth: 'Private notes.',
    timeline: '', frontmatter: { readable_by: ['member:alice-example'] } });

  test('a member key\'s refusal never names the slug an alias leads to when the page there is private', async () => {
    const text = 'Lunch with Dell Example and Cedar Example today.';
    const missing = await memberOutcome(text, [], async () => {});
    const aliased = await memberOutcome(text, [], async engine => {
      await hiddenPage(engine, 'people/zed-private-example', 'Cedar Example');
      await engine.executeRaw("INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'people/cedar-example', 'people/zed-private-example')");
    });
    expect(missing).toMatchObject({ ok: false, code: 'managed_extract_stub_unavailable', timelines: [1] });
    expect({ leaks: aliased.reply.includes('zed-private'), aliased }).toEqual({ leaks: false, aliased: missing });
  }, 240_000);

  test('a member key\'s name whose alias leads to a private page reaches the readable page at the name\'s own slug', async () => {
    // Both brains hold a readable page at the name's slug and a private page; only one has an alias from the name's slug to
    // the private page. The alias leads nowhere the member can read, so the name answers from the page at its own slug.
    const text = 'Lunch with Dell Example and Cedar Example today.';
    const readable = ['people/cedar-example|Cedar Example'];
    const pages = (engine: BrainEngine) => hiddenPage(engine, 'people/zed-private-example', 'Cedar Example');
    const counted = ['people/zed-private-example'];
    const plain = await memberOutcome(text, readable, pages, counted);
    const aliased = await memberOutcome(text, readable, async engine => {
      await pages(engine);
      await engine.executeRaw("INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'people/cedar-example', 'people/zed-private-example')");
    }, counted);
    expect(plain).toMatchObject({ ok: true, timelines: [1, 1, 0] });
    expect(aliased).toEqual(plain);
  }, 240_000);

  test('a member key\'s name never uses a private page saved between its read and its visibility check', async () => {
    // The alias leads to a private page, so the name reads its own slug, which is missing. In one run the owner saves a
    // private page there right after the member's visibility check of that slug: the name must still answer as missing.
    const text = 'Lunch with Dell Example and Cedar Example today.';
    const aliasToPrivate = async (engine: BrainEngine) => {
      await hiddenPage(engine, 'people/zed-private-example', 'Cedar Example');
      await engine.executeRaw("INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'people/cedar-example', 'people/zed-private-example')");
    };
    const plain = await memberOutcome(text, [], aliasToPrivate);
    let saved = 0;
    const { coordinatedDatabaseWrite } = await import('../src/core/persistence/database-write.ts');
    const raced = await memberOutcome(text, [], aliasToPrivate, [], (engine, ctx) => {
      const target = engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const hiddenRead = target.readPageHiddenFromCaller!;
      target.readPageHiddenFromCaller = async function (this: unknown, ...args: unknown[]) {
        const out = await hiddenRead.apply(this, args);
        if (args[1] === 'people/cedar-example' && saved++ === 0) {
          await coordinatedDatabaseWrite(ctx, 'put_page', 'people/cedar-example', ['people/cedar-example'], tx => hiddenPage(tx, 'people/cedar-example', 'Cedar Example'));
        }
        return out;
      };
    });
    expect(plain).toMatchObject({ ok: false, code: 'managed_extract_stub_unavailable' });
    expect({ saved: saved > 0, raced }).toEqual({ saved: true, raced: plain });
  }, 240_000);

  test('a member key\'s name is routed by the revision its visibility check judged, not an older private one', async () => {
    // A private page at the name's slug carries either the name's own title or another title. Between the member's read of
    // it and the visibility check, the owner publishes the same readable revision titled with the name in both runs. The
    // private title must not decide where the mention goes (the name's page, or the older page at its ASCII slug).
    const text = 'Lunch with Dell Example and José Example today.';
    const legacy = ['people/jos-example|José Example'];
    const run = (privateTitle: string) => {
      let published = 0;
      return memberOutcome(text, legacy, async () => {}, ['people/jose-example'], async (engine, ctx) => {
        // Saved with its file, as the owner's put_page saves it, so the owner can publish over it.
        await operations.find(o => o.name === 'put_page')!.handler(ctx, { slug: 'people/jose-example',
          content: `---\ntype: person\ntitle: ${privateTitle}\nreadable_by:\n  - member:alice-example\n---\n\nPrivate notes.\n` });
        const target = engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
        const hiddenRead = target.readPageHiddenFromCaller!;
        target.readPageHiddenFromCaller = async function (this: unknown, ...args: unknown[]) {
          if (args[1] === 'people/jose-example' && published++ === 0) {
            const expected_revision = (await engine.readPageSnapshot('people/jose-example', { sourceId: 'default' }))!.revision;
            await operations.find(o => o.name === 'put_page')!.handler(ctx, { slug: 'people/jose-example', expected_revision,
              content: '---\ntype: person\ntitle: José Example\n---\n\nA person.\n' });
          }
          return hiddenRead.apply(this, args);
        };
      }).then(out => ({ published: published > 0, out }));
    };
    const same = await run('José Example');
    const other = await run('Unrelated Example');
    expect(same).toMatchObject({ published: true, out: { ok: true, timelines: [1, 0, 1] } });
    expect(other).toEqual(same);
  }, 240_000);

  test('a member key\'s name never uses a page read that its revision reads do not show', async () => {
    // The alias leads to a private page, so the name reads its own slug, which is missing before and after. A private
    // page there for an instant (shown by a page read only) must not decide where the mention goes.
    const text = 'Lunch with Dell Example and José Example today.';
    const legacy = ['people/jos-example|José Example'];
    const aliasToPrivate = async (engine: BrainEngine) => {
      await hiddenPage(engine, 'people/zed-private-example', 'José Example');
      await engine.executeRaw("INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'people/jose-example', 'people/zed-private-example')");
    };
    const plain = await memberOutcome(text, legacy, aliasToPrivate);
    let shown = 0;
    const transient = await memberOutcome(text, legacy, aliasToPrivate, [], engine => {
      const target = engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const getPage = target.getPage!;
      target.getPage = async function (this: unknown, ...args: unknown[]) {
        const page = await getPage.apply(this, args);
        if (args[0] !== 'people/jose-example' || page !== null || shown++ > 0) return page;
        const other = await getPage.apply(this, ['people/jos-example', ...args.slice(1)]) as Record<string, unknown>;
        return { ...other, slug: 'people/jose-example', title: 'José Example', frontmatter: { readable_by: ['member:alice-example'] } };
      };
    });
    expect(plain).toMatchObject({ ok: true, timelines: [1, 1] });
    expect(transient).toEqual(plain);
  }, 240_000);

  test('a member key\'s name whose page is private reaches the readable older page a missing one reaches', async () => {
    const text = 'Lunch with Dell Example and José Example today.';
    const legacy = ['people/jos-example|José Example'];
    const missing = await memberOutcome(text, legacy, async () => {});
    const hidden = await memberOutcome(text, legacy, engine => hiddenPage(engine, 'people/jose-example', 'José Example'));
    expect(missing).toMatchObject({ ok: true, timelines: [1, 1] });
    expect(hidden).toEqual(missing);
  }, 240_000);

  // A duplicate is a row the call did not insert. A retry lowers it only while the member still reads the page (rechecked
  // under the page's lock, after the write was admitted), and only from agent_written, the tier the door stamps.
  const faultedThenRetried = async (between: (engine: BrainEngine, ctx: OperationContext) => Promise<() => void>) => {
    let tiers: unknown;
    await managedBrain(async ({ engine, ctx }) => {
      await seedEntity(ctx);
      await memberKey(engine);
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        const call = () => rawCall(live.base, 'extract_entities', { text: ALICE_TEXT, source_slug: 'meetings/absent' });
        const lowering = taint.lowerToDerivedTier;
        const spy = spyOn(taint, 'lowerToDerivedTier').mockImplementation(async (...args) => {
          if (args[1] === 'timeline_entries') throw new Error('lowering fault');
          return lowering(...args);
        });
        let first: Awaited<ReturnType<typeof call>>;
        try { first = await call(); } finally { spy.mockRestore(); }
        const afterFault = (await timeline(engine, 'people/alice-example')).map(t => t.trust_tier);
        const restore = await between(engine, ctx);
        let retry: Awaited<ReturnType<typeof call>>;
        try { retry = await call(); } finally { restore(); }
        tiers = { firstOk: first.ok, retryOk: retry.ok, afterFault, afterRetry: (await timeline(engine, 'people/alice-example')).map(t => t.trust_tier) };
      } finally { await live.close(); }
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
    return tiers;
  };

  test('a retry never lowers an existing timeline entry on a page made private after the write was admitted', async () => {
    const tiers = await faultedThenRetried(async engine => {
      // The owner makes the page private right after the retry's lowering write is admitted, before it takes the page's lock.
      const authority = await import('../src/core/persistence/authority.ts');
      const target = engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const hiddenRead = target.readPageHiddenFromCaller!;
      let madePrivate = false;
      const admit = authority.submissionAuthority;
      const spy = spyOn(authority, 'submissionAuthority').mockImplementation(async (...args) => {
        const out = await admit(...args);
        if (args[1] === 'extract_entities') madePrivate = true;
        return out;
      });
      target.readPageHiddenFromCaller = async function (this: unknown, ...args: unknown[]) {
        return (madePrivate && args[1] === 'people/alice-example') || await hiddenRead.apply(this, args);
      };
      return () => { spy.mockRestore(); target.readPageHiddenFromCaller = hiddenRead; };
    });
    expect(tiers).toEqual({ firstOk: false, retryOk: true, afterFault: ['agent_written'], afterRetry: ['agent_written'] });
  }, 240_000);

  test('a retry never lowers an identical timeline entry another writer saved at a higher tier', async () => {
    const tiers = await faultedThenRetried(async (_engine, ctx) => {
      // The owner's curated write of the same entry, through the coordinator (a managed brain refuses a direct write): the
      // row is saved again at operator_curated, as another writer's identical entry would be.
      const { coordinatedDatabaseWrite } = await import('../src/core/persistence/database-write.ts');
      await coordinatedDatabaseWrite(ctx, 'add_timeline_entry', 'people/alice-example', ['people/alice-example'], tx => tx.executeRaw(
        `WITH old AS (DELETE FROM timeline_entries WHERE page_id=(SELECT id FROM pages WHERE slug='people/alice-example') RETURNING page_id, date, source, summary, detail)
          INSERT INTO timeline_entries (page_id, date, source, summary, detail) SELECT page_id, date, source, summary, detail FROM old`),
        { tier: 'operator_curated', origin: { channel: 'operator' } });
      return () => {};
    });
    expect(tiers).toEqual({ firstOk: false, retryOk: true, afterFault: ['agent_written'], afterRetry: ['operator_curated'] });
  }, 240_000);

  test('a call never lowers an identical timeline entry another writer saved again between its insert and its lowering', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      await seedEntity(ctx);
      await memberKey(engine);
      // The owner saves the same entry again at operator_curated right after the call's lowering write is admitted, once
      // the call's own row exists: the lowering finds the row by its content, so it meets the owner's row.
      const authority = await import('../src/core/persistence/authority.ts');
      const { coordinatedDatabaseWrite } = await import('../src/core/persistence/database-write.ts');
      const admit = authority.submissionAuthority;
      let replaced = 0;
      const spy = spyOn(authority, 'submissionAuthority').mockImplementation(async (...args) => {
        const out = await admit(...args);
        if (args[1] === 'extract_entities' && replaced === 0 && (await timeline(engine, 'people/alice-example')).length === 1) {
          replaced++;
          await coordinatedDatabaseWrite(ctx, 'add_timeline_entry', 'people/alice-example', ['people/alice-example'], tx => tx.executeRaw(
            `WITH old AS (DELETE FROM timeline_entries WHERE page_id=(SELECT id FROM pages WHERE slug='people/alice-example') RETURNING page_id, date, source, summary, detail)
              INSERT INTO timeline_entries (page_id, date, source, summary, detail) SELECT page_id, date, source, summary, detail FROM old`),
            { tier: 'operator_curated', origin: { channel: 'operator' } });
        }
        return out;
      });
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        let reply: Awaited<ReturnType<typeof rawCall>>;
        try { reply = await rawCall(live.base, 'extract_entities', { text: ALICE_TEXT, source_slug: 'meetings/absent' }); } finally { spy.mockRestore(); }
        expect({ ok: reply.ok, replaced, tiers: (await timeline(engine, 'people/alice-example')).map(t => t.trust_tier) })
          .toEqual({ ok: true, replaced: 1, tiers: ['operator_curated'] });
      } finally { await live.close(); }
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 240_000);

  // D2: the reply's backlinkCreated for a source page the member cannot read matches the one a missing source page gets,
  // even when the entity page already links to it (a link the owner made earlier, which the member cannot see).
  test('a member key\'s reply never says a backlink was made to a source page the member cannot read', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      const putPage = operations.find(o => o.name === 'put_page')!.handler;
      await putPage(ctx, { slug: 'people/cedar-example', content: '---\ntype: person\ntitle: Cedar Example\n---\n\nSee [Private](meetings/private).\n' });
      await putPage(ctx, { slug: 'people/dell-example', content: '---\ntype: person\ntitle: Dell Example\n---\n\nA person.\n' });
      const owned = await engine.executeRaw(`SELECT 1 FROM links l JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id
        WHERE f.slug='people/cedar-example' AND t.slug='meetings/private'`);
      expect(owned.length).toBeGreaterThan(0);
      await memberKey(engine);
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        const hidden = await rawCall(live.base, 'extract_entities', { text: 'Lunch with Cedar Example today.', source_slug: 'meetings/private' });
        const missing = await rawCall(live.base, 'extract_entities', { text: 'Lunch with Dell Example today.', source_slug: 'meetings/absent' });
        const entities = (reply: typeof hidden) => (reply.body?.entities ?? []).map((e: any) => [e.slug, e.action, e.backlinkCreated]);
        expect({ hidden: entities(hidden), missing: entities(missing) })
          .toEqual({ hidden: [['people/cedar-example', 'updated', false]], missing: [['people/dell-example', 'updated', false]] });
      } finally { await live.close(); }
    }, { databaseUrl, setup: async ({ engine }) => {
      await seed(engine);
      await engine.putPage('meetings/private', { type: 'meeting', title: 'Private', compiled_truth: 'Private notes.', timeline: '',
        frontmatter: { readable_by: ['member:alice-example'] } });
    } });
  }, 180_000);

  // D2: a soft-deleted source page answers as a missing one, even when a link to it was made before it was deleted.
  test('a member key\'s reply never says a backlink was made to a soft-deleted source page', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      const handler = (name: string) => operations.find(o => o.name === name)!.handler;
      await handler('put_page')(ctx, { slug: 'meetings/gone', content: '---\ntype: meeting\ntitle: Gone\n---\n\nOld notes.\n' });
      await handler('put_page')(ctx, { slug: 'people/cedar-example', content: '---\ntype: person\ntitle: Cedar Example\n---\n\nSee [Gone](meetings/gone).\n' });
      await handler('put_page')(ctx, { slug: 'people/dell-example', content: '---\ntype: person\ntitle: Dell Example\n---\n\nA person.\n' });
      await handler('delete_page')(ctx, { slug: 'meetings/gone', expected_revision: (await engine.readPageSnapshot('meetings/gone'))!.revision });
      const kept = await engine.executeRaw<{ deleted: boolean }>(`SELECT t.deleted_at IS NOT NULL AS deleted FROM links l JOIN pages f ON f.id=l.from_page_id
        JOIN pages t ON t.id=l.to_page_id WHERE f.slug='people/cedar-example' AND t.slug='meetings/gone'`);
      await memberKey(engine);
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        const deleted = await rawCall(live.base, 'extract_entities', { text: 'Lunch with Cedar Example today.', source_slug: 'meetings/gone' });
        const missing = await rawCall(live.base, 'extract_entities', { text: 'Lunch with Dell Example today.', source_slug: 'meetings/absent' });
        const entities = (reply: typeof deleted) => (reply.body?.entities ?? []).map((e: any) => [e.slug, e.action, e.backlinkCreated]);
        expect({ linkToDeletedKept: kept.some(row => row.deleted), deleted: entities(deleted), missing: entities(missing) })
          .toEqual({ linkToDeletedKept: true, deleted: [['people/cedar-example', 'updated', false]], missing: [['people/dell-example', 'updated', false]] });
      } finally { await live.close(); }
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 180_000);

  // D2: a private source page and a link to it, made after the reply's source check, are never reported either.
  test('a member key\'s reply never says a backlink was made to a source page made private while the reply is built', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      const putPage = operations.find(o => o.name === 'put_page')!.handler;
      await putPage(ctx, { slug: 'people/dell-example', content: '---\ntype: person\ntitle: Dell Example\n---\n\nA person.\n' });
      await memberKey(engine);
      // The private page and its link land right after the reply's first read of the source page or the link, whichever
      // the reply reads first: after the entity page took its timeline entry, which the reply follows.
      const target = engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const hidden = target.readPageHiddenFromCaller!, raw = target.executeRaw!;
      let fired = false, checking = false;
      const after = async (result: unknown, read: boolean) => {
        if (fired || checking || !read) return result;
        checking = true;
        try { if (!(await engine.getTimeline('people/dell-example')).length) return result; } finally { checking = false; }
        fired = true;
        // Through the page door, as the owner: a managed brain refuses a direct engine write.
        await putPage(ctx, { slug: 'meetings/later', content: '---\ntype: meeting\ntitle: Later\nreadable_by: [member:alice-example]\n---\n\nPrivate notes.\n' });
        await putPage(ctx, { slug: 'people/dell-example', expected_revision: (await engine.readPageSnapshot('people/dell-example'))!.revision,
          content: '---\ntype: person\ntitle: Dell Example\n---\n\nA person. See [Later](meetings/later).\n' });
        return result;
      };
      target.readPageHiddenFromCaller = async function (this: unknown, ...args: unknown[]) {
        return after(await hidden.apply(this, args), args[1] === 'meetings/later');
      };
      target.executeRaw = async function (this: unknown, ...args: unknown[]) {
        const params = args[1] as unknown[] | undefined;
        return after(await raw.apply(this, args), String(args[0]).includes('FROM links l') && params?.[2] === 'meetings/later');
      };
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        const reply = await rawCall(live.base, 'extract_entities', { text: 'Lunch with Dell Example today.', source_slug: 'meetings/later' });
        const linked = await engine.executeRaw(`SELECT 1 FROM links l JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id
          WHERE f.slug='people/dell-example' AND t.slug='meetings/later'`);
        expect({ fired, linked: linked.length > 0, entities: (reply.body?.entities ?? []).map((e: any) => [e.slug, e.action, e.backlinkCreated]) })
          .toEqual({ fired: true, linked: true, entities: [['people/dell-example', 'updated', false]] });
      } finally { target.readPageHiddenFromCaller = hidden; target.executeRaw = raw; await live.close(); }
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 180_000);

  // D2: the reply judges the link and the caller's read of its page on the same row, so a private linked page replaced
  // at its name by a readable one right after the link read is still never reported.
  test('a member key\'s reply never says a backlink was made to a private source page replaced at its name while the reply is built', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      const putPage = operations.find(o => o.name === 'put_page')!.handler;
      const deletePage = operations.find(o => o.name === 'delete_page')!.handler;
      await putPage(ctx, { slug: 'people/cedar-example', content: '---\ntype: person\ntitle: Cedar Example\n---\n\nSee [Private](meetings/private).\n' });
      await memberKey(engine);
      // The private page and the link to it are there before the hook is armed, so the test starts from a hidden backlink.
      const before = await engine.executeRaw<{ readers: unknown }>(`SELECT t.frontmatter->'readable_by' AS readers FROM links l
        JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id WHERE f.slug='people/cedar-example' AND t.slug='meetings/private'`);
      expect(before.map(r => r.readers)).toEqual([['member:alice-example']]);
      const target = engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const raw = target.executeRaw!;
      let fired = false, checking = false;
      target.executeRaw = async function (this: unknown, ...args: unknown[]) {
        const result = await raw.apply(this, args);
        const params = args[1] as unknown[] | undefined;
        if (fired || checking || !String(args[0]).includes('FROM links l') || params?.[2] !== 'meetings/private') return result;
        checking = true;
        try { if (!(await engine.getTimeline('people/cedar-example')).length) return result; } finally { checking = false; }
        fired = true;
        // Through the page door, as the owner: the private page and its link are purged, and a new page every member
        // reads takes its name.
        await deletePage(ctx, { slug: 'meetings/private', purge: true, request_id: crypto.randomUUID(),
          expected_revision: (await engine.readPageSnapshot('meetings/private'))!.revision });
        await putPage(ctx, { slug: 'meetings/private', content: '---\ntype: meeting\ntitle: Open\n---\n\nOpen notes.\n' });
        return result;
      };
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        const reply = await rawCall(live.base, 'extract_entities', { text: 'Lunch with Cedar Example today.', source_slug: 'meetings/private' });
        const linked = await engine.executeRaw(`SELECT 1 FROM links l JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id
          WHERE f.slug='people/cedar-example' AND t.slug='meetings/private'`);
        expect({ fired, newPageLinked: linked.length > 0, entities: (reply.body?.entities ?? []).map((e: any) => [e.slug, e.action, e.backlinkCreated]) })
          .toEqual({ fired: true, newPageLinked: false, entities: [['people/cedar-example', 'updated', false]] });
      } finally { target.executeRaw = raw; await live.close(); }
    }, { databaseUrl, setup: async ({ engine }) => {
      await seed(engine);
      await engine.putPage('meetings/private', { type: 'meeting', title: 'Private', compiled_truth: 'Private notes.', timeline: '',
        frontmatter: { readable_by: ['member:alice-example'] } });
    } });
  }, 180_000);

  // The reply's backlink is the entity page's own edge: an edge to the source page that a private third page made (its
  // origin) is never reported, so the reply does not show that the private page links the two.
  test('a member key\'s reply never says a backlink was made when the only link was made by a private third page', async () => {
    await managedBrain(async ({ engine }) => {
      const origin = await engine.executeRaw<{ origin: string | null }>(`SELECT o.slug AS origin FROM links l JOIN pages f ON f.id=l.from_page_id
        JOIN pages t ON t.id=l.to_page_id LEFT JOIN pages o ON o.id=l.origin_page_id WHERE f.slug='people/cedar-example' AND t.slug='meetings/notes'`);
      await memberKey(engine);
      // The gate admits no bullet, so the call makes no edge of its own.
      const gate = spyOn(derivedGate, 'timelineRowAllowed').mockReturnValue(false);
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        const reply = await rawCall(live.base, 'extract_entities', { text: 'Lunch with Cedar Example today.', source_slug: 'meetings/notes' });
        expect({ origin: origin.map(row => row.origin), entities: (reply.body?.entities ?? []).map((e: any) => [e.slug, e.timelineAdded, e.backlinkCreated]) })
          .toEqual({ origin: ['private/third'], entities: [['people/cedar-example', false, false]] });
      } finally { gate.mockRestore(); await live.close(); }
    }, { databaseUrl, setup: async ({ engine }) => {
      await seed(engine);
      await engine.putPage('people/cedar-example', { type: 'person', title: 'Cedar Example', compiled_truth: 'A person.', timeline: '', frontmatter: {} });
      await engine.putPage('private/third', { type: 'note', title: 'Third', compiled_truth: 'Private notes.', timeline: '',
        frontmatter: { readable_by: ['member:alice-example'] } });
      await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, origin_field)
        SELECT f.id, t.id, 'mentions', '', 'frontmatter', o.id, 'related' FROM pages f, pages t, pages o
        WHERE f.slug='people/cedar-example' AND t.slug='meetings/notes' AND o.slug='private/third'`);
    } });
  }, 180_000);

  // F4: a purged private page's frontmatter edge loses its origin (links.origin_page_id ON DELETE SET NULL) but keeps
  // its link_source, so the reply still never reports it: only the entity page's own markdown or wikilink edge answers
  // as a no-origin backlink.
  test('a member key\'s reply never says a backlink was made when the private page that made the only link was purged', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      const handler = (name: string) => operations.find(o => o.name === name)!.handler;
      await handler('put_page')(ctx, { slug: 'people/cedar-example', content: '---\ntype: person\ntitle: Cedar Example\n---\n\nA person.\n' });
      await handler('put_page')(ctx, { slug: 'private/third', content: '---\ntype: note\ntitle: Third\nreadable_by: [member:alice-example]\n---\n\nPrivate notes.\n' });
      await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, origin_field)
        SELECT f.id, t.id, 'mentions', '', 'frontmatter', o.id, 'related' FROM pages f, pages t, pages o
        WHERE f.slug='people/cedar-example' AND t.slug='meetings/notes' AND o.slug='private/third'`);
      // The purge empties the edge's origin and keeps the edge, so the reply can tell it from an edge the entity page's
      // own markdown made only by its link_source.
      await handler('delete_page')(ctx, { slug: 'private/third', purge: true, request_id: crypto.randomUUID(),
        expected_revision: (await engine.readPageSnapshot('private/third'))!.revision });
      const orphaned = await engine.executeRaw<{ origin: string | null; link_source: string }>(`SELECT o.slug AS origin, l.link_source FROM links l
        JOIN pages f ON f.id=l.from_page_id JOIN pages t ON t.id=l.to_page_id LEFT JOIN pages o ON o.id=l.origin_page_id
        WHERE f.slug='people/cedar-example' AND t.slug='meetings/notes'`);
      expect(orphaned).toEqual([{ origin: null, link_source: 'frontmatter' }]);
      await memberKey(engine);
      // The gate admits no bullet, so the call makes no edge of its own.
      const gate = spyOn(derivedGate, 'timelineRowAllowed').mockReturnValue(false);
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        const reply = await rawCall(live.base, 'extract_entities', { text: 'Lunch with Cedar Example today.', source_slug: 'meetings/notes' });
        expect({ entities: (reply.body?.entities ?? []).map((e: any) => [e.slug, e.timelineAdded, e.backlinkCreated]) })
          .toEqual({ entities: [['people/cedar-example', false, false]] });
      } finally { gate.mockRestore(); await live.close(); }
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 180_000);

  // F4 positive control: a frontmatter edge the readable entity page itself made (its origin is its own row) still
  // counts, so the fix narrows the no-origin arm only, never the entity page's own edges.
  test('a member key\'s reply still says a backlink was made when the entity page\'s own frontmatter links the source', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      await operations.find(o => o.name === 'put_page')!.handler(ctx,
        { slug: 'people/cedar-example', content: '---\ntype: person\ntitle: Cedar Example\nrelated: meetings/notes\n---\n\nA person.\n' });
      await memberKey(engine);
      // The gate admits no bullet, so the call makes no edge of its own; the page's own frontmatter edge is there.
      const gate = spyOn(derivedGate, 'timelineRowAllowed').mockReturnValue(false);
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        const reply = await rawCall(live.base, 'extract_entities', { text: 'Lunch with Cedar Example today.', source_slug: 'meetings/notes' });
        expect({ entities: (reply.body?.entities ?? []).map((e: any) => [e.slug, e.timelineAdded, e.backlinkCreated]) })
          .toEqual({ entities: [['people/cedar-example', false, true]] });
      } finally { gate.mockRestore(); await live.close(); }
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 180_000);

  // F5: a member's bullet for a source page the caller cannot read names the source in plain text, never as
  // `[source](source)` markup, so the bullet carries no link the publication or a later link-maintenance run derives
  // an edge from. (The plain-text slug itself still auto-links on the owner's own maintenance run — bare-slug prose
  // references are an established body behavior — so the edge count is not asserted here; what this pins is that the
  // member's stored bullet carries no link markup.)
  test('a member key\'s call on a hidden source writes no link markup', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      await seedCedar(ctx);
      await memberKey(engine);
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        const reply = await rawCall(live.base, 'extract_entities', { text: 'Lunch with Cedar Example today.', source_slug: 'meetings/private' });
        expect({ ok: reply.ok, entities: (reply.body?.entities ?? []).map((e: any) => [e.slug, e.action, e.timelineAdded]) })
          .toEqual({ ok: true, entities: [['people/cedar-example', 'updated', true]] });
      } finally { await live.close(); }
      // The maintenance run re-derives the page's automatic links from its stored body and canonical timeline; the
      // stored summary it re-derives from stays markup-free.
      await extractManagedStaleLinks(engine);
      const rows = await engine.executeRaw<{ summary: string }>(
        "SELECT t.summary FROM timeline_entries t JOIN pages p ON p.id=t.page_id WHERE p.slug='people/cedar-example'");
      expect(rows.some(r => r.summary.includes(']('))).toBe(false);
    }, { databaseUrl, setup: async ({ engine }) => {
      await seed(engine);
      await engine.putPage('meetings/private', { type: 'meeting', title: 'Private', compiled_truth: 'Private notes.', timeline: '',
        frontmatter: { readable_by: ['member:alice-example'] } });
    } });
  }, 180_000);

  // MF1: a missing source page answers as a hidden one for the member-visible timeline too — the stored bullet names
  // the source in plain text, never as `[slug](slug)` markup, so the member's stored timelines for a hidden source and
  // a missing one are identical (the redacted-slug case below already is). The reply says no backlink either way.
  test('a member key\'s call on a missing source writes no link markup, as a hidden source does', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      await seedEntity(ctx);
      await memberKey(engine);
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        const reply = await rawCall(live.base, 'extract_entities', { text: ALICE_TEXT, source_slug: 'meetings/absent' });
        expect({ ok: reply.ok, entities: (reply.body?.entities ?? []).map((e: any) => [e.slug, e.action, e.timelineAdded, e.backlinkCreated]) })
          .toEqual({ ok: true, entities: [['people/alice-example', 'updated', true, false]] });
      } finally { await live.close(); }
      // The maintenance run re-derives the page's automatic links from its stored body and canonical timeline; the
      // stored summary it re-derives from stays markup-free.
      await extractManagedStaleLinks(engine);
      const rows = await engine.executeRaw<{ summary: string }>(
        "SELECT t.summary FROM timeline_entries t JOIN pages p ON p.id=t.page_id WHERE p.slug='people/alice-example'");
      expect(rows.some(r => r.summary.includes(']('))).toBe(false);
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 180_000);

  // A redacted source slug names no page: the timeline entry names it as plain text, never as a `[slug](slug)` link, so
  // the publication derives no edge from it and the reply makes no backlink.
  test('under redact a member key\'s timeline entry names a redacted source slug without link markup, and no backlink is made', async () => {
    const screened = 'ghp_' + 'Zx8Kq2Lm4Np6' + 'Rs8Tu0Vw2Xy4' + 'Za6Bc8De0Fg2';
    await managedBrain(async ({ engine, ctx, root }) => {
      await seedEntity(ctx);
      // secrets.on_write lives in the file-plane config of the brain's GBRAIN_HOME (managedBrain's home holds root).
      mkdirSync(join(dirname(root), '.gbrain'), { recursive: true });
      writeFileSync(join(dirname(root), '.gbrain', 'config.json'), JSON.stringify({ secrets: { on_write: 'redact' } }));
      await memberKey(engine);
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        const reply = await rawCall(live.base, 'extract_entities', { text: 'Lunch with Alice Example today.', source_slug: `meetings/${screened}` });
        const rows = await engine.executeRaw<{ summary: string; source: string | null }>(
          "SELECT t.summary, t.source FROM timeline_entries t JOIN pages p ON p.id=t.page_id WHERE p.slug='people/alice-example'");
        const edges = await engine.executeRaw<{ to_slug: string }>(`SELECT t.slug AS to_slug FROM links l JOIN pages f ON f.id=l.from_page_id
          JOIN pages t ON t.id=l.to_page_id WHERE f.slug='people/alice-example'`);
        expect({
          entities: (reply.body?.entities ?? []).map((e: any) => [e.slug, e.timelineAdded, e.backlinkCreated]),
          rows: rows.length, redacted: rows.every(r => r.summary.includes('<REDACTED:') && !r.summary.includes(screened)),
          markup: rows.some(r => r.summary.includes('](')), edges: edges.map(e => e.to_slug),
        }).toEqual({ entities: [['people/alice-example', true, false]], rows: 1, redacted: true, markup: false, edges: [] });
      } finally { await live.close(); }
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 180_000);

  // A page written at a new entity's slug after the call looked is kept: the call planned a stub, so it stops with the
  // interim refusal before any write of its own.
  test('a page written at a new entity\'s slug while the call runs is kept, and the batch stops with the refusal', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      const original = engine.getPage;
      let raced = false;
      const spy = spyOn(engine, 'getPage').mockImplementation(async function (this: unknown, slug: string, opts?: any) {
        const found = await original.call(this, slug, opts);
        if (raced || this !== engine || slug !== 'people/cedar-example') return found;
        raced = true;
        await operations.find(o => o.name === 'put_page')!.handler(ctx, { slug: 'people/cedar-example', content: '---\ntype: person\ntitle: Cedar Example\n---\n\nWritten meanwhile.\n' });
        return found;
      });
      try {
        const error = await run(ctx, 'Lunch with Cedar Example today.').then(() => null, e => e as { code?: string });
        expect(raced).toBe(true);
        expect({ code: error?.code, body: (await engine.getPage('people/cedar-example'))?.compiled_truth })
          .toEqual({ code: 'managed_extract_stub_unavailable', body: 'Written meanwhile.' });
      } finally { spy.mockRestore(); }
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 180_000);
});

describe('extract_entities on a managed brain: F9, a retirement whose target vanished mid-call', () => {
  for (const databaseUrl of [undefined, ...(process.env.DATABASE_URL ? [process.env.DATABASE_URL] : [])])
  test(`a member key's name whose retired page's target is soft-deleted while the call runs is skipped, never a batch-refusing stub (${databaseUrl ? 'postgres' : 'pglite'})`, async () => {
    await managedBrain(async ({ engine, ctx }) => {
      const putPage = operations.find(o => o.name === 'put_page')!.handler;
      await putPage(ctx, { slug: 'people/old-alice', content: '---\ntype: person\ntitle: Old Alice\nsuperseded_by: people/alice-example\n---\n\nOld Alice notes.\n' });
      await seedEntity(ctx);
      await memberKey(engine);
      let deleted = false;
      const target = engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const hop = target.readRetirementHop!;
      target.readRetirementHop = async function (this: unknown, ...args: unknown[]) {
        const out = await hop.apply(this, args);
        if (!deleted && (out as { slug?: string } | null)?.slug === 'people/alice-example') {
          deleted = true;
          await putPage(ctx, { slug: 'people/alice-example', expected_revision: (await engine.readPageSnapshot('people/alice-example'))!.revision,
            content: '---\ntype: person\ntitle: Alice Example\ndeleted: true\n---\n\nGone.\n' }).catch(() => undefined);
          // Through the page door, as the owner: the target the retirement named is soft-deleted.
          const door = operations.find(o => o.name === 'delete_page')!.handler;
          await door(ctx, { slug: 'people/alice-example', expected_revision: (await engine.readPageSnapshot('people/alice-example'))!.revision });
        }
        return out;
      };
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        const reply = await rawCall(live.base, 'extract_entities', { text: 'Lunch with Old Alice went well.', source_slug: 'meetings/notes' });
        const alice = await engine.executeRaw<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE slug=\'people/alice-example\'');
        expect({ fired: deleted, ok: reply.ok, code: reply.code,
          entities: (reply.body?.entities ?? []).map((e: any) => [e.slug, e.action, e.skipped_reason ?? null]),
          aliceDeleted: alice.some(r => r.deleted) })
          .toEqual({ fired: true, ok: true, code: '',
            entities: [['people/alice-example', 'skipped', 'retired_page_unfollowable']], aliceDeleted: true });
      } finally { target.readRetirementHop = hop; await live.close(); }
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 240_000);
});

describe('extract_entities on a managed brain: the backlink reply also covers the page that holds the backlink', () => {
  // The reply's backlinkCreated read checked the caller's read of the SOURCE page (the edge's target) but not of the
  // page that HOLDS the edge (the entity page, the link's origin). A holding page made private while the call ran
  // still answered true, telling the caller their mention edge exists on a page they can no longer read.
  for (const databaseUrl of [undefined, ...(process.env.DATABASE_URL ? [process.env.DATABASE_URL] : [])])
  test(`a member key's reply never says a backlink exists on an entity page made private while the reply is built (${databaseUrl ? 'postgres' : 'pglite'})`, async () => {
    await managedBrain(async ({ engine, ctx }) => {
      await seedEntity(ctx);
      await memberKey(engine);
      const putPage = operations.find(o => o.name === 'put_page')!.handler;
      let privatized = 0;
      const target = engine as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const raw = target.executeRaw!;
      target.executeRaw = async function (this: unknown, ...args: unknown[]) {
        const params = args[1] as unknown[] | undefined;
        if (privatized === 0 && String(args[0]).includes('FROM links l') && params?.[2] === 'meetings/notes') {
          privatized++;
          // The owner makes the holding page private right after the edge was written, before the reply's check runs.
          // The private body keeps an equivalent origin edge (its own body link), so the check still finds the row and
          // only the caller's read of the holding page can answer it.
          await putPage(ctx, { slug: 'people/alice-example', expected_revision: (await engine.readPageSnapshot('people/alice-example'))!.revision,
            content: '---\ntype: person\ntitle: Alice Example\nreadable_by: [member:alice-example]\n---\n\nA person. See [notes](meetings/notes).\n' });
        }
        return raw.apply(this, args);
      };
      const live = await startServeHttp(engine, { surface: 'full' });
      try {
        const reply = await rawCall(live.base, 'extract_entities', { text: ALICE_TEXT, source_slug: 'meetings/notes' });
        expect({ privatized: privatized > 0, entities: (reply.body?.entities ?? []).map((e: any) => [e.slug, e.action, e.timelineAdded, e.backlinkCreated]) })
          .toEqual({ privatized: true, entities: [['people/alice-example', 'updated', true, false]] });
      } finally { target.executeRaw = raw; await live.close(); }
    }, { databaseUrl, setup: ({ engine }) => seed(engine) });
  }, 180_000);
});
