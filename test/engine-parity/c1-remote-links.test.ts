/**
 * LINKS-A step 2: the remote links effect's four edge members on every arm (store-members/remote-links.ts). The owned
 * edges a producer reads and deletes, the live link targets a writer may read under its gathered policy, and the
 * transaction limits, compared across PGLite, Postgres and Rust. The writer policy forms the store does not model
 * refuse `engine_capability_missing` before any store read.
 */
import { describe, expect, test } from 'bun:test';
import type { WriterReadPolicy } from '../../src/core/engine-sql/remote-links.ts';
import { parityArms, createSource, restrictFolder, rustArmTally, sorted } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import * as remoteLinks from '../../src/core/rust-engine/store-members/remote-links.ts';
import { extractPageLinks, makeResolver } from '../../src/core/link-extraction.ts';
import { sourceBasenameIndex } from '../../src/core/persistence/links-preparation.ts';
import { REMOTE_MENTION_LINK_SOURCE } from '../../src/core/persistence/effect-model.ts';

const { parityTest } = parityArms(testBackends());
const note = (title: string, frontmatter: Record<string, unknown> = {}) =>
  ({ type: 'note' as const, title, compiled_truth: `${title} body.`, timeline: '', frontmatter });
const policy = (identity: string[], over: Partial<WriterReadPolicy> = {}): WriterReadPolicy =>
  ({ identities: [identity], satisfiedRuleIds: [], folderCoverage: [], owner: false, labelledOnly: false, ...over });
const bySlug = (rows: { slug: string; readable: boolean; visible: boolean }[]) => sorted(rows, r => r.slug);
/** A refusal as a value: the case passes on an arm that stops, and the stop is compared. */
async function outcome<T>(run: () => Promise<T>): Promise<T | { code: string; message: string }> {
  try { return await run(); } catch (error) {
    const e = error as { code?: string; message?: string };
    return { code: String(e.code), message: String(e.message) };
  }
}

parityTest('owned links: a producer reads its edges from a page and deletes only the named ones it owns', { methods: ['readOwnedLinks', 'deleteOwnedLinks'] }, async (e) => {
  const origin = await e.putPage('links/origin', note('Origin'));
  const t1 = await e.putPage('links/t1', note('T1'));
  for (const slug of ['links/t1', 'links/t2', 'links/t3']) {
    if (slug !== 'links/t1') await e.putPage(slug, note(slug));
    await e.addLink('links/origin', slug, 'owned edge', 'mentions', 'frontmatter', 'links/origin', 'related');
  }
  await e.addLink('links/origin', 'links/t1', 'other producer', 'cites', 'manual');
  const owned = await e.readOwnedLinks('frontmatter', origin.id);
  const idOf = (slug: string) => owned.find(l => l.slug === slug)!.id;
  const result = {
    owned: sorted(owned.map(l => l.slug)),
    idsAreNumbers: owned.every(l => typeof l.id === 'number' && Number.isSafeInteger(l.id)),
    stringOrigin: sorted((await e.readOwnedLinks('frontmatter', String(origin.id))).map(l => l.slug)),
    fromTarget: await e.readOwnedLinks('frontmatter', t1.id),
    otherProducer: await e.readOwnedLinks('nobody', origin.id),
    empty: await e.deleteOwnedLinks(origin.id, 'frontmatter', []),
    wrongProducer: await e.deleteOwnedLinks(origin.id, 'nobody', [idOf('links/t1')]),
    wrongOrigin: await e.deleteOwnedLinks(t1.id, 'frontmatter', [idOf('links/t1')]),
    deleted: await e.deleteOwnedLinks(origin.id, 'frontmatter', [idOf('links/t1'), String(idOf('links/t2'))]),
    again: await e.deleteOwnedLinks(origin.id, 'frontmatter', [idOf('links/t1')]),
    left: (await e.readOwnedLinks('frontmatter', origin.id)).map(l => l.slug),
    manualKept: (await e.getLinks('links/origin')).filter(l => l.link_source === 'manual').map(l => l.to_slug),
  };
  expect(result).toMatchObject({ owned: ['links/t1', 'links/t2', 'links/t3'], idsAreNumbers: true, fromTarget: [], otherProducer: [], empty: 0,
    wrongProducer: 0, wrongOrigin: 0, deleted: 2, again: 0, left: ['links/t3'], manualKept: ['links/t1'] });
  return result;
});

