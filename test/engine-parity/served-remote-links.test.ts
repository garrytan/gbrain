/**
 * BrainEngine parity: the link reads a remote caller's operations reach, over the served wire: the provenance tags and
 * their counts (listLinkSources), which pages link to a set of pages (pagesLinkingTo), which page supersedes each page
 * (supersedingPageSlugs), the sources that hold a referrer target (listReferrerTargetSources) and the observed types of
 * a target's referrers (readReferrerTypes).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) each read, called by a
 *    remote caller with no identity and by the remote member alice-example (each with a token grant of both sources the case
 *    writes), answers what PGLite answers in process for the same caller, with and without the privacy flag where the read
 *    takes one. A call with no member claim names no grant: over the served wire it finds no referrer target source and
 *    no referrer type.
 *  - Regression: a served answer that differs from the in-process one (a link or source missing or added, a wrong count,
 *    a floor applied for the wrong caller) fails the harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: links, search-reads, trust-reads and collate-engine-sql call these members on the
 *    arm's own engine; listReferrerTargetSources has no parity case; referrer-reads calls readReferrerTypes on the arm's
 *    own engine; and no served case calls them with a remote caller
 *    (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Pages and links are written with typed members (putPage, sealChunks, addLink, softDeletePage); the reads
 *    run inside withRemoteCaller as the production callers call them. Page ids are per arm, so answers name pages by slug.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { memberClaimOf, withMemberClaim } from '../../src/core/member-claim.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { seedEntityBrain } from '../helpers/served-remote-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms, sorted } from './harness.ts';
import { rustServedRequested } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;
/**
 * The caller with the member claim a remote operation sends (operation-load.ts memberClaimOf): a credential whose token grant
 * (auth.allowedSources) names both sources the case writes, acting in `default`.
 */
const granted = (as: As, clientId: string): As => {
  const claim = memberClaimOf({ auth: { clientId, allowedSources: ['default', 'second'] }, sourceId: 'default' });
  return fn => as(() => withMemberClaim(claim, fn));
};

