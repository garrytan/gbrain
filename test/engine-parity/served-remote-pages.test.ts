/**
 * BrainEngine parity: the page reads a remote caller's operations reach, over the served wire: page counts
 * (countPagesBy), the slug and ref lists (getAllSlugs, listAllPageRefs, livePageIdsAt, slugsEndingIn), the resolvers
 * (resolveSlugs, resolveSlugWithAlias, resolveSlugsByPaths), effective dates (getEffectiveDates), the duplicate checks
 * (findDuplicatePage, findDuplicatePages), the samplers and entity keys (listCorpusSample, listPrefixSampledPages,
 * listEntityKeyRows), the stale-page reads (countStalePagesForExtraction, countStaleFrontmatterKeyPages,
 * listStaleFrontmatterKeyPages), the mention-coverage count (countMentionDueSince) and the people names list
 * (listKnownNames, which the Rust arm still refuses).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) each read, called by a
 *    remote caller with no identity and by the remote member alice-example, answers what PGLite answers in process for the
 *    same caller, with and without the privacy flag where the read takes one. countMentionDueSince runs with the member
 *    claim a remote operation sends (a token grant of both sources the case writes); a call with no member claim names no
 *    grant, so over the served wire it counts nothing.
 *  - Regression: a served answer that differs from the in-process one (a page missing or added, a wrong count, a floor
 *    applied for the wrong caller) fails the harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: pages, extraction, search-reads, private-page-reads, sync-aliases, known-names and
 *    collate-engine-sql call these members on the arm's own engine, countMentionDueSince has no parity case, and no
 *    served case calls them with a remote caller (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Pages are written with typed members (putPage, sealChunks, setPageAliases, addLink, updateSlug,
 *    softDeletePage); the reads run inside withRemoteCaller as the production callers call them. Page ids and times are
 *    per arm, so answers name pages by slug.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { memberClaimOf, withMemberClaim } from '../../src/core/member-claim.ts';
import { MENTION_EXTRACTOR_VERSION } from '../../src/core/mentions/versions.ts';
import { canonicalPeople } from '../../src/core/ops/known-names.ts';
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
/** A row without the per-arm fields (ids, times, generations). */
const PER_ARM = new Set(['id', 'page_id', 'generation', 'created_at', 'updated_at', 'last_retrieved_at']);
const plain = (row: object) => Object.fromEntries(Object.entries(row).filter(([k]) => !PER_ARM.has(k)));
const json = (row: unknown) => JSON.stringify(row);

async function put(engine: BrainEngine, slug: string, body: string, frontmatter: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, sourceId?: string) {
  return engine.putPage(slug, { type: 'note', title: slug, compiled_truth: body, timeline: '', frontmatter, ...extra }, sourceId ? { sourceId } : undefined);
}

