/**
 * Cross-source entity_identity.union on local unqualified federated link reads
 * (get_links / get_backlinks), dual-engine (PGLite + real Postgres when
 * DATABASE_URL is set).
 *
 * Regression guarded: readLinkEdges() in src/core/ops/links.ts previously split
 * trusted local unqualified federated reads into per-source scalar scopes before
 * calling unionLinksAcrossIdentity(), wiping allowedSources to undefined and
 * dropping cross-source identity co-members unless the caller explicitly passed
 * all_sources.
 *
 * Security & correctness invariants pinned on both PGLite and Postgres:
 *  1. Source-level visibility: non-federated and archived co-members stay out;
 *     pinned scalar source_id stays confined; remote=true and remote=undefined
 *     granted tokens never widen; edges whose far endpoint or origin_page lives
 *     outside the caller's allowed sources never leak through a co-member.
 *  2. Private exclusions: private co-members, private seeds, private far
 *     endpoints, and private origin pages stay hidden under remote/excludePrivate.
 *  3. Temporal filtering & pagination: keyset pagination across base + cross-source
 *     co-member edges preserves deterministic link_id order, exact truncated/cursor
 *     boundaries, zero duplicates, and exact non-doubled hidden temporal counts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import {
  ENTITY_IDENTITY_UNION_CONFIG_KEY,
  linkEntityIdentity,
  unionLinksAcrossIdentity,
} from '../../src/core/entity-identity.ts';
import { operationsByName, type AuthInfo, type OperationContext } from '../../src/core/operations.ts';
import { dispatchToolCall, type DispatchOpts } from '../../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';

const backends = process.env.DATABASE_URL ? ['pglite', 'postgres'] as const : ['pglite'] as const;
const FEDERATED_SET = ['default', 'business', 'wiki'] as const;

type LinkRow = Record<string, unknown>;

function edgeKeys(rows: readonly LinkRow[]): string[] {
  return rows.map((r) => `${r.from_slug}(${r.from_source_id})->${r.to_slug}(${r.to_source_id}):${r.link_type}`).sort();
}

for (const backend of backends) describe(`cross-source entity_identity.union link reads (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    if (backend === 'postgres') {
      const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      engine = isolated.engine;
      close = isolated.close;
    } else {
      const pglite = new PGLiteEngine();
      await pglite.connect({});
      await pglite.initSchema();
      engine = pglite;
      close = () => pglite.disconnect();
    }

    // Seed sources: default, business, wiki (federated); priv (non-federated); arch (archived)
    for (const s of [
      { id: 'business', config: '{"federated": true}', archived: false },
      { id: 'wiki', config: '{"federated": true}', archived: false },
      { id: 'priv', config: '{}', archived: false },
      { id: 'arch', config: '{"federated": true}', archived: true },
    ]) {
      await engine.executeRaw(
        `INSERT INTO sources (id, name, local_path, config, archived)
         VALUES ($1, $1, $2, $3::text::jsonb, $4)
         ON CONFLICT (id) DO UPDATE SET config = EXCLUDED.config, archived = EXCLUDED.archived`,
        [s.id, `/tmp/gbrain-id-union-${s.id}`, s.config, s.archived],
      );
    }
    await engine.executeRaw(`UPDATE sources SET config = '{"federated": true}'::jsonb WHERE id = 'default'`);

    const put = (sourceId: string, slug: string, type = 'note', isPrivate = false) =>
      engine.putPage(slug, {
        type: type as never,
        title: `${slug} (${sourceId})`,
        compiled_truth: `${slug} in ${sourceId}`,
        frontmatter: isPrivate ? { visibility: 'private' } : {},
      }, { sourceId });

    // Identity group 'person/alice':
    //   - (business, people/alice-example)          [world, federated]
    //   - (wiki, people/al-example)                 [world, federated]
    //   - (default, people/alice-card)              [world, federated]
    //   - (wiki, people/alice-secret)               [PRIVATE, federated]
    //   - (priv, people/alice-priv)                 [world, NON-federated]
    //   - (arch, people/alice-arch)                 [world, ARCHIVED]
    await put('business', 'people/alice-example', 'person');
    await put('wiki', 'people/al-example', 'person');
    await put('default', 'people/alice-card', 'person');
    await put('wiki', 'people/alice-secret', 'person', true);
    await put('priv', 'people/alice-priv', 'person');
    await put('arch', 'people/alice-arch', 'person');

    // Targets & referrers across sources + private targets/origins
    await put('business', 'companies/acme-example', 'company');
    await put('business', 'companies/beta-example', 'company');
    await put('wiki', 'topics/gadget-co', 'note');
    await put('wiki', 'topics/delta-proj', 'note');
    await put('wiki', 'topics/secret-proj', 'note', true);
    await put('wiki', 'notes/private-origin', 'note', true);
    await put('default', 'topics/gamma-proj', 'note');
    await put('business', 'notes/ref-business', 'note');
    await put('wiki', 'notes/ref-wiki', 'note');
    await put('wiki', 'notes/ref-secret', 'note', true);
    await put('priv', 'notes/priv-note', 'note');
    await put('priv', 'notes/priv-origin', 'note');
    await put('arch', 'notes/arch-note', 'note');

    // Interleaved link insertion order (exercises deterministic link_id sort & pagination across sources)
    await engine.addLink('people/alice-example', 'companies/acme-example', 'works at acme', 'works_at', 'manual', undefined, undefined, { fromSourceId: 'business', toSourceId: 'business' });
    await engine.addLink('people/al-example', 'topics/gadget-co', 'leads gadget', 'mentions', 'manual', undefined, undefined, { fromSourceId: 'wiki', toSourceId: 'wiki' });
    await engine.addLink('people/alice-card', 'topics/gamma-proj', 'owns gamma', 'mentions', 'manual', undefined, undefined, { fromSourceId: 'default', toSourceId: 'default' });
    await engine.addLink('people/alice-example', 'companies/beta-example', 'advises beta', 'advises', 'manual', undefined, undefined, { fromSourceId: 'business', toSourceId: 'business' });
    await engine.addLink('people/al-example', 'topics/delta-proj', 'reviews delta', 'mentions', 'manual', undefined, undefined, { fromSourceId: 'wiki', toSourceId: 'wiki' });

    // Security-boundary edges that MUST NOT leak to restricted/remote callers:
    // 1. Outgoing edge from private co-member
    await engine.addLink('people/alice-secret', 'topics/gadget-co', 'secret link', 'mentions', 'manual', undefined, undefined, { fromSourceId: 'wiki', toSourceId: 'wiki' });
    // 2. Outgoing edge from world co-member to private target
    await engine.addLink('people/al-example', 'topics/secret-proj', 'to secret proj', 'mentions', 'manual', undefined, undefined, { fromSourceId: 'wiki', toSourceId: 'wiki' });
    // 3. Outgoing edge from world co-member authored by private origin page
    await engine.addLink('people/al-example', 'companies/acme-example', 'via private origin', 'cites', 'manual', 'notes/private-origin', 'body', { fromSourceId: 'wiki', toSourceId: 'business', originSourceId: 'wiki' });
    // 4. Outgoing edge from world co-member pointing to non-federated priv target
    await engine.addLink('people/al-example', 'notes/priv-note', 'to priv note', 'cites', 'manual', undefined, undefined, { fromSourceId: 'wiki', toSourceId: 'priv' });
    // 5. Outgoing edge from world co-member authored by non-federated priv origin
    await engine.addLink('people/al-example', 'companies/beta-example', 'via priv origin', 'cites', 'manual', 'notes/priv-origin', 'body', { fromSourceId: 'wiki', toSourceId: 'business', originSourceId: 'priv' });
    // 6. Outgoing edges from non-federated priv co-member & archived co-member
    await engine.addLink('people/alice-priv', 'notes/priv-note', 'priv authored', 'authored', 'manual', undefined, undefined, { fromSourceId: 'priv', toSourceId: 'priv' });
    await engine.addLink('people/alice-arch', 'notes/arch-note', 'arch authored', 'authored', 'manual', undefined, undefined, { fromSourceId: 'arch', toSourceId: 'arch' });

    // Incoming backlinks to base + federated co-member + private co-member + priv co-member
    await engine.addLink('notes/ref-business', 'people/alice-example', 'mentions alice', 'mentions', 'manual', undefined, undefined, { fromSourceId: 'business', toSourceId: 'business' });
    await engine.addLink('notes/ref-wiki', 'people/al-example', 'mentions al', 'mentions', 'manual', undefined, undefined, { fromSourceId: 'wiki', toSourceId: 'wiki' });
    await engine.addLink('notes/ref-secret', 'people/al-example', 'secret mentions al', 'mentions', 'manual', undefined, undefined, { fromSourceId: 'wiki', toSourceId: 'wiki' });
    await engine.addLink('notes/ref-wiki', 'people/alice-secret', 'mentions secret alice', 'mentions', 'manual', undefined, undefined, { fromSourceId: 'wiki', toSourceId: 'wiki' });
    await engine.addLink('notes/priv-note', 'people/alice-priv', 'priv mentions alice-priv', 'mentions', 'manual', undefined, undefined, { fromSourceId: 'priv', toSourceId: 'priv' });

    // Link all 6 members into identity group 'person/alice'
    await linkEntityIdentity(engine, { entityId: 'person/alice', slug: 'people/alice-example', sourceId: 'business' });
    await linkEntityIdentity(engine, { entityId: 'person/alice', slug: 'people/al-example', sourceId: 'wiki' });
    await linkEntityIdentity(engine, { entityId: 'person/alice', slug: 'people/alice-card', sourceId: 'default' });
    await linkEntityIdentity(engine, { entityId: 'person/alice', slug: 'people/alice-secret', sourceId: 'wiki' });
    await linkEntityIdentity(engine, { entityId: 'person/alice', slug: 'people/alice-priv', sourceId: 'priv' });
    await linkEntityIdentity(engine, { entityId: 'person/alice', slug: 'people/alice-arch', sourceId: 'arch' });

    // Temporal identity group 'person/bob':
    //   - (business, people/bob-example) with 1 active + 1 ended works_at
    //   - (wiki, people/bobby-example)   with 1 active + 1 ended works_at
    //   - (default, people/bobby-example) same-slug co-member with 1 active + 1 ended works_at
    await put('business', 'people/bob-example', 'person');
    await put('wiki', 'people/bobby-example', 'person');
    await put('default', 'people/bobby-example', 'person');
    await put('wiki', 'companies/old-wiki-co', 'company');
    await put('default', 'companies/old-default-co', 'company');

    const localAdd = (sourceId: string) => ({ remote: false, sourceId, config: { engine: backend } } as unknown as DispatchOpts);
    const addTemp = async (sourceId: string, from: string, to: string, link_type: string, valid_from?: string, valid_until?: string) => {
      const res = await dispatchToolCall(engine, 'add_link', {
        from, to, link_type, ...(valid_from ? { valid_from } : {}), ...(valid_until ? { valid_until } : {}),
      }, localAdd(sourceId));
      if (res.isError) throw new Error(`add_link failed: ${res.content[0].text}`);
    };
    await addTemp('business', 'people/bob-example', 'companies/acme-example', 'works_at', '2024-01-01');
    await addTemp('business', 'people/bob-example', 'companies/beta-example', 'works_at', '2018-01-01', '2020-01-01');
    await addTemp('wiki', 'people/bobby-example', 'topics/gadget-co', 'works_at', '2025-01-01');
    await addTemp('wiki', 'people/bobby-example', 'companies/old-wiki-co', 'works_at', '2017-01-01', '2019-01-01');
    await addTemp('default', 'people/bobby-example', 'topics/gamma-proj', 'works_at', '2025-02-01');
    await addTemp('default', 'people/bobby-example', 'companies/old-default-co', 'works_at', '2016-01-01', '2018-01-01');

    await linkEntityIdentity(engine, { entityId: 'person/bob', slug: 'people/bob-example', sourceId: 'business' });
    await linkEntityIdentity(engine, { entityId: 'person/bob', slug: 'people/bobby-example', sourceId: 'wiki' });
    await linkEntityIdentity(engine, { entityId: 'person/bob', slug: 'people/bobby-example', sourceId: 'default' });
  }, 120_000);

  afterAll(async () => { await close?.(); }, 60_000);

  function localCtx(overrides: Partial<OperationContext> = {}, warnings: string[] = []): OperationContext {
    return {
      engine: engine as never,
      config: {} as never,
      logger: { info: () => {}, warn: (m: string) => { warnings.push(m); }, error: () => {} },
      dryRun: false,
      remote: false,
      sourceId: 'default',
      localFederatedSourceIds: [...FEDERATED_SET],
      ...overrides,
    };
  }

  function remoteGrantedOpts(allowedSources: string[], remote: boolean | undefined = true): DispatchOpts {
    const auth = {
      token: '',
      clientId: 'client-test',
      scopes: ['read'],
      sourceId: allowedSources[0],
      allowedSources,
      principal: { kind: 'oauth_client', id: 'client-test' },
    } as AuthInfo;
    return {
      remote: remote as boolean,
      transport: 'http',
      sourceId: allowedSources[0],
      auth,
      localFederatedSourceIds: [...FEDERATED_SET],
    };
  }

  async function callMcp(opts: DispatchOpts, name: string, params: Record<string, unknown>) {
    const res = await dispatchToolCall(engine, name, params, opts);
    return { isError: res.isError === true, body: JSON.parse(res.content[0].text), raw: res };
  }

  test('flag OFF keeps local unqualified federated reads strictly on base slug', async () => {
    await engine.unsetConfig(ENTITY_IDENTITY_UNION_CONFIG_KEY);
    const out = await operationsByName.get_links.handler(localCtx(), { slug: 'people/alice-example' }) as LinkRow[];
    expect(edgeKeys(out)).toEqual([
      'people/alice-example(business)->companies/acme-example(business):works_at',
      'people/alice-example(business)->companies/beta-example(business):advises',
    ]);
    const back = await operationsByName.get_backlinks.handler(localCtx(), { slug: 'people/alice-example' }) as LinkRow[];
    expect(edgeKeys(back)).toEqual([
      'notes/ref-business(business)->people/alice-example(business):mentions',
    ]);
  });

  test('flag ON: local unqualified federated get_links & get_backlinks union cross-source federated co-members without widening to priv/arch', async () => {
    await engine.setConfig(ENTITY_IDENTITY_UNION_CONFIG_KEY, 'true');
    const out = await operationsByName.get_links.handler(localCtx(), { slug: 'people/alice-example' }) as LinkRow[];
    const keys = edgeKeys(out);
    // Base + federated co-members in wiki and default MUST be present:
    expect(keys).toContain('people/alice-example(business)->companies/acme-example(business):works_at');
    expect(keys).toContain('people/alice-example(business)->companies/beta-example(business):advises');
    expect(keys).toContain('people/al-example(wiki)->topics/gadget-co(wiki):mentions');
    expect(keys).toContain('people/al-example(wiki)->topics/delta-proj(wiki):mentions');
    expect(keys).toContain('people/alice-card(default)->topics/gamma-proj(default):mentions');
    // Non-federated 'priv' and archived 'arch' co-members and their far/origin endpoints MUST stay out:
    expect(keys.some((k) => k.includes('(priv)'))).toBe(false);
    expect(keys.some((k) => k.includes('(arch)'))).toBe(false);
    expect(keys).not.toContain('people/al-example(wiki)->companies/beta-example(business):cites'); // priv origin

    const back = await operationsByName.get_backlinks.handler(localCtx(), { slug: 'people/alice-example' }) as LinkRow[];
    const backKeys = edgeKeys(back);
    expect(backKeys).toContain('notes/ref-business(business)->people/alice-example(business):mentions');
    expect(backKeys).toContain('notes/ref-wiki(wiki)->people/al-example(wiki):mentions');
    expect(backKeys.some((k) => k.includes('(priv)'))).toBe(false);
  });

  test('pinned scalar local read stays confined to that single source', async () => {
    await engine.setConfig(ENTITY_IDENTITY_UNION_CONFIG_KEY, 'true');
    const explicit = await operationsByName.get_links.handler(localCtx(), { slug: 'people/alice-example', source_id: 'business' }) as LinkRow[];
    expect(edgeKeys(explicit)).toEqual([
      'people/alice-example(business)->companies/acme-example(business):works_at',
      'people/alice-example(business)->companies/beta-example(business):advises',
    ]);
    const pinnedCtx = localCtx({ sourceId: 'business', localFederatedSourceIds: undefined });
    const pinned = await operationsByName.get_links.handler(pinnedCtx, { slug: 'people/alice-example' }) as LinkRow[];
    expect(edgeKeys(pinned)).toEqual([
      'people/alice-example(business)->companies/acme-example(business):works_at',
      'people/alice-example(business)->companies/beta-example(business):advises',
    ]);
  });

  test('remote=true and remote=undefined enforce source grants, private exclusions, and deny out-of-grant reads', async () => {
    await engine.setConfig(ENTITY_IDENTITY_UNION_CONFIG_KEY, 'true');

    // 1. Single-source grant ['business']: NEVER widens to wiki, default, priv, or arch
    for (const remoteFlag of [true, undefined] as const) {
      const res = await callMcp(remoteGrantedOpts(['business'], remoteFlag), 'get_links', { slug: 'people/alice-example' });
      expect(res.isError).toBe(false);
      expect(edgeKeys(res.body)).toEqual([
        'people/alice-example(business)->companies/acme-example(business):works_at',
        'people/alice-example(business)->companies/beta-example(business):advises',
      ]);
      const denied = await callMcp(remoteGrantedOpts(['business'], remoteFlag), 'get_links', { slug: 'people/al-example', source_id: 'wiki' });
      expect(denied.isError).toBe(true);
      expect(denied.body.error).toBe('permission_denied');
    }

    // 2. Multi-source grant ['business', 'wiki']: sees ONLY world edges with all endpoints + origin in ['business', 'wiki']
    const multiOut = await callMcp(remoteGrantedOpts(['business', 'wiki']), 'get_links', { slug: 'people/alice-example' });
    expect(multiOut.isError).toBe(false);
    expect(edgeKeys(multiOut.body)).toEqual([
      'people/al-example(wiki)->topics/delta-proj(wiki):mentions',
      'people/al-example(wiki)->topics/gadget-co(wiki):mentions',
      'people/alice-example(business)->companies/acme-example(business):works_at',
      'people/alice-example(business)->companies/beta-example(business):advises',
    ]);
    // Verify private co-member, private target, private origin, priv target, priv origin, default co-member, and arch co-member are ALL excluded
    const multiOutText = JSON.stringify(multiOut.body);
    for (const forbidden of ['alice-secret', 'secret-proj', 'private-origin', 'priv-note', 'priv-origin', 'alice-priv', 'alice-card', 'gamma-proj', 'alice-arch']) {
      expect(multiOutText).not.toContain(forbidden);
    }

    // 3. Backlinks under ['business', 'wiki'] exclude private referrer, private co-member, and priv co-member
    const multiBack = await callMcp(remoteGrantedOpts(['business', 'wiki']), 'get_backlinks', { slug: 'people/alice-example' });
    expect(multiBack.isError).toBe(false);
    expect(edgeKeys(multiBack.body)).toEqual([
      'notes/ref-business(business)->people/alice-example(business):mentions',
      'notes/ref-wiki(wiki)->people/al-example(wiki):mentions',
    ]);

    // 4. Querying a PRIVATE seed directly under remote=true reveals NOTHING (never leaks world co-members)
    const privateSeed = await callMcp(remoteGrantedOpts(['business', 'wiki']), 'get_links', { slug: 'people/alice-secret' });
    expect(privateSeed.isError).toBe(false);
    expect(privateSeed.body).toEqual([]);

    // 5. Empty allowedSources without scalar sourceId fails closed in unionLinksAcrossIdentity
    const emptyGuard = await unionLinksAcrossIdentity(engine, 'people/alice-example', [], 'out', { allowedSources: [] });
    expect(emptyGuard).toEqual([]);
  });

  test('pagination across local unqualified federated unioned edges preserves order, cursors, truncated flag, and zero duplicates', async () => {
    await engine.setConfig(ENTITY_IDENTITY_UNION_CONFIG_KEY, 'true');
    const unpaged = await operationsByName.get_links.handler(localCtx(), { slug: 'people/alice-example', limit: 50 }) as LinkRow[];
    expect(unpaged.length).toBeGreaterThanOrEqual(5);
    expect(unpaged.some((r) => r.truncated === true)).toBe(false);

    const collected: LinkRow[] = [];
    let cursor: string | undefined;
    let pageCount = 0;
    do {
      const page = await operationsByName.get_links.handler(
        localCtx(),
        { slug: 'people/alice-example', limit: 2, ...(cursor ? { cursor } : {}) },
      ) as LinkRow[];
      expect(page.length).toBeGreaterThan(0);
      expect(page.length).toBeLessThanOrEqual(2);
      const last = page[page.length - 1]!;
      cursor = typeof last.next_cursor === 'string' ? last.next_cursor : undefined;
      if (cursor) {
        expect(last.truncated).toBe(true);
      } else {
        expect(last.truncated).toBeUndefined();
      }
      collected.push(...page.map(({ truncated: _t, next_cursor: _c, ...rest }) => rest));
      pageCount++;
      expect(pageCount).toBeLessThan(20);
    } while (cursor);

    expect(pageCount).toBeGreaterThanOrEqual(3);
    // Exact deterministic order + zero duplicates + exact parity with unpaged result:
    expect(collected).toEqual(unpaged);
    expect(new Set(edgeKeys(collected)).size).toBe(collected.length);
  });

  test('temporal filtering across local unqualified federated union (including same-slug cross-source co-members) keeps active links and exact hidden count', async () => {
    await engine.setConfig(ENTITY_IDENTITY_UNION_CONFIG_KEY, 'true');
    const notices: Array<{ code: string; why: string }> = [];
    const meta: Record<string, unknown> = {};
    const active = await operationsByName.get_links.handler(
      localCtx({
        emitNotice: (n) => { notices.push({ code: n.code, why: n.why }); },
        emitResponseMeta: (k, v) => { meta[k] = v; },
      }),
      { slug: 'people/bob-example' },
    ) as LinkRow[];

    expect(edgeKeys(active)).toEqual([
      'people/bob-example(business)->companies/acme-example(business):works_at',
      'people/bobby-example(default)->topics/gamma-proj(default):works_at',
      'people/bobby-example(wiki)->topics/gadget-co(wiki):works_at',
    ]);
    // Exactly 3 ended works_at edges across the 3 federated members (1 per member, ZERO double-counting):
    expect((meta['gbrain.temporal'] as { hidden?: number } | undefined)?.hidden).toBe(3);
    const hiddenNotice = notices.find((n) => n.code === 'former_relationships_hidden');
    expect(hiddenNotice?.why).toContain('3 relationships');

    // status: 'all' surfaces all 6 edges (3 active + 3 ended) across all 3 federated members:
    const all = await operationsByName.get_links.handler(
      localCtx(),
      { slug: 'people/bob-example', status: 'all' },
    ) as LinkRow[];
    expect(all).toHaveLength(6);
    expect(edgeKeys(all)).toContain('people/bob-example(business)->companies/beta-example(business):works_at');
    expect(edgeKeys(all)).toContain('people/bobby-example(wiki)->companies/old-wiki-co(wiki):works_at');
    expect(edgeKeys(all)).toContain('people/bobby-example(default)->companies/old-default-co(default):works_at');
  });
});