parityTest('a remote caller reads link sources, linking pages, superseding pages and referrer target sources as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'getPage', 'softDeletePage', 'listLinkSources', 'pagesLinkingTo',
    'supersedingPageSlugs', 'listReferrerTargetSources', 'readReferrerTypes'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'second');
  const note = (slug: string, frontmatter: Record<string, unknown> = {}, sourceId?: string) =>
    engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug} body.`, timeline: '', frontmatter }, sourceId ? { sourceId } : undefined);
  await note('notes/old-a');
  await note('notes/old-b');
  await note('notes/old-c');
  await note('notes/new-open');
  await note('notes/new-zqprivmark', { visibility: 'private' });
  await note('notes/new-zqreadersmark', { readable_by: ['alice-example'] });
  await note('companies/acme', {}, 'second');
  await note('companies/gone');
  await engine.softDeletePage('companies/gone');
  await engine.addLink('notes/new-open', 'notes/old-a', 'replaces', 'supersedes', 'frontmatter');
  await engine.addLink('notes/new-zqprivmark', 'notes/old-b', 'replaces', 'supersedes', 'frontmatter');
  await engine.addLink('notes/new-zqreadersmark', 'notes/old-c', 'replaces', 'supersedes', 'manual');
  await engine.addLink('notes/new-open', 'companies/acme', 'cites', 'mentions', 'markdown', undefined, undefined, { toSourceId: 'second' });
  const slugs = ['people/jane-doe', 'people/jane-zqprivmark', 'people/jane-zqreadersmark', 'meetings/2026-01-01-acme', 'meetings/2026-01-02-zqprivmark',
    'companies/acme', 'companies/globex-inc-2', 'notes/old-a', 'notes/old-b', 'notes/old-c', 'notes/new-open', 'notes/new-zqprivmark', 'notes/new-zqreadersmark'];
  const ids = new Map<string, number>();
  for (const slug of slugs) ids.set(slug, Number((await engine.getPage(slug))!.id));
  const slugOf = new Map([...ids].map(([slug, id]) => [id, slug]));
  const name = (list: number[]) => sorted(list.map(id => slugOf.get(Number(id)) ?? `other:${id}`));
  const all = [...ids.values()];
  // As mentions/referrers.ts referrerTypes calls it: the target's pages, the referrer sources, the pack's alias pairs, privacy on.
  const referrerTypes = async (as: As, target: { sources: string[]; slugs: string[] }, referrerSources: string[], pairs = { stored: [] as string[], canonical: [] as string[] }) =>
    sorted((await as(() => engine.readReferrerTypes(target, { referrerSources, storedTypes: pairs.stored, canonicalTypes: pairs.canonical, excludePrivate: true })))
      .map(r => `${r.canonical_type}|${r.type ?? ''}`));
  const superseded = (m: Map<number, string>) => sorted([...m].map(([id, by]) => `${slugOf.get(Number(id)) ?? id}<${by}`));
  const read = async (as: As) => ({
    sources: sorted(await as(() => engine.listLinkSources()), r => String(r.link_source)),
    sourcesSecond: await as(() => engine.listLinkSources({ sourceId: 'second' })),
    sourcesFederated: sorted(await as(() => engine.listLinkSources({ sourceIds: ['default', 'second'] })), r => String(r.link_source)),
    linking: {
      acme: name(await as(() => engine.pagesLinkingTo(all, [ids.get('companies/acme')!]))),
      jane: name(await as(() => engine.pagesLinkingTo(all, [ids.get('people/jane-doe')!]))),
      none: await as(() => engine.pagesLinkingTo([], [ids.get('companies/acme')!])),
    },
    superseding: {
      off: superseded(await as(() => engine.supersedingPageSlugs(all, {}))),
      on: superseded(await as(() => engine.supersedingPageSlugs(all, { excludePrivate: true }))),
      scoped: superseded(await as(() => engine.supersedingPageSlugs(all, { sourceIds: ['default'], excludePrivate: true }))),
      plain: superseded(await as(() => engine.supersedingPageSlugs(all))),
    },
    targets: {
      acme: sorted(await as(() => engine.listReferrerTargetSources('companies/acme', ['default', 'second', 'absent']))),
      priv: await as(() => engine.listReferrerTargetSources('people/jane-zqprivmark', ['default', 'second'])),
      readers: await as(() => engine.listReferrerTargetSources('people/jane-zqreadersmark', ['default'])),
      gone: await as(() => engine.listReferrerTargetSources('companies/gone', ['default'])),
      none: await as(() => engine.listReferrerTargetSources('companies/acme', [])),
    },
    referrerTypes: {
      acme: await referrerTypes(as, { sources: ['default'], slugs: ['companies/acme'] }, ['default', 'second']),
      aliased: await referrerTypes(as, { sources: ['default'], slugs: ['companies/acme'] }, ['default'], { stored: ['meeting'], canonical: ['event'] }),
      both: await referrerTypes(as, { sources: ['default', 'second'], slugs: ['companies/acme', 'companies/acme'] }, ['default', 'second']),
      jane: await referrerTypes(as, { sources: ['default'], slugs: ['people/jane-doe'] }, ['default']),
      absentTarget: await referrerTypes(as, { sources: ['absent'], slugs: ['companies/acme'] }, ['default']),
      absentReferrers: await referrerTypes(as, { sources: ['default'], slugs: ['companies/acme'] }, ['absent']),
    },
  });
  const answer = { world: await read(granted(asWorld, 'client-world')), alice: await read(granted(asAlice, 'client-alice')) };
  expect(answer.world.targets.acme).toEqual(['default', 'second']);
  if (rustServedRequested()) {
    // A named difference (internal/docs/research/served-remote-proof-overrides.tsv, privacy floor): the served check keeps only the
    // sources whose target page the caller may read, so the private target is in no list and the readers-only target only in
    // alice-example's; in process the member is not caller-scoped and lists them. Every other field is compared as is.
    const served = backend === 'rust';
    const unreadable = { world: ['priv', 'readers'], alice: ['priv'] } as const;
    for (const who of ['world', 'alice'] as const) {
      for (const k of unreadable[who]) {
        expect({ who, k, sources: answer[who].targets[k] }).toEqual({ who, k, sources: served ? [] : ['default'] });
        answer[who].targets[k] = [];
      }
    }
    // A call with no member claim names no grant, so the served check finds no granted source that holds the target.
    if (served) {
      expect(await asWorld(() => engine.listReferrerTargetSources('companies/acme', ['default', 'second']))).toEqual([]);
      expect(await referrerTypes(asWorld, { sources: ['default'], slugs: ['companies/acme'] }, ['default'])).toEqual([]);
    }
  }
  expect(answer.world.referrerTypes.acme).toContain('meeting|meeting');
  expect(answer.world.referrerTypes.aliased).toContain('event|meeting');
  expect(answer.world.referrerTypes.absentTarget).toEqual([]);
  expect(answer.world.superseding.off).toContain('notes/old-a<notes/new-open');
  expect(answer.world.superseding.on).not.toContain('notes/old-b<notes/new-zqprivmark');
  return answer;
});
