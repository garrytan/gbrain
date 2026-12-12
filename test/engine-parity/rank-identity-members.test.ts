/**
 * BrainEngine parity — the identity and ranking reads the whois and rank_entities ops ran through `executeRaw`:
 * `listExactIdentityCandidates`, `rankEntities` and `readRankCoverage` (engine-sql/exact-identity.ts, graph-rank.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the three members return the same observable result on every engine arm (PGLite always; Postgres with
 *    DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1): title, basename, alias, email and phone candidates inside the
 *    named sources and types, ranked rows folded along redirect chains, and remote coverage that counts only readable pages.
 *    A remote caller's page policy (private pages, readers, grants) applies before the limit and before any count.
 *  - Regression: the ops reached these statements through `executeRaw`, which the Rust engine has no SQL for, so whois,
 *    rank_entities and the owner identity lookup refused on the Rust arm.
 *  - Why existing coverage misses it: `executeRaw` is not callable from a parity case (D18), so no case compared the statements.
 *  - The phone cases pin the phone arm (every stored value shape) and the whole whois op by phone, country code setting and
 *    remote privacy included, so a store that drops or widens the phone arm shows up on its own arm.
 *  - Seam: none; typed methods only (the whois case calls the op, which reaches the engine through the same members).
 *    Generated values (page ids, timestamps) are compared by relation or shape, never by value.
 */