/** The ids of `slugs`, read in process before any remote read, so an answer of ids can be named by slug. */
async function idsOf(engine: BrainEngine, slugs: string[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  for (const slug of slugs) {
    const page = await engine.getPage(slug, { includeDeleted: true });
    if (page) out.set(Number(page.id), slug);
  }
  return out;
}

parityTest('a remote caller counts pages and reads slug lists, page refs, live ids, effective dates and slug endings as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'getPage', 'softDeletePage', 'countPagesBy', 'getAllSlugs',
    'listAllPageRefs', 'livePageIdsAt', 'getEffectiveDates', 'slugsEndingIn'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'second');
  await put(engine, 'notes/second-open', 'Open in second.', {}, {}, 'second');
  await put(engine, 'people/jane-doe', 'Jane Doe twin in second.', {}, {}, 'second');
  await put(engine, 'notes/gone', 'Gone.');
  await engine.softDeletePage('notes/gone');
  const named = await idsOf(engine, ['people/jane-doe', 'people/jane-zqprivmark', 'people/jane-zqreadersmark', 'companies/acme', 'notes/gone']);
  const refs = ['people/jane-doe', 'people/jane-zqprivmark', 'people/jane-zqreadersmark', 'notes/gone', 'notes/none']
    .map(slug => ({ slug, source_id: 'default' })).concat([{ slug: 'people/jane-doe', source_id: 'second' }]);
  const read = async (as: As) => {
    const counts = async (query: Parameters<BrainEngine['countPagesBy']>[0], group = false) => {
      const c = await as(() => engine.countPagesBy(query, group ? (types) => types.map(t => (t === 'person' ? 'people' : 'other')) : undefined));
      return { ...c, bySourceType: sorted(c.bySourceType, json) };
    };
    return {
      counts: {
        all: await counts({}),
        grouped: await counts({}, true),
        second: await counts({ sourceId: 'second' }),
        federated: await counts({ sourceIds: ['default', 'second'] }),
        // The read policy a remote caller's page counts carry (ops/stats-by.ts): the privacy floor, then the trust floor.
        privacy: await counts({ untrusted: { excludePrivate: true } as never }),
        floor: await counts({ untrusted: { excludePrivate: true, minTrust: 'agent_written', suppressFlagged: true } as never }),
      },
      slugs: {
        all: sorted(await as(() => engine.getAllSlugs())),
        second: sorted(await as(() => engine.getAllSlugs({ sourceId: 'second' }))),
      },
      refs: sorted((await as(() => engine.listAllPageRefs())).map(r => `${r.source_id}:${r.slug}`)),
      live: sorted((await as(() => engine.livePageIdsAt(refs))).map(id => named.get(Number(id)) ?? `other:${id}`)),
      dates: {
        all: sorted([...(await as(() => engine.getEffectiveDates(refs))).keys()]),
        privacy: sorted([...(await as(() => engine.getEffectiveDates(refs, { excludePrivate: true }))).keys()]),
        scoped: sorted([...(await as(() => engine.getEffectiveDates(refs, { sourceId: 'second', excludePrivate: true }))).keys()]),
      },
      endings: {
        jane: sorted(await as(() => engine.slugsEndingIn('default', 'zqprivmark'))),
        doe: sorted(await as(() => engine.slugsEndingIn('second', 'jane-doe'))),
        gone: await as(() => engine.slugsEndingIn('default', 'gone')),
      },
    };
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  expect(answer.world.slugs.second).toEqual(['notes/second-open', 'people/jane-doe']);
  expect(answer.world.refs).toContain('second:people/jane-doe');
  expect(answer.world.endings.gone).toEqual([]);
  return answer;
});

