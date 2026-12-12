/**
 * The local `--as <member>` preview (remote false with applyRemoteReadPolicy)
 * must answer every body surface through the same hidden-citation filter a
 * remote reader gets: the timeline filter already honored the flag, but the
 * body surfaces (get_page, get_chunks, as_of, known_as_of, get_versions)
 * gated on ctx.remote alone and returned the raw stored text. Every caller
 * who can read both pages keeps the exact current bytes.
 *
 * Seams: the op handlers run under the same composition src/cli/main.ts builds
 * for `--as` (withCallerAccess around the handler, ctx carrying
 * accessIdentity + applyRemoteReadPolicy), PGLite always, Postgres when
 * DATABASE_URL is set.
 */
import { beforeAll, afterAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, memberIdentity } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { operationsByName } from '../src/core/operations.ts';
import { withCallerAccess, __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { enableBeliefLedger } from '../src/core/belief/coverage.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';

const OWNER = 'owner-example';
const UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/preview-private';
const PARENT = 'people/preview-citation-parent';
const CLEAN = 'notes/preview-clean';
const SECRET = 'canary-preview-secret';
const DETAIL = 'canary-preview-detail';
const CONTROL = 'canary-preview-control';
const CLEAN_TEXT = 'clean page public prose only';
const CITATION = `- **2025-06-18** | ${HIDDEN} — ${SECRET}\n  ${DETAIL}`;

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let recordedAt: string;

  /** The `--as <member>` read composition: ctx carries the flag, the caller access carries the identity. */
  const asPreview = async (name: string, params: Record<string, unknown>, sourceId = 'default'): Promise<unknown> => {
    const identity = (await memberIdentity(engine, UNLISTED)).identity;
    const ctx = {
      engine, sourceId, remote: false, dryRun: false,
      config: { engine: engine.kind, embedding_disabled: true } as never,
      logger: { info() {}, warn() {}, error() {} } as never,
      accessIdentity: identity, applyRemoteReadPolicy: true,
    } as unknown as OperationContext;
    const handler = operationsByName[name]!.handler;
    return withCallerAccess({
      identity, applyRemoteReadPolicy: true, hidePrivate: true, owner: false, lineage: false,
      ownerReadsRestricted: false, audienceKindMembers: [], labelledOnly: false, privateReadableSources: [],
    }, () => handler(ctx, params));
  };
  const localOwner = async (name: string, params: Record<string, unknown>): Promise<unknown> => {
    const ctx = {
      engine, sourceId: 'default', remote: false, dryRun: false,
      config: { engine: engine.kind, embedding_disabled: true } as never,
      logger: { info() {}, warn() {}, error() {} } as never,
    } as unknown as OperationContext;
    return operationsByName[name]!.handler(ctx, params);
  };
  const text = (v: unknown): string => JSON.stringify(v);

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    await addMember(engine, OWNER);
    await addMember(engine, UNLISTED);
    await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();

    await engine.putPage(HIDDEN, {
      type: 'note', title: 'Private citation source', compiled_truth: 'The source is private.', timeline: '',
      frontmatter: { readable_by: [OWNER, 'reader-example'] },
    }, { sourceId: 'default' });
    await engine.putPage(PARENT, {
      type: 'person', title: 'Preview citation parent',
      compiled_truth: `# Public heading\n\n${CONTROL}\n\n## Citation section\n\n${CITATION}`,
      timeline: '', frontmatter: { valid_from: '2025-06-18' }, effective_date: new Date('2025-06-18T00:00:00.000Z'), effective_date_source: 'date',
    }, { sourceId: 'default' });
    await engine.createVersion(PARENT, { sourceId: 'default' });
    // Chunk rows are installed explicitly (as the read-surfaces suite does): the projection
    // pipeline does not auto-chunk a test-seeded page.
    await installFixtureChunks(engine, PARENT, [
      { chunk_index: 0, chunk_text: `# Public heading\n\n${CONTROL}\n\n## Citation section\n\n${CITATION}`, chunk_source: 'compiled_truth', token_count: 40 },
    ]);
    await engine.putPage(CLEAN, {
      type: 'note', title: 'Clean page', compiled_truth: `# Clean heading\n\n${CLEAN_TEXT}`, timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    // Recorded time (known_as_of) answers from the belief ledger; enable it on the source, then
    // pin an instant after the page's baseline event for the read below.
    await enableBeliefLedger(engine, 'default');
    await new Promise(resolve => setTimeout(resolve, 50));
    const [row] = await engine.executeRaw<{ t: string }>(
      `SELECT date_trunc('milliseconds', clock_timestamp())::text AS t`);
    recordedAt = new Date(row!.t).toISOString();
  }, 180_000);
  afterAll(async () => { await close(); });

  test(`member preview get_page filters hidden citation text (${kind})`, async () => {
    const preview = await asPreview('get_page', { slug: PARENT, include_content: true });
    expect(text(preview)).not.toContain(SECRET);
    expect(text(preview)).not.toContain(DETAIL);
    // Trusted local keeps the exact current bytes (reads both pages).
    const owner = await localOwner('get_page', { slug: PARENT, include_content: true });
    expect(text(owner)).toContain(SECRET);
  }, 180_000);

  test(`member preview get_chunks filters hidden citation text (${kind})`, async () => {
    const preview = await asPreview('get_chunks', { slug: PARENT });
    expect(text(preview)).not.toContain(SECRET);
    expect(text(preview)).not.toContain(DETAIL);
  }, 180_000);

  test(`member preview as_of filters hidden citation text (${kind})`, async () => {
    const preview = await asPreview('get_page', { slug: PARENT, as_of: '2025-06-18' });
    expect(text(preview)).not.toContain(SECRET);
    expect(text(preview)).not.toContain(DETAIL);
  }, 180_000);

  test(`member preview get_versions include_body filters hidden citation text (${kind})`, async () => {
    const preview = await asPreview('get_versions', { slug: PARENT, include_body: true });
    expect(text(preview)).not.toContain(SECRET);
    expect(text(preview)).not.toContain(DETAIL);
  }, 180_000);

  test(`member preview known_as_of filters hidden citation text (${kind})`, async () => {
    const preview = await asPreview('get_page', { slug: PARENT, known_as_of: recordedAt });
    expect(text(preview)).not.toContain(SECRET);
    expect(text(preview)).not.toContain(DETAIL);
  }, 180_000);

  test(`member preview keeps a clean page's bytes and local owner's bytes (${kind})`, async () => {
    const preview = await asPreview('get_page', { slug: CLEAN, include_content: true });
    expect(text(preview)).toContain(CLEAN_TEXT);
    const owner = await localOwner('get_page', { slug: CLEAN, include_content: true });
    expect(text(owner)).toContain(CLEAN_TEXT);
  }, 180_000);
}