import { describe, expect, test } from 'bun:test';
import { archiveSource, createSource, parityArms, sorted, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import type { RankEntitiesStatementOpts } from '../../src/core/engine-sql/graph-rank.ts';
import { operationsByName, type OperationContext } from '../../src/core/operations.ts';

const { parityTest } = parityArms(testBackends());

const note = (title: string, body: string, frontmatter: Record<string, unknown> = {}, type = 'note') =>
  ({ type: type as 'note', title, compiled_truth: body, frontmatter });

describe('engine parity: identity and ranking reads', () => {
  parityTest('listExactIdentityCandidates finds a person by title, slug basename and email inside the named sources and types', { methods: ['listExactIdentityCandidates'] }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    await engine.putPage('people/alice-example', note('Alice Example', 'a person', { email: 'alice@example.com' }, 'person'));
    await engine.putPage('people/bob-example', note('Bob Example', 'a person', { emails: ['bob@example.com'] }, 'person'));
    await engine.putPage('notes/alice-example', note('Alice Example', 'a note about her'));
    await engine.putPage('people/alice-example', note('Alice Example', 'other source'), { sourceId: 'other' });
    const read = (probes: Partial<Parameters<BrainEngine['listExactIdentityCandidates']>[0]['probes']>) => engine.listExactIdentityCandidates({
      probes: { titleKeys: [], titleRaw: '', basenames: [], aliasKeys: [], emails: [], ...probes },
      sourceIds: ['default'], types: { types: ['person'], per_source: [] }, limit: 10,
    }).then(rows => sorted(rows, r => `${r.source_id}:${r.slug}`));
    const byTitle = await read({ titleKeys: ['alice example'], titleRaw: 'Alice Example' });
    const byBasename = await read({ basenames: ['alice-example'] });
    const byEmail = await read({ emails: ['bob@example.com'] });
    expect(byTitle.map(r => r.slug)).toEqual(['people/alice-example']);
    expect(byEmail.map(r => r.slug)).toEqual(['people/bob-example']);
    return { byTitle, byBasename, byEmail };
  });

  parityTest('listExactIdentityCandidates reads email arrays, folds title case, skips archived and (remote) quarantined pages', { methods: ['listExactIdentityCandidates'] }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    await createSource(engine, backend, 'old');
    await engine.putPage('people/carol-example', note('\u00c9cole Carol', 'p', { email: ['carol@example.com', 'c@example.com'], aliases: ['Caz'] }, 'person'));
    await engine.putPage('people/dan-example', note('Dan', 'p', { emails: 'dan@example.com', email: 7 }, 'person'));
    await engine.putPage('people/held-example', note('Held', 'p', { email: 'held@example.com', quarantine: 'yes' }, 'person'));
    await engine.putPage('companies/carol-example', note('Carol Co', 'c', {}, 'company'), { sourceId: 'other' });
    await engine.putPage('people/carol-example', note('Carol Other', 'p', {}, 'person'), { sourceId: 'other' });
    await engine.putPage('people/carol-example', note('Carol Old', 'p', {}, 'person'), { sourceId: 'old' });
    await archiveSource(engine, backend, 'old');
    const read = (probes: Partial<Parameters<BrainEngine['listExactIdentityCandidates']>[0]['probes']>, extra: Partial<Parameters<BrainEngine['listExactIdentityCandidates']>[0]> = {}) =>
      engine.listExactIdentityCandidates({
        probes: { titleKeys: [], titleRaw: '', basenames: [], aliasKeys: [], emails: [], ...probes },
        sourceIds: ['default', 'other', 'old'], types: { types: ['person'], per_source: [{ source_id: 'other', types: ['company'] }] }, limit: 10, ...extra,
      });
    return {
      arrayEmail: await read({ emails: ['c@example.com'] }),
      stringEmails: await read({ emails: ['dan@example.com'] }),
      numberEmail: await read({ emails: ['7'] }),
      foldedTitle: await read({ titleRaw: '\u00e9COLE CAROL' }),
      basename: await read({ basenames: ['carol-example'] }),
      limited: await read({ basenames: ['carol-example'] }, { limit: 1 }),
      local: await read({ emails: ['held@example.com'] }),
      remote: await read({ emails: ['held@example.com'] }, { remote: { excludePrivate: false } }),
      aliasOnly: await read({ aliasKeys: ['caz'] }),
    };
  });

  parityTest('listExactIdentityCandidates finds a person by a page alias row inside the named sources, live pages only', { methods: ['listExactIdentityCandidates', 'setPageAliases', 'replaceDerivedAliases', 'softDeletePage'] }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    await engine.putPage('people/alice-example', note('Alice Example', 'a person', {}, 'person'));
    await engine.putPage('people/gone-example', note('Gone Example', 'a person', {}, 'person'));
    await engine.putPage('notes/alice-note', note('Alice Note', 'a note'));
    await engine.putPage('people/other-alice', note('Other Alice', 'a person', {}, 'person'), { sourceId: 'other' });
    await engine.setPageAliases('people/alice-example', 'default', ['alice', 'ae']);
    await engine.replaceDerivedAliases('people/gone-example', 'default', [{ alias_norm: 'alice', origin: 'declared', case_sensitive: false, alias_text: 'Alice' }]);
    await engine.setPageAliases('notes/alice-note', 'default', ['alice']);
    await engine.setPageAliases('people/other-alice', 'other', ['alice']);
    await engine.setPageAliases('people/nobody-example', 'default', ['alice']);
    await engine.softDeletePage('people/gone-example');
    const read = (aliasKeys: string[], sourceIds = ['default']) => engine.listExactIdentityCandidates({
      probes: { titleKeys: [], titleRaw: '', basenames: [], aliasKeys, emails: [] },
      sourceIds, types: { types: ['person'], per_source: [] }, limit: 10,
    });
    const byAlias = await read(['alice']);
    expect(byAlias.map(r => r.slug)).toEqual(['people/alice-example']);
    return {
      byAlias,
      bothSources: await read(['alice'], ['default', 'other']),
      secondKey: await read(['nope', 'ae']),
      missing: await read(['nope']),
      // Postgres refuses a NUL byte in any text parameter; the store refuses it the same way.
      nul: await read(['al\u0000ice']).then(() => 'read', (e: Error) => e.message.slice(e.message.indexOf('invalid byte sequence'))),
      nulTitle: await engine.listExactIdentityCandidates({
        probes: { titleKeys: [], titleRaw: 'Al\u0000ice', basenames: [], aliasKeys: [], emails: [] },
        sourceIds: ['default'], types: { types: ['person'], per_source: [] }, limit: 10,
      }).then(() => 'read', (e: Error) => e.message.slice(e.message.indexOf('invalid byte sequence'))),
    };
  });

  parityTest('listExactIdentityCandidates for a remote caller with excludePrivate leaves out private and reader-named pages before the limit', { methods: ['listExactIdentityCandidates'] }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    // The hidden pages sort first (source, then slug), so a filter after the limit would return nothing.
    await engine.putPage('people/erin-example', note('Erin', 'p', { visibility: 'private' }, 'person'));
    await engine.putPage('people/erin-example', note('Erin', 'p', { readable_by: ['alice-example'] }, 'person'), { sourceId: 'other' });
    await engine.putPage('team/erin-example', note('Erin', 'p', {}, 'person'), { sourceId: 'other' });
    const read = (remote: { excludePrivate: boolean } | undefined, limit = 10) => engine.listExactIdentityCandidates({
      probes: { titleKeys: [], titleRaw: '', basenames: ['erin-example'], aliasKeys: [], emails: [] },
      sourceIds: ['default', 'other'], types: { types: ['person'], per_source: [] }, ...(remote ? { remote } : {}), limit,
    }).then(rows => rows.map(r => `${r.source_id}:${r.slug}`));
    const local = await read(undefined);
    const hidden = await read({ excludePrivate: true });
    const limited = await read({ excludePrivate: true }, 1);
    const member = await withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, () => read({ excludePrivate: true }));
    const granted = await withCallerAccess({ identity: ['member:bob-example'], privateReadableSources: ['default'], hidePrivate: true }, () => read({ excludePrivate: true }));
    expect(local).toEqual(['default:people/erin-example', 'other:people/erin-example', 'other:team/erin-example']);
    expect(hidden).toEqual(['other:team/erin-example']);
    expect(limited).toEqual(['other:team/erin-example']);
    expect(member).toEqual(['other:people/erin-example', 'other:team/erin-example']);
    expect(granted).toEqual(['default:people/erin-example', 'other:team/erin-example']);
    return { local, hidden, limited, member, granted };
  });

  parityTest('listExactIdentityCandidates finds a page by its phone digits in every value shape, and emailsOnly drops the phone and title arms', { methods: ['listExactIdentityCandidates'] }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    await createSource(engine, backend, 'old');
    await engine.putPage('people/alice-example', note('Alice Example', 'p', { phone: '+1 (415) 555-0100', email: 'alice@example.com' }, 'person'));
    await engine.putPage('people/bob-example', note('Bob Example', 'p', { phones: ['415.555.0199', 4155550142] }, 'person'));
    await engine.putPage('people/carol-example', note('Carol Example', 'p', { phone: 4155550123 }, 'person'));
    await engine.putPage('people/dan-example', note('Dan Example', 'p', { phones: [['415 555 0177'], { work: '415 555 0188' }, null, true] }, 'person'));
    await engine.putPage('people/erin-example', note('Erin Example', 'p', { phone: null, phones: [] }, 'person'));
    await engine.putPage('people/held-example', note('Held Example', 'p', { phone: '415-555-0166', quarantine: 'yes' }, 'person'));
    await engine.putPage('notes/alice-phone', note('Alice Phone', 'a note', { phone: '+1 (415) 555-0100' }));
    await engine.putPage('companies/alice-example', note('Alice Co', 'c', { phone: '(415) 555-0100' }, 'company'), { sourceId: 'other' });
    await engine.putPage('people/alice-example', note('Alice Old', 'p', { phone: '415 555 0100' }, 'person'), { sourceId: 'old' });
    await archiveSource(engine, backend, 'old');
    const read = (probes: Partial<Parameters<BrainEngine['listExactIdentityCandidates']>[0]['probes']>, extra: Partial<Parameters<BrainEngine['listExactIdentityCandidates']>[0]> = {}) =>
      engine.listExactIdentityCandidates({
        probes: { titleKeys: [], titleRaw: '', basenames: [], aliasKeys: [], emails: [], ...probes },
        sourceIds: ['default', 'other', 'old'], types: { types: ['person'], per_source: [{ source_id: 'other', types: ['company'] }] }, limit: 10, ...extra,
      });
    const slugs = (rows: Awaited<ReturnType<typeof read>>) => rows.map(r => `${r.source_id}:${r.slug}`);
    const scalar = await read({ phones: ['14155550100', '4155550100'] });
    expect(slugs(scalar)).toEqual(['default:people/alice-example', 'other:companies/alice-example']);
    expect(slugs(await read({ phones: ['4155550142'] }))).toEqual(['default:people/bob-example']);
    expect(slugs(await read({ phones: ['5550100', '0100'] }))).toEqual([]);
    return {
      scalar,
      listString: await read({ phones: ['4155550199'] }),
      listNumber: await read({ phones: ['4155550142'] }),
      scalarNumber: await read({ phones: ['4155550123'] }),
      nestedList: await read({ phones: ['4155550177'] }),
      nestedObject: await read({ phones: ['4155550188'] }),
      partial: await read({ phones: ['5550100', '0100'] }),
      empty: await read({ phones: [''] }),
      limited: await read({ phones: ['4155550100'] }, { limit: 1 }),
      local: await read({ phones: ['4155550166'] }),
      remote: await read({ phones: ['4155550166'] }, { remote: { excludePrivate: false } }),
      withTitle: await read({ phones: ['4155550199'], titleKeys: ['alice example'], titleRaw: 'Alice Example' }),
      emailsOnly: await read({ phones: ['4155550199'], titleKeys: ['alice example'], titleRaw: 'Alice Example', emails: ['alice@example.com'] }, { emailsOnly: true }),
      emailsOnlyPhone: await read({ phones: ['4155550199'] }, { emailsOnly: true }),
    };
  });

  parityTest('whois by a phone number matches the canonical number, honours the country code setting and hides private pages from a remote caller', { methods: ['listExactIdentityCandidates', 'getConfig', 'setConfig'] }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    await engine.putPage('people/alice-example', note('Alice Example', 'p', { phone: '(555) 555-0100' }, 'person'));
    await engine.putPage('people/bob-example', note('Bob Example', 'p', { phones: ['+1 555-555-0101', '555.555.0102'] }, 'person'));
    await engine.putPage('people/carol-example', note('Carol Example', 'p', { phones: ['+44 20 7946 0958'] }, 'person'), { sourceId: 'other' });
    await engine.putPage('people/dana-example', note('Dana Example', 'p', { phone: '555-555-0103', visibility: 'private' }, 'person'));
    await engine.putPage('people/erin-example', note('Erin Example', 'p', { phone: '555-555-0104' }, 'person'));
    await engine.putPage('people/frank-example', note('Frank Example', 'p', { phone: '+1 (555) 555-0104' }, 'person'), { sourceId: 'other' });
    const quiet = { info() {}, warn() {}, error() {}, debug() {} };
    const local = { engine, config: { engine: engine.kind }, logger: quiet, dryRun: false, remote: false } as unknown as OperationContext;
    const remote = { ...local, remote: true, transport: 'stdio', sourceId: 'default', auth: { allowedSources: ['default'] } } as unknown as OperationContext;
    type Whois = { query_kind: string; matches: Array<{ slug: string; source_id: string; match: string }>; ambiguous: boolean };
    // Every call spans all sources: a named source_id first runs assertExplicitSourceLive, whose typed read is lane
    // rust-engine/source-scope-reads' work (da0b428b7d), not this case's.
    const whois = async (ctx: OperationContext, query: string) => {
      const r = await operationsByName.whois!.handler(ctx, { query, types: ['person'], source_id: '__all__' }) as Whois;
      return { kind: r.query_kind, ambiguous: r.ambiguous, hits: r.matches.map(m => `${m.source_id}:${m.slug}:${m.match}`) };
    };
    const formats = await Promise.all(['+1 555 555 0100', '555-555-0100', '15555550100', '001 555 555 0100'].map(q => whois(local, q)));
    for (const f of formats) expect(f).toEqual({ kind: 'phone', ambiguous: false, hits: ['default:people/alice-example:phone'] });
    const answers = {
      formats,
      listValue: await whois(local, '555 555 0102'),
      ownCountry: await whois(local, '+44 20 7946 0958'),
      ambiguous: await whois(local, '555-555-0104'),
      partial: await Promise.all(['555-0100', '0100', '555-555-0109'].map(q => whois(local, q))),
      privateLocal: await whois(local, '555-555-0103'),
      privateRemote: await whois(remote, '555-555-0103'),
      ungrantedRemote: await whois(remote, '+44 20 7946 0958'),
    };
    expect(answers.ambiguous.hits).toEqual(['default:people/erin-example:phone', 'other:people/frank-example:phone']);
    expect(answers.privateRemote.hits).toEqual([]);
    await engine.setConfig('identity.phone_country_code', '44');
    const uk = { national: await whois(local, '020 7946 0958'), usNational: await whois(local, '555-555-0100') };
    expect(uk.national.hits).toEqual(['other:people/carol-example:phone']);
    return { ...answers, uk };
  });

  parityTest('rankEntities folds retired pages along their redirect chains and counts distinct edges', { methods: ['rankEntities'] }, async (engine, backend) => {
    await createSource(engine, backend, 'other');
    const person = (slug: string, fm: Record<string, unknown> = {}, sourceId?: string) =>
      engine.putPage(slug, note(slug, slug, fm, 'person'), sourceId ? { sourceId } : undefined);
    await person('people/new-example');
    await person('people/old-example', { superseded_by: '[[people/new-example|New]]' });
    await person('people/older-example', { merged_into: ' /people/old-example.MD ' });
    await person('people/alias-example', { status: 'Alias of someone' });
    await person('people/not-canonical', { canonical: 'No', superseded_by: '   ' });
    await person('people/cycle-a', { superseded_by: 'people/cycle-b' });
    await person('people/cycle-b', { superseded_by: 'people/cycle-a' });
    await person('people/held-example', { quarantine: 'x' });
    for (const fan of ['people/fan-1', 'people/fan-2', 'people/fan-3']) await person(fan);
    await person('people/far-example', {}, 'other');
    await engine.addLink('people/fan-1', 'people/old-example', '', 'knows');
    await engine.addLink('people/fan-1', 'people/new-example', '', 'knows');
    await engine.addLink('people/fan-1', 'people/new-example', '', 'works_with');
    await engine.addLink('people/fan-2', 'people/older-example', '', 'knows');
    await engine.addLink('people/fan-3', 'people/new-example', '', 'amends');
    await engine.addLink('people/fan-3', 'people/cycle-a', '', 'knows');
    await engine.addLink('people/fan-3', 'people/alias-example', '', 'knows', 'mentions');
    await engine.addLink('people/held-example', 'people/new-example', '', 'knows');
    await engine.addLink('people/old-example', 'people/new-example', '', 'knows');
    await engine.addLink('people/new-example', 'people/fan-2', '', 'knows');
    await engine.addLink('people/far-example', 'people/new-example', '', 'knows', undefined, undefined, undefined, { fromSourceId: 'other' });
    const rank = (extra: Partial<RankEntitiesStatementOpts> = {}) => engine.rankEntities({
      direction: 'in', types: { types: ['person'], per_source: [] }, sourceIds: ['default'], includeMentions: true, limit: 20, foldedCap: 5, ...extra,
    }, 30_000);
    return {
      inbound: await rank(),
      outbound: await rank({ direction: 'out' }),
      both: await rank({ direction: 'both', limit: 3 }),
      capped: await rank({ foldedCap: 1 }),
      noFolded: await rank({ foldedCap: 0 }),
      noMentions: await rank({ includeMentions: false }),
      knowsOnly: await rank({ linkType: 'knows' }),
      remote: await rank({ remote: { excludePrivate: false } }),
      brainWide: await rank({ sourceIds: undefined }),
      noSources: await rank({ sourceIds: [] }),
    };
  });

  parityTest('rankEntities for a remote caller with excludePrivate leaves out private pages', { methods: ['rankEntities'] }, async (engine) => {
    await engine.putPage('people/hub-example', note('Hub', 'hub', {}, 'person'));
    await engine.putPage('people/secret-example', note('Secret', 's', { visibility: 'private' }, 'person'));
    await engine.addLink('people/secret-example', 'people/hub-example', '', 'knows');
    // The store keeps no private visibility: on the Rust arm this call is its typed refusal.
    return engine.rankEntities({
      direction: 'in', types: { types: ['person'], per_source: [] }, sourceIds: ['default'], includeMentions: true, limit: 10, foldedCap: 5,
      remote: { excludePrivate: true },
    }, 30_000);
  });

  parityTest('rankEntities and listExactIdentityCandidates apply the remote caller\'s page policy: readers, grants and counts', { methods: ['putPage', 'addLink', 'rankEntities', 'listExactIdentityCandidates'] }, async (engine) => {
    const person = (slug: string, fm: Record<string, unknown> = {}) => engine.putPage(slug, note(slug, slug, fm, 'person'));
    await person('people/hub-example');
    await person('people/fan-example');
    await person('people/secret-example', { visibility: 'private' });
    await person('people/team-example', { readable_by: ['alice-example'] });
    await person('people/hidden-target', { visibility: 'private' });
    for (const from of ['people/fan-example', 'people/secret-example', 'people/team-example']) await engine.addLink(from, 'people/hub-example', '', 'knows');
    await engine.addLink('people/fan-example', 'people/hidden-target', '', 'knows');
    await engine.addLink('people/team-example', 'people/fan-example', '', 'knows');
    const read = (access: Parameters<typeof withCallerAccess>[0]) => withCallerAccess(access, async () => ({
      rank: (await engine.rankEntities({
        direction: 'both', types: { types: ['person'], per_source: [] }, sourceIds: ['default'], includeMentions: true, limit: 10, foldedCap: 5,
        remote: { excludePrivate: true },
      }, 30_000)).map(r => `${r.slug}:${r.inbound}/${r.outbound}/${r.neighbors}`),
      whois: (await engine.listExactIdentityCandidates({
        probes: { titleKeys: [], titleRaw: '', basenames: ['hub-example', 'secret-example', 'team-example', 'hidden-target'], aliasKeys: [], emails: [] },
        sourceIds: ['default'], types: { types: ['person'], per_source: [] }, remote: { excludePrivate: true }, limit: 10,
      })).map(r => r.slug),
    }));
    const plain = await read({ hidePrivate: true });
    const stranger = await read({ identity: ['member:bob-example'], hidePrivate: true });
    const member = await read({ identity: ['member:alice-example'], hidePrivate: true });
    const granted = await read({ identity: ['member:alice-example'], privateReadableSources: ['default'], hidePrivate: true });
    // A plain caller sees neither the private nor the reader-named pages, and no edge of theirs moves a count.
    expect(plain.rank).toEqual(['people/fan-example:0/1/1', 'people/hub-example:1/0/1']);
    expect(plain.whois).toEqual(['people/hub-example']);
    expect(stranger).toEqual(plain);
    // A named reader sees the page that names it, and its edges count.
    expect(member.rank).toEqual(['people/fan-example:1/1/2', 'people/hub-example:2/0/2', 'people/team-example:0/2/2']);
    expect(member.whois).toEqual(['people/hub-example', 'people/team-example']);
    // A private-readable grant on the source shows the private pages too.
    expect(granted.whois).toEqual(['people/hidden-target', 'people/hub-example', 'people/secret-example', 'people/team-example']);
    return { plain, stranger, member, granted };
  });

  parityTest('rankEntities ranks entity pages by inbound links in scope', { methods: ['rankEntities'] }, async (engine) => {
    await engine.putPage('people/hub-example', note('Hub', 'hub', {}, 'person'));
    await engine.putPage('people/a-example', note('A', 'a', {}, 'person'));
    await engine.putPage('companies/acme-example', note('Acme', 'acme', {}, 'company'));
    await engine.addLink('people/a-example', 'people/hub-example', 'knows', 'knows');
    await engine.addLink('companies/acme-example', 'people/hub-example', 'employs', 'works_at');
    await engine.addLink('people/hub-example', 'companies/acme-example', 'works at', 'works_at');
    const rows = await engine.rankEntities({
      direction: 'in', types: { types: ['person', 'company'], per_source: [] }, sourceIds: ['default'],
      includeMentions: true, limit: 10, foldedCap: 5,
    }, 30_000);
    expect(rows[0]!.slug).toBe('people/hub-example');
    return rows;
  });

  parityTest('readRankCoverage counts only the pages the remote caller may read', { methods: ['putPage', 'markPagesExtractedBatch', 'readRankCoverage'] }, async (engine, backend) => {
    await createSource(engine, backend, 'old');
    await engine.putPage('people/open-example', note('Open', 'open', {}, 'person'));
    await engine.putPage('people/secret-example', note('Secret', 'secret', { visibility: 'private' }, 'person'));
    await engine.putPage('people/team-example', note('Team', 'team', { readable_by: ['alice-example'] }, 'person'));
    await engine.putPage('people/old-example', note('Old', 'old', {}, 'person'), { sourceId: 'old' });
    await archiveSource(engine, backend, 'old');
    const coverage = (opts: { excludePrivate: boolean; mentionTypes?: string[]; sourceId?: string }) =>
      engine.readRankCoverage({ sourceId: 'default', versionTs: '2020-01-01T00:00:00Z', ...opts }, 30_000);
    // Every page is unstamped: the readable open page owes link extraction.
    const unstamped = await coverage({ excludePrivate: true });
    expect(unstamped.link_behind).toBe(true);
    await engine.markPagesExtractedBatch([{ slug: 'people/open-example', source_id: 'default' }], '2999-01-01T00:00:00Z');
    // Only reader-named and private pages are still stale: they never move a plain caller's coverage.
    const read = (access: Parameters<typeof withCallerAccess>[0], opts: { excludePrivate: boolean; mentionTypes?: string[] }) =>
      withCallerAccess(access, () => coverage(opts));
    const plain = await read({ hidePrivate: true }, { excludePrivate: true });
    const member = await read({ identity: ['member:alice-example'], hidePrivate: true }, { excludePrivate: true });
    const trusted = await coverage({ excludePrivate: false });
    expect(plain).toEqual({ link_behind: false, mention_due: false });
    expect(member.link_behind).toBe(true);
    expect(trusted.link_behind).toBe(true);
    // No mention state is kept for any page: with mention types every readable page owes a pass.
    const mentions = await read({ hidePrivate: true }, { excludePrivate: true, mentionTypes: ['person'] });
    expect(mentions.mention_due).toBe(true);
    // An archived source has no readable page.
    const archived = await coverage({ excludePrivate: false, sourceId: 'old', mentionTypes: ['person'] });
    expect(archived).toEqual({ link_behind: false, mention_due: false });
    return { unstamped, plain, member, trusted, mentions, archived };
  });
});

// These members must be served by the Rust store: a typed refusal on any of them fails here and in the cases.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/rank-identity-members.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 11, refused: 0, diverged: 0 });
});

// The store never reads a page marked for re-derivation, so the contact write path's `includeMarked` read refuses by name
// before anything reaches the store (a brain that is never called proves it).
test('the Rust member refuses includeMarked by name and sends the store nothing', async () => {
  const { listExactIdentityCandidates } = await import('../../src/core/rust-engine/store-members/cli-reads-ops.ts');
  const brain = new Proxy({}, { get: () => { throw new Error('the store was reached'); } }) as never;
  const opts = { probes: { titleKeys: [], titleRaw: '', basenames: [], aliasKeys: [], emails: ['a@example.com'] }, sourceIds: ['default'], types: { types: ['person'], per_source: [] }, includeMarked: true, limit: 10 };
  await expect(listExactIdentityCandidates(brain, opts)).rejects.toMatchObject({ code: 'engine_capability_missing' });
});