parityTest('a remote caller resolves slugs, renamed slugs, source paths and duplicate pages as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'getPage', 'updateSlug', 'resolveSlugs',
    'resolveSlugWithAlias', 'resolveSlugsByPaths', 'findDuplicatePage', 'findDuplicatePages'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'second');
  await put(engine, 'notes/old-open', 'Renamed open note.');
  await engine.updateSlug('notes/old-open', 'notes/new-open');
  await put(engine, 'notes/old-zqprivmark', 'Renamed private note. zqprivmark.', { visibility: 'private' });
  await engine.updateSlug('notes/old-zqprivmark', 'notes/new-zqprivmark');
  await put(engine, 'notes/pathed', 'Pathed open note.', {}, { source_path: 'Notes/Pathed.md' });
  await put(engine, 'notes/pathed-zqprivmark', 'Pathed private note. zqprivmark.', { visibility: 'private' }, { source_path: 'Notes/Pathed Private.md' });
  await put(engine, 'notes/fm-open', 'Frontmatter id open.', { id: 'fm-open' });
  await put(engine, 'notes/fm-zqprivmark', 'Frontmatter id private. zqprivmark.', { id: 'fm-private', visibility: 'private' });
  await put(engine, 'notes/fm-second', 'Frontmatter id second.', { id: 'fm-open' }, {}, 'second');
  const hash = async (slug: string) => (await engine.getPage(slug))!.content_hash!;
  const hashes = { doe: await hash('people/jane-doe'), priv: await hash('people/jane-zqprivmark'), readers: await hash('people/jane-zqreadersmark') };
  const read = async (as: As) => {
    const dup = async (sourceId: string, opts: { hash: string; frontmatterId?: string | null; excludeSlug?: string }) =>
      (await as(() => engine.findDuplicatePage!(sourceId, opts)))?.slug ?? null;
    return {
      resolve: {
        jane: sorted(await as(() => engine.resolveSlugs('people/jane'))),
        janePrivacy: sorted(await as(() => engine.resolveSlugs('people/jane', { excludePrivate: true }))),
        exact: await as(() => engine.resolveSlugs('people/jane-zqprivmark')),
        second: sorted(await as(() => engine.resolveSlugs('notes/fm', { sourceId: 'second' }))),
      },
      alias: {
        open: await as(() => engine.resolveSlugWithAlias('notes/old-open', 'default')),
        priv: await as(() => engine.resolveSlugWithAlias('notes/old-zqprivmark', 'default')),
        privPrivacy: await as(() => engine.resolveSlugWithAlias('notes/old-zqprivmark', 'default', { excludePrivate: true })),
        federated: await as(() => engine.resolveSlugWithAlias('notes/old-open', ['second', 'default'])),
        unknown: await as(() => engine.resolveSlugWithAlias('notes/old-none', 'default')),
      },
      paths: sorted([...(await as(() => engine.resolveSlugsByPaths(['Notes/Pathed.md', 'Notes/Pathed Private.md', 'Notes/None.md'], { sourceId: 'default' })))], json),
      pathsSecond: [...(await as(() => engine.resolveSlugsByPaths(['Notes/Pathed.md'], { sourceId: 'second' })))],
      duplicate: {
        doe: await dup('default', { hash: hashes.doe }),
        priv: await dup('default', { hash: hashes.priv }),
        readers: await dup('default', { hash: hashes.readers }),
        excluded: await dup('default', { hash: hashes.doe, excludeSlug: 'people/jane-doe' }),
        fmOpen: await dup('default', { hash: 'none', frontmatterId: 'fm-open' }),
        fmPrivate: await dup('default', { hash: 'none', frontmatterId: 'fm-private' }),
        fmSecond: await dup('second', { hash: 'none', frontmatterId: 'fm-open' }),
      },
      duplicates: (await as(() => engine.findDuplicatePages!('default', [
        { hash: hashes.doe }, { hash: hashes.priv }, { hash: 'none', frontmatterId: 'fm-private' }, { hash: 'none' },
        { hash: hashes.readers, excludeSlug: 'people/jane-zqreadersmark' },
      ]))).map(r => r?.slug ?? null),
      noDuplicates: await as(() => engine.findDuplicatePages!('default', [])),
    };
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  expect(answer.world.alias.open).toBe('notes/new-open');
  expect(answer.world.paths).toContainEqual(['Notes/Pathed.md', 'notes/pathed']);
  expect(answer.world.duplicate.fmSecond).toBe('notes/fm-second');
  return answer;
});

