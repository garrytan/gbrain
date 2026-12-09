/** A remote tail digest cannot reveal a private citation continued across segments. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { tailDigest } from '../src/core/page-window/segmented.ts';
import { hiddenCitationTailGuarded } from '../src/core/page-body/tail-digest.ts';
import { openSegmentedBody } from '../src/core/page-body/read-range.ts';
import { withCallerAccess, __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { remoteTargetHidden } from '../src/core/persistence/page-visibility.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';

const OWNER = 'tail-owner', READER = 'tail-reader', UNLISTED = 'tail-unlisted';
const HIDDEN = 'notes/tail-private-source';
const PUBLIC = 'notes/tail-public-source';
const PARENT = 'notes/tail-private-citation-parent';
const SECRET = 'canary-hidden-tail-citation';

for (const kind of testBackends()) {
  let engine: BrainEngine; let close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, READER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER); await engine.setConfig('pages.segmented_storage', 'on'); __resetPrivateVisibilityCacheForTests();
    await engine.putPage(HIDDEN, { type: 'note', title: 'Private tail source', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: [OWNER, READER] } }, { sourceId: 'default' });
    await engine.putPage(PUBLIC, { type: 'note', title: 'Public tail source', compiled_truth: 'Public.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
  }, 180_000);
  afterAll(async () => { await close(); });

  test(`withholds a digest for a hidden multi-segment continuation tail without a pipe (${kind})`, async () => {
    const continuation = `  ${SECRET} ${'continued citation detail '.repeat(40_000)}\n`;
    const truth = `- **2026-12-01** | ${HIDDEN} — hidden source\n${continuation.repeat(2)}`;
    const page = await createSegmentedPage(engine, { slug: PARENT, truth, meta: { type: 'note', title: 'Tail citation parent', frontmatter: {} } });
    const rows = await engine.readManifest(page.id, { region: 'truth' });
    const texts = await engine.readSegmentTexts('default', rows.map(row => row.sha256));
    const last = Buffer.from(texts.get(Buffer.from(rows.at(-1)!.sha256).toString('hex'))!).toString('utf8');
    expect(rows.length).toBeGreaterThan(1);
    expect(last).not.toContain('|');

    const body = await openSegmentedBody(engine, { pageId: page.id });
    const expected = { tail_sha256: createHash('sha256').update(Buffer.from(truth).subarray(Math.max(0, Buffer.byteLength(truth) - 4096))).digest('hex'), tail_region: 'truth' };
    const local = await tailDigest(engine, body, false);
    const hidden = await withCallerAccess({ identity: [`member:${UNLISTED}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true }, () => remoteTargetHidden(engine, true, 'default', HIDDEN));
    expect(hidden).toBe(true);
    const streamed = await withCallerAccess({ identity: [`member:${UNLISTED}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true }, () => hiddenCitationTailGuarded(engine, 'default', Buffer.from(last), (async function* () { for (const row of rows.slice(0, -1)) yield texts.get(Buffer.from(row.sha256).toString('hex'))!; })()));
    expect(streamed).toBe(true);
    const allowed = await withCallerAccess({ identity: [`member:${OWNER}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true }, () => tailDigest(engine, body, true));
    const denied = await withCallerAccess({ identity: [`member:${UNLISTED}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true }, () => tailDigest(engine, body, true));
    expect(local).toEqual(expected);
    expect(allowed).toEqual(local);
    expect(denied).toEqual({});
  }, 180_000);

  test(`keeps string callers and public multi-segment continuations unguarded (${kind})`, async () => {
    const unlisted = { identity: [`member:${UNLISTED}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true };
    const hiddenString = await withCallerAccess(unlisted, () => hiddenCitationTailGuarded(engine, 'default', `- **2026-12-01** | ${HIDDEN} — hidden\n`));
    const publicContinuation = await withCallerAccess(unlisted, () => hiddenCitationTailGuarded(engine, 'default', '  public continuation\n', (async function* () {
      yield Buffer.from(`- **2026-12-01** | ${PUBLIC} — public\n`);
      yield Buffer.from('  segment one\n');
      yield Buffer.from('  segment two\n');
    })()));
    expect(hiddenString).toBe(true);
    expect(publicContinuation).toBe(false);
  }, 180_000);

  test(`ignores a hidden-looking citation inside a multiline protected region (${kind})`, async () => {
    const unlisted = { identity: [`member:${UNLISTED}`], hidePrivate: true, applyRemoteReadPolicy: true, restricted: true };
    const guarded = await withCallerAccess(unlisted, () => hiddenCitationTailGuarded(engine, 'default', '  public continuation\n', (async function* () {
      yield Buffer.from('<!--- gbrain:facts:begin -->\n');
      yield Buffer.from(`- **2026-12-01** | ${HIDDEN} — quoted only\n`);
      yield Buffer.from('<!--- gbrain:facts:end -->\n');
      yield Buffer.from(`- **2026-12-02** | ${PUBLIC} — public\n`);
    })()));
    expect(guarded).toBe(false);
  }, 180_000);
}
