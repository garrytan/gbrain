/**
 * BrainEngine parity — `listExactIdentityCandidates({ includeCopyMeta })`, the read the owner identity runs to tell a
 * declared copy page (a contact or calendar stub) from the canonical owner page (engine-sql/exact-identity.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: with `includeCopyMeta`, every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with
 *    GBRAIN_TEST_RUST_ARM=1) returns each row's frontmatter `canonical_page` and `redirect_to` values and the page's
 *    `entity_identities` link of its own source as `[{ canonical, entity_id }]`, or null for each with none. Without it
 *    (absent or false) the row has none of the three keys.
 *  - Regression: the owner identity read the stub pointers through `executeRaw`; on the typed member the Rust arm
 *    refused `includeCopyMeta` by name, so the owner lookup could not skip a declared stub there.
 *  - Why existing coverage misses it: rank-identity-members.test.ts never sets the option.
 *  - Seam: the identity links are written by `linkEntityIdentity` on the SQL arms and by the store's own link write on
 *    the Rust arm (BrainEngine has no typed identity link writer), as `createRustSource` does for sources.
 */
import { describe, expect, test } from 'bun:test';
import { createSource, parityArms, rustArmTally, type ParityBackend } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { linkEntityIdentity } from '../../src/core/entity-identity.ts';

const { parityTest } = parityArms(testBackends());

const person = (title: string, frontmatter: Record<string, unknown>) =>
  ({ type: 'person' as const, title, compiled_truth: `${title} is a person.`, frontmatter });

async function link(engine: BrainEngine, backend: ParityBackend, entityId: string, sourceId: string, slug: string, canonical: boolean): Promise<void> {
  if (backend === 'rust') {
    await (engine as unknown as RustEngine).openStore('linkEntityIdentity').brain
      .linkEntityIdentity({ entity_id: entityId, slug, source_id: sourceId, confidence: 1, established_by: 'manual', canonical });
    return;
  }
  await linkEntityIdentity(engine, { entityId, slug, sourceId, canonical });
}

describe('engine parity: exact identity copy metadata', () => {
  parityTest('listExactIdentityCandidates with includeCopyMeta projects copy pointers and identity links; without it the row has none', { methods: ['listExactIdentityCandidates'] }, async (engine, backend) => {
    await createSource(engine, backend, 'cal-a');
    await createSource(engine, backend, 'other');
    await engine.putPage('people/alice-example', person('Alice Example', { email: 'alice@example.com' }));
    await engine.putPage('contacts/alice-example', person('Alice Example', { email: 'alice@example.com', canonical_page: 'default:people/alice-example' }), { sourceId: 'cal-a' });
    await engine.putPage('contacts/alice-redirect', person('Alice Example', { email: 'alice@example.com', redirect_to: { slug: 'people/alice-example' }, canonical_page: null }), { sourceId: 'cal-a' });
    await engine.putPage('people/alice-example', person('Alice Example', { email: 'alice@example.com' }), { sourceId: 'other' });
    await link(engine, backend, 'g-alice', 'default', 'people/alice-example', true);
    await link(engine, backend, 'g-alice', 'other', 'people/alice-example', false);
    const read = (extra: { includeCopyMeta?: boolean }) => engine.listExactIdentityCandidates({
      probes: { titleKeys: [], titleRaw: '', basenames: [], aliasKeys: [], emails: ['alice@example.com'] },
      sourceIds: ['default', 'cal-a', 'other'], types: { types: ['person'], per_source: [] }, emailsOnly: true, limit: 10, ...extra,
    });
    const meta = await read({ includeCopyMeta: true });
    expect(meta.map(r => [`${r.source_id}:${r.slug}`, r.canonical_page, r.redirect_to, r.identity_links])).toEqual([
      ['cal-a:contacts/alice-example', 'default:people/alice-example', null, null],
      ['cal-a:contacts/alice-redirect', null, { slug: 'people/alice-example' }, null],
      ['default:people/alice-example', null, null, [{ canonical: true, entity_id: 'g-alice' }]],
      ['other:people/alice-example', null, null, [{ canonical: false, entity_id: 'g-alice' }]],
    ]);
    const absent = await read({});
    const off = await read({ includeCopyMeta: false });
    for (const row of [...absent, ...off]) {
      for (const key of ['canonical_page', 'redirect_to', 'identity_links']) expect(Object.hasOwn(row, key)).toBe(false);
    }
    expect(off).toEqual(absent);
    return { meta, absent, off };
  });
});

// The member must be served by the Rust store: a typed refusal fails here and in the case.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/exact-identity-copy-meta.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