parityTest('a remote caller samples pages, reads entity keys and counts stale pages as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'softDeletePage', 'listCorpusSample', 'listPrefixSampledPages',
    'listEntityKeyRows', 'countStalePagesForExtraction', 'countStaleFrontmatterKeyPages', 'listStaleFrontmatterKeyPages', 'countMentionDueSince'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'second');
  await engine.putPage('people/mail-open', { type: 'person', title: 'Mail Open', compiled_truth: 'Mail.', timeline: '', frontmatter: { email: 'open@example.com' } });
  await engine.putPage('people/mail-zqprivmark', { type: 'person', title: 'Mail Private', compiled_truth: 'zqprivmark.', timeline: '',
    frontmatter: { email: 'priv@example.com', visibility: 'private' } });
  await engine.putPage('people/mail-zqreadersmark', { type: 'person', title: 'Mail Readers', compiled_truth: 'zqreadersmark.', timeline: '',
    frontmatter: { email: 'readers@example.com', readable_by: ['alice-example'] } });
  // Parser-reserved keys (type, tags, title, slug) left in stored frontmatter, open and private, in two sources.
  await put(engine, 'notes/stale-open', 'Stale open.', { type: 'person', mood: 'calm' });
  await put(engine, 'notes/stale-zqprivmark', 'Stale private. zqprivmark.', { tags: ['x'], visibility: 'private' });
  await put(engine, 'notes/stale-second', 'Stale second.', { slug: 's' }, {}, 'second');
  await put(engine, 'notes/gone', 'Gone.', { title: 'T' });
  await engine.softDeletePage('notes/gone');
  const keys = { types: ['company', 'person'], keys: ['email'] };
  // As mentions/coverage.ts calls it for a remote caller: privacy on, from no bound or from a bound after every write.
  const due = (sourceId: string, since = '-infinity') => engine.countMentionDueSince(sourceId, since, MENTION_EXTRACTOR_VERSION, { excludePrivate: true });
  const read = async (as: As, claimed: As) => ({
    corpus: sorted((await as(() => engine.listCorpusSample({ n: 100, seed: 7 }))).map(r => r.slug)),
    corpusScoped: sorted((await as(() => engine.listCorpusSample({ n: 100, seed: 7, excludeSlugs: ['companies/acme'], sourceIds: ['second'] }))).map(r => r.slug)),
    prefixed: sorted((await as(() => engine.listPrefixSampledPages({ prefixes: ['companies', 'people'] }))).map(plain), json),
    prefixedScoped: sorted((await as(() => engine.listPrefixSampledPages({ prefixes: ['notes'], excludeSlugs: ['notes/zed-open-note'], sourceId: 'default' })))
      .map(plain), json),
    entities: (await as(() => engine.listEntityKeyRows({ ...keys, limit: 50 }))).map(plain),
    entitiesAfter: (await as(() => engine.listEntityKeyRows({ ...keys, after: { source_id: 'default', slug: 'people/mail-open' }, limit: 50 }))).map(plain),
    entitiesMembers: (await as(() => engine.listEntityKeyRows({ ...keys, limit: 50,
      members: [{ source_id: 'default', slug: 'people/mail-zqprivmark' }, { source_id: 'default', slug: 'people/none' }] }))).map(r => r.slug),
    staleExtraction: {
      all: await as(() => engine.countStalePagesForExtraction()),
      second: await as(() => engine.countStalePagesForExtraction({ sourceId: 'second' })),
      held: await as(() => engine.countStalePagesForExtraction({ held: 'only' })),
    },
    staleKeys: await as(() => engine.countStaleFrontmatterKeyPages({ sourceIds: ['default', 'second', 'absent'] })),
    staleKeysNone: await as(() => engine.countStaleFrontmatterKeyPages({ sourceIds: [] })),
    staleKeyPages: (await as(() => engine.listStaleFrontmatterKeyPages({ sourceId: 'default', afterId: 0, limit: 10 }))).map(r => ({ slug: r.slug, keys: r.keys })),
    mentionDue: {
      default: await claimed(() => due('default')),
      second: await claimed(() => due('second')),
      absent: await claimed(() => due('absent')),
      future: await claimed(() => due('default', '2999-01-01T00:00:00Z')),
    },
  });
  const answer = { world: await read(asWorld, granted(asWorld, 'client-world')), alice: await read(asAlice, granted(asAlice, 'client-alice')) };
  expect(answer.world.corpusScoped).toEqual(['notes/stale-second']);
  expect(answer.world.mentionDue.default).toBeGreaterThan(0);
  expect(answer.world.mentionDue.future).toBe(0);
  // A call with no member claim names no grant, so the served check counts nothing.
  if (rustServedRequested() && backend === 'rust') expect(await asWorld(() => due('default'))).toBe(0);
  expect(answer.world.staleKeyPages.map(r => r.slug)).toContain('notes/stale-open');
  return answer;
});

// The Rust store holds listKnownNames as raw_sql, so the Rust arm (embedded and served) stops this case on the typed
// refusal (internal/docs/research/served-remote-proof-overrides.tsv, held); PGLite and Postgres still compare it.
parityTest('a remote caller reads the known people names list as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'listKnownNames'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'second');
  await engine.putPage('people/bob-second', { type: 'person', title: 'Bob Second', compiled_truth: 'Bob.', timeline: '', frontmatter: { twitter: 'bob_second' } },
    { sourceId: 'second' });
  // As ops/known-names.ts calls it: the person type, the remote page policy, one or both sources.
  const names = async (as: As, sourceIds: string[]) => canonicalPeople(await as(() => engine.listKnownNames({ sourceIds, types: { types: ['person'], per_source: [] },
    policy: { excludePrivate: true } as never }))).map(p => [p.source_id, p.slug, p.former ?? false, p.names.map(n => `${n.kind}:${n.text}`)]);
  const read = async (as: As) => ({ default: await names(as, ['default']), both: await names(as, ['default', 'second']) });
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  expect(answer.world.default.map(r => r[1])).toContain('people/jane-doe');
  expect(answer.world.default.map(r => r[1])).not.toContain('people/jane-zqprivmark');
  expect(answer.world.both.map(r => r[1])).toContain('people/bob-second');
  return answer;
});