/**
 * A malformed or out-of-range id refuses on every arm with the Postgres code and message: the link ids are elements of
 * a `bigint[]` parameter, and the origin page id is an INTEGER parameter (`links.origin_page_id` is INTEGER), so its
 * type word and range are integer's on every arm (PARITY M-c).
 */
parityTest('owned links: a non-bigint link or non-integer page id refuses with the Postgres code and message', { methods: ['readOwnedLinks', 'deleteOwnedLinks'] }, async (e) => {
  const origin = await e.putPage('links/origin', note('Origin'));
  const result = {
    badLink: await outcome(() => e.deleteOwnedLinks(origin.id, 'frontmatter', ['x1'])),
    badOrigin: await outcome(() => e.readOwnedLinks('frontmatter', 'nope')),
    wideOrigin: await outcome(() => e.readOwnedLinks('frontmatter', '2147483648')),
    wideDeleteOrigin: await outcome(() => e.deleteOwnedLinks('2147483648', 'frontmatter', ['1'])),
    signedOrigin: await outcome(async () => (await e.readOwnedLinks('frontmatter', ` +${origin.id} `)).length),
  };
  expect(result).toEqual({
    badLink: { code: '22P02', message: 'invalid input syntax for type bigint: "x1"' },
    badOrigin: { code: '22P02', message: 'invalid input syntax for type integer: "nope"' },
    wideOrigin: { code: '22003', message: 'value "2147483648" is out of range for type integer' },
    wideDeleteOrigin: { code: '22003', message: 'value "2147483648" is out of range for type integer' },
    signedOrigin: 0,
  });
  return result;
});

parityTest('link targets: live pages of the source among the slugs, readable and visible as the writer policy and privacy part say', { methods: ['readLinkTargetPages'] }, async (e, backend) => {
  await createSource(e, backend, 'other');
  await restrictFolder(e, backend, 'default', 'ruled/', 'rule');
  await e.putPage('targets/open', note('Open'));
  await e.putPage('targets/m1', note('M1 only', { readable_by: ['member:m1'] }));
  await e.putPage('targets/private', note('Private', { visibility: 'private' }));
  await e.putPage('targets/gone', note('Gone'));
  await e.softDeletePage('targets/gone', { sourceId: 'default' });
  await e.putPage('ruled/page', note('Ruled'));
  await e.putPage('covered/page', note('Covered'));
  await e.putPage('targets/open', note('Elsewhere'), { sourceId: 'other' });
  const slugs = ['targets/open', 'targets/m1', 'targets/private', 'targets/gone', 'targets/missing', 'ruled/page', 'covered/page', 'targets/open'];
  const read = async (p: WriterReadPolicy | null, source = 'default') => outcome(async () => bySlug(await e.readLinkTargetPages(source, slugs, p)));
  const result = {
    trusted: await read(null),
    emptySlugs: await e.readLinkTargetPages('default', [], policy(['member:m1'])),
    otherSource: await read(null, 'other'),
    m1: await read(policy(['member:m1'])),
    m2: await read(policy(['member:m2', 'group:eng'])),
    nobody: await read(policy([])),
    ruleHolder: await read(policy(['member:parity'], { satisfiedRuleIds: ['default:parity-rule'] })),
    covered: await read(policy(['member:m1'], { folderCoverage: [{ source_id: 'default', prefix: 'covered/' }] })),
    owner: await read(policy(['member:owner'], { owner: true })),
  };
  expect(result.trusted).toEqual([
    { slug: 'covered/page', readable: true, visible: true }, { slug: 'ruled/page', readable: true, visible: true },
    { slug: 'targets/m1', readable: true, visible: true }, { slug: 'targets/open', readable: true, visible: true },
    { slug: 'targets/private', readable: true, visible: false },
  ]);
  const readable = (rows: unknown) => Object.fromEntries((rows as { slug: string; readable: boolean }[]).map(r => [r.slug, r.readable]));
  expect(readable(result.m1)).toEqual({ 'covered/page': true, 'ruled/page': false, 'targets/m1': true, 'targets/open': true, 'targets/private': true });
  expect(readable(result.m2)).toMatchObject({ 'targets/m1': false, 'ruled/page': false, 'targets/open': true });
  expect(readable(result.ruleHolder)).toMatchObject({ 'ruled/page': true, 'targets/m1': false });
  expect(readable(result.covered)).toMatchObject({ 'covered/page': false, 'targets/m1': true });
  expect(readable(result.owner)).toMatchObject({ 'targets/m1': false, 'targets/open': true });
  return result;
});

/**
 * The positive path a remote links effect takes, member by member (effect-links.ts mentionTargets, writableTargets and
 * the reconcile): the live resolver (with the served basename index) turns a page's wikilinks into targets, the target
 * read applies the writer's member policy and the privacy part, the producer's edges are written, and a rewrite that
 * drops mentions deletes only the obsolete edges it owns. Every arm must give the same targets, flags and edges.
 */
parityTest('remote mention links: resolve, read targets under the writer policy, write and reconcile the producer edges', { methods: ['readLinkTargetPages', 'readOwnedLinks', 'deleteOwnedLinks', 'setEffectTransactionLimits'] }, async (e, backend) => {
  await createSource(e, backend, 'other');
  for (const slug of ['people/alice-example', 'companies/acme-example', 'projects/struktura']) await e.putPage(slug, note(slug));
  await e.putPage('people/secret-example', note('Secret', { visibility: 'private' }));
  await e.putPage('people/m2-example', note('M2 only', { readable_by: ['member:m2'] }));
  await e.putPage('people/bob-example', note('Bob'), { sourceId: 'other' });
  const content = 'Met [[people/alice-example]] at [[companies/acme-example]]. See [[struktura]] and [[work/struktura]].\n' +
    'Also [[people/secret-example]], [[people/m2-example]], [[people/ghost-example]] and [[other:people/bob-example]].\n';
  const origin = await e.putPage('notes/remote', note('Remote', {}));
  const resolver = makeResolver(e, { mode: 'live', sourceId: 'default', basenameIndex: () => sourceBasenameIndex(e, 'default') });
  const { candidates } = await extractPageLinks('notes/remote', content, {}, 'note', resolver, { skipFrontmatter: true, pack: null, globalBasename: true });
  const resolved = sorted(candidates.filter(c => !c.fromSlug).map(c => `${c.targetSourceId ?? 'default'}:${c.targetSlug}`), s => s);
  const targets = [...new Set(candidates.filter(c => !c.fromSlug && (c.targetSourceId ?? 'default') === 'default').map(c => c.targetSlug))];
  const pages = bySlug(await e.readLinkTargetPages('default', targets, policy(['member:m1'])));
  const wanted = pages.filter(p => p.readable && p.visible).map(p => p.slug);
  const edges = (slugs: string[]) => slugs.map(to_slug => ({ from_slug: 'notes/remote', to_slug, from_source_id: 'default', to_source_id: 'default',
    link_type: 'mentions', context: 'remote', link_source: REMOTE_MENTION_LINK_SOURCE, link_kind: 'plain' as const, origin_slug: 'notes/remote', origin_source_id: 'default' }));
  const added = await e.transaction(async tx => { await tx.setEffectTransactionLimits(); return tx.addLinksBatch(edges(wanted)); });
  await e.addLink('notes/remote', 'people/alice-example', 'hand-made', 'works_at', 'manual');
  const owned = await e.readOwnedLinks(REMOTE_MENTION_LINK_SOURCE, origin.id);
  const removed = await e.transaction(async tx => {
    await tx.setEffectTransactionLimits();
    const obsolete = (await tx.readOwnedLinks(REMOTE_MENTION_LINK_SOURCE, origin.id)).filter(l => l.slug !== 'companies/acme-example').map(l => l.id);
    return tx.deleteOwnedLinks(origin.id, REMOTE_MENTION_LINK_SOURCE, obsolete);
  });
  const result = {
    resolved, pages, wanted, added,
    owned: sorted(owned.map(l => l.slug), s => s),
    removed,
    left: (await e.readOwnedLinks(REMOTE_MENTION_LINK_SOURCE, origin.id)).map(l => l.slug),
    manualKept: (await e.getLinks('notes/remote')).filter(l => l.link_source === 'manual').map(l => l.to_slug),
  };
  // The basename index resolves a bare name to the one page with that tail; the member policy hides m2's page from m1
  // (readable false: it is skipped as missing), the privacy part flags the private page (visible false: not_visible).
  expect(result).toEqual({
    resolved: ['default:companies/acme-example', 'default:people/alice-example', 'default:people/ghost-example', 'default:people/m2-example',
      'default:people/secret-example', 'default:projects/struktura', 'default:struktura', 'default:work/struktura', 'other:people/bob-example'],
    pages: [{ slug: 'companies/acme-example', readable: true, visible: true }, { slug: 'people/alice-example', readable: true, visible: true },
      { slug: 'people/m2-example', readable: false, visible: true }, { slug: 'people/secret-example', readable: true, visible: false },
      { slug: 'projects/struktura', readable: true, visible: true }],
    wanted: ['companies/acme-example', 'people/alice-example', 'projects/struktura'], added: 3,
    owned: ['companies/acme-example', 'people/alice-example', 'projects/struktura'], removed: 2,
    left: ['companies/acme-example'], manualKept: ['people/alice-example'],
  });
  return result;
});

parityTest('effect transaction limits: the member completes inside a transaction', { methods: ['setEffectTransactionLimits'] }, async (e) => {
  return e.transaction(async tx => { await tx.setEffectTransactionLimits(); return 'set'; });
});

describe('the Rust writer policy translation', () => {
  /** A store handle that records every method a member reads; a seed id makes it a seeded copy. */
  const fakeBrain = (seedId: string | null, calls: string[]) => new Proxy({}, {
    get: (_t, prop) => typeof prop !== 'string' || prop === 'then' ? undefined : async () => {
      calls.push(prop);
      if (prop === 'storedSeedId') return seedId;
      if (prop === 'ownerOnlyMarkState') return null;
      return [];
    },
  }) as never;
  const untranslatable: [string, WriterReadPolicy][] = [
    ['labelled-only', policy(['member:m1'], { labelledOnly: true })],
    ['several identities', { ...policy(['member:m1']), identities: [['member:m1'], ['member:m2']] }],
    ['no identity list', { ...policy([]), identities: [] }],
    ['an invalid identity entry', policy(['member:m1', "bad'quote"])],
    ['an invalid rule id', policy(['member:m1'], { satisfiedRuleIds: ['no-source-part'] })],
    ['an empty identity with rules', policy([], { satisfiedRuleIds: ['default:r1'] })],
    ['an empty identity as owner', policy([], { owner: true })],
  ];
  for (const [name, p] of untranslatable) {
    test(`${name} refuses engine_capability_missing before any store read`, async () => {
      const calls: string[] = [];
      const answer = await outcome(() => remoteLinks.readLinkTargetPages(fakeBrain(null, calls), 'default', ['a/b'], p));
      expect(answer).toMatchObject({ code: 'engine_capability_missing' });
      expect((answer as { message: string }).message).toContain('readLinkTargetPages');
      expect(calls).toEqual([]);
    });
  }
  test('a seeded copy refuses folder_rules_unseeded before the target read', async () => {
    const calls: string[] = [];
    const answer = await outcome(() => remoteLinks.readLinkTargetPages(fakeBrain('seed-1', calls), 'default', ['a/b'], policy(['member:m1'])));
    expect(answer).toMatchObject({ code: 'engine_capability_missing' });
    expect(calls).toEqual(['storedSeedId']);
  });
  test('the policy sent to the store: closed owner-only for a member, off for the owner, the caller record form', async () => {
    const sent: unknown[] = [];
    const brain = new Proxy({}, {
      get: (_t, prop) => typeof prop !== 'string' || prop === 'then' ? undefined : async (...args: unknown[]) => {
        if (prop === 'storedSeedId') return null;
        if (prop === 'readLinkTargetPages') { sent.push({ policy: args[2], honorAliases: args[3] }); return []; }
        return null;
      },
    }) as never;
    await remoteLinks.readLinkTargetPages(brain, 'default', ['a/b'], null);
    await remoteLinks.readLinkTargetPages(brain, 'default', ['a/b'], policy(['member:m1'], { satisfiedRuleIds: ['default:r1'], folderCoverage: [{ source_id: 'default', prefix: 'x/' }] }));
    await remoteLinks.readLinkTargetPages(brain, 'default', ['a/b'], policy(['member:owner'], { owner: true }));
    expect(sent).toEqual([
      { policy: null, honorAliases: true },
      { policy: { honorAliases: false, entityPrivacy: false, ownerOnly: 'closed', identity: ['member:m1'], satisfiedRuleIds: ['default:r1'],
        folderCoverage: [{ source_id: 'default', prefix: 'x/' }], callerRecord: true }, honorAliases: true },
      { policy: { honorAliases: false, entityPrivacy: false, ownerOnly: 'off', identity: ['member:owner'], satisfiedRuleIds: [], folderCoverage: [], callerRecord: true }, honorAliases: true },
    ]);
  });
  test('empty slugs and empty ids answer without a store call', async () => {
    const calls: string[] = [];
    expect(await remoteLinks.readLinkTargetPages(fakeBrain(null, calls), 'default', [], policy(['member:m1'], { labelledOnly: true }))).toEqual([]);
    expect(await remoteLinks.deleteOwnedLinks(fakeBrain(null, calls), 1, 'frontmatter', [])).toBe(0);
    expect(calls).toEqual([]);
  });
  test('deleteOwnedLinks accepts only a safe integer native count', async () => {
    for (const answer of [undefined, null, '1', {}, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(remoteLinks.deleteOwnedLinks({ deleteOwnedLinks: async () => answer } as never, 1, 'frontmatter', [2])).rejects.toMatchObject({ code: 'store_corrupt' });
    }
    expect(await remoteLinks.deleteOwnedLinks({ deleteOwnedLinks: async () => 1 } as never, 1, 'frontmatter', [2])).toBe(1);
  });
});

test('setEffectTransactionLimits: a no-op with no store call, and an ended transaction refuses engine_closed', async () => {
  const calls: string[] = [];
  const brain = new Proxy({}, { get: (_t, prop) => { calls.push(String(prop)); return undefined; } }) as never;
  await remoteLinks.setEffectTransactionLimits.call({ _txScope: null } as never, brain);
  await remoteLinks.setEffectTransactionLimits.call({ _txScope: { ended: false } } as never, brain);
  expect(await outcome(() => remoteLinks.setEffectTransactionLimits.call({ _txScope: { ended: true } } as never, brain))).toMatchObject({ code: 'engine_closed', message: expect.stringContaining('setEffectTransactionLimits') });
  expect(calls).toEqual([]);
});

// The four members must be served by the Rust store: a typed refusal on any of them fails here, not only in the cases.
test('the Rust arm compares every parity case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-remote-links.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 5, refused: 0, diverged: 0 });
});
