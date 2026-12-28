/**
 * What search says about pages that replace one another, on PGLite with a
 * deterministic offline embedding: nothing about a page the caller cannot read,
 * from another source, deleted, quarantined or dated past `--until`; only
 * `supersedes` links count; keyword rows keep their order and scores.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { hybridSearch, _resetSupersedeProbeForTests } from '../src/core/search/hybrid.ts';
import { runGather } from '../src/core/think/gather.ts';
import { structuralExactLookup } from '../src/core/search/exact-lookup.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { operationsByName } from '../src/core/operations.ts';
import { deadlineBoundEngine } from '../src/core/statement-deadline.ts';
import { memberKind, READ_ONLY_MEMBERS } from '../src/core/engine-write-map.ts';
import { withTrustBackfill } from '../src/core/persistence/context.ts';
import type { TrustTier } from '../src/core/trust/tier.ts';
import { stampKeywordSupersession, usesLegacySupersedingSlugs } from '../src/core/search/supersession-chain.ts';
import type { SupersedingEdgeRow } from '../src/core/types.ts';

let embedDim = 1536;

/** Deterministic offline feature-hash embedding sized to the live schema's vector column (zero network, zero keys). */
function deterministicEmbed(text: string): Float32Array {
  const vec = new Float32Array(embedDim);
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  const hashAdd = (feat: string, w: number) => {
    let h1 = 0x811c9dc5;
    let h2 = 0x811c9dc5 ^ 0x9e3779b9;
    for (let i = 0; i < feat.length; i++) {
      const c = feat.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (c + i * 31), 0x85ebca6b) >>> 0;
    }
    const idx = h1 % embedDim;
    vec[idx] = vec[idx]! + ((h2 & 1) === 0 ? w : -w);
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    hashAdd(t, 1.0);
    if (i + 1 < tokens.length) hashAdd(`${t}_${tokens[i + 1]}`, 0.7);
  }
  let norm = 0;
  for (let i = 0; i < embedDim; i++) norm += vec[i]! * vec[i]!;
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < embedDim; i++) vec[i] = vec[i]! / norm;
  } else {
    vec[0] = 1;
  }
  return vec;
}

const OPERATOR_A = {
  identity: ['member:operator-a'],
  audience: null,
  audienceIdentities: [],
  attestedActor: null,
  hidePrivate: true,
  privateReadableSources: [],
  privateFactSources: [],
  restricted: true,
  owner: false,
  labelledOnly: false,
};

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const [dimRow] = await engine.executeRaw<{ dim: number }>(
    `SELECT atttypmod AS dim FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = 'embedding'`,
  );
  if (dimRow && Number.isFinite(dimRow.dim) && dimRow.dim > 0) {
    embedDim = dimRow.dim;
  }
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  _resetSupersedeProbeForTests();
  await engine.setConfig('search.cache.enabled', 'false');
  await engine.setConfig('search.reranker.enabled', 'false');
  await engine.setConfig('embedding_model', 'test-deterministic');
  await engine.setConfig('embedding_dimensions', String(embedDim));
});

async function putSealedPage(
  slug: string,
  title: string,
  body: string,
  opts: {
    sourceId?: string;
    type?: string;
    date?: string;
    readableBy?: string[];
    visibility?: 'private' | 'world';
    trustTier?: TrustTier;
    contentFlag?: { reason: string; detail: string };
    embed?: boolean;
  } = {},
): Promise<number> {
  const sourceId = opts.sourceId ?? 'default';
  const pageType = opts.type ?? 'note';
  if (sourceId !== 'default') {
    await engine.executeRaw(
      `INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING`,
      [sourceId],
    );
  }
  const frontmatter: Record<string, unknown> = {
    type: pageType,
    title,
    ...(opts.date ? { date: opts.date, created_at: opts.date } : {}),
    ...(opts.readableBy ? { readable_by: opts.readableBy } : {}),
    ...(opts.visibility ? { visibility: opts.visibility } : {}),
    ...(opts.contentFlag ? { content_flag: opts.contentFlag } : {}),
  };
  const page = await engine.putPage(
    slug,
    {
      type: pageType,
      title,
      compiled_truth: body,
      frontmatter,
      ...(opts.date ? { effective_date: new Date(opts.date), effective_date_source: 'date' } : {}),
    },
    { sourceId },
  );
  await installFixtureChunks(
    engine,
    slug,
    [
      {
        chunk_index: 0,
        chunk_text: body,
        chunk_source: 'compiled_truth',
        ...(opts.embed !== false ? { embedding: deterministicEmbed(`${title}\n${body}`), model: 'test-deterministic' } : {}),
      },
    ],
    { sourceId },
  );
  if (opts.date) {
    await engine.executeRaw(
      `UPDATE pages SET effective_date = $1::timestamptz, effective_date_source = 'date', created_at = $1::timestamptz, updated_at = $1::timestamptz WHERE id = $2`,
      [opts.date, page.id],
    );
  }
  if (opts.trustTier) {
    await engine.transaction(async (tx) => {
      await withTrustBackfill(tx, () => tx.executeRaw(`UPDATE pages SET trust_tier = $1 WHERE id = $2`, [opts.trustTier, page.id]));
    });
  }
  return page.id;
}

describe('superseded pages in search', () => {
  test('6. Strict abstention + ACL (readable_by) + soft-delete + cross-source isolation leak zero rows or slugs', async () => {
    await putSealedPage(
      'ops/guarded-root',
      'vault-gateway rotation policy',
      'vault-gateway rotation cadence for quorum-key-777 baseline=24h',
      { sourceId: 'source-alpha', date: '2026-01-01T00:00:00Z' },
    );
    const deletedId = await putSealedPage(
      'ops/guarded-deleted',
      'vault-gateway deleted update',
      'secret deleted cadence=1h',
      { sourceId: 'source-alpha', date: '2026-01-02T00:00:00Z' },
    );
    await putSealedPage(
      'ops/guarded-revoked',
      'vault-gateway restricted update',
      'restricted cadence=2h only for operator-b',
      { sourceId: 'source-alpha', date: '2026-01-03T00:00:00Z', readableBy: ['member:operator-b'] },
    );
    await putSealedPage(
      'ops/guarded-beta',
      'vault-gateway other-tenant update',
      'tenant-beta cadence=3h',
      { sourceId: 'source-beta', date: '2026-01-04T00:00:00Z' },
    );

    await engine.addLink('ops/guarded-deleted', 'ops/guarded-root', 'supersedes', 'supersedes', 'frontmatter', 'ops/guarded-deleted', undefined, {
      fromSourceId: 'source-alpha',
      toSourceId: 'source-alpha',
      originSourceId: 'source-alpha',
    });
    await engine.addLink('ops/guarded-revoked', 'ops/guarded-root', 'supersedes', 'supersedes', 'frontmatter', 'ops/guarded-revoked', undefined, {
      fromSourceId: 'source-alpha',
      toSourceId: 'source-alpha',
      originSourceId: 'source-alpha',
    });
    await engine.addLink('ops/guarded-beta', 'ops/guarded-root', 'supersedes', 'supersedes', 'frontmatter', 'ops/guarded-beta', undefined, {
      fromSourceId: 'source-beta',
      toSourceId: 'source-alpha',
      originSourceId: 'source-beta',
    });
    await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [deletedId]);

    const q = 'vault-gateway rotation cadence quorum-key-777';
    const res = await withCallerAccess(OPERATOR_A, () =>
      hybridSearch(engine, q, {
        limit: 6,
        sourceIds: ['default', 'source-alpha'],
        excludePrivate: true,
        useCache: false,
        queryEmbedFn: deterministicEmbed,
      }),
    );

    const forbidden = new Set(['ops/guarded-deleted', 'ops/guarded-revoked', 'ops/guarded-beta']);
    expect(res.some((r) => forbidden.has(r.slug))).toBe(false);
    expect(res.some((r) => r.superseded_by !== undefined && forbidden.has(r.superseded_by))).toBe(false);
    const root = res.find((r) => r.slug === 'ops/guarded-root');
    expect(root).toBeDefined();
    expect(root?.superseded).not.toBe(true);
  });

  test('7. Semantic non-conflation: consolidated_into and fact_withdrawals stay strictly separate from supersedes', async () => {
    await putSealedPage(
      'ops/source-note',
      'ledger-sync retry jitter notes',
      'ledger-sync retry jitter parameter jitter-window-ms=250ms documented in operational log',
      { date: '2026-01-01T00:00:00Z' },
    );
    await putSealedPage(
      'ops/digest-rollup',
      'monthly digest rollup',
      'Consolidated monthly operational digest summary',
      { date: '2026-01-05T00:00:00Z' },
    );
    // Link with consolidated_into (NOT supersedes) and record an unrelated fact_withdrawal.
    await engine.addLink('ops/digest-rollup', 'ops/source-note', 'rolled into digest', 'consolidated_into', 'frontmatter', 'ops/digest-rollup');
    await engine.executeRaw(
      `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
       VALUES ('default', 'world', 'ops/source-note', gbrain_fact_fingerprint('withdrawn unrelated claim'))`,
    );

    const q = 'ledger-sync retry jitter parameter jitter-window-ms';
    const res = await hybridSearch(engine, q, { limit: 6, useCache: false, queryEmbedFn: deterministicEmbed });
    const note = res.find((r) => r.slug === 'ops/source-note');
    expect(note).toBeDefined();
    expect(note?.superseded).not.toBe(true);
    expect(note?.superseded_by).toBeUndefined();
    const withdrawals = await engine.executeRaw<{ c: number }>(`SELECT COUNT(*)::int AS c FROM fact_withdrawals`);
    expect(withdrawals[0]?.c).toBe(1);
  });

  test('8. Independent Q2 point-in-time (--until / beforeDate) isolation + G8 non-mutating keyword stamps', async () => {
    await putSealedPage(
      'ops/quota-v1',
      'edge-proxy burst-quota baseline',
      'edge-proxy burst-quota-rps baseline for ingress throttling anomaly=100rps',
      { date: '2026-01-01T00:00:00Z' },
    );
    await putSealedPage(
      'ops/quota-v2',
      'edge-proxy burst-quota revision 2',
      'Pre-cutoff active update: burst-quota-rps=250rps',
      { date: '2026-01-05T00:00:00Z' },
    );
    await putSealedPage(
      'ops/quota-v3-future',
      'edge-proxy burst-quota revision 3',
      'Post-cutoff future update: burst-quota-rps=900rps',
      { date: '2026-01-20T00:00:00Z' },
    );
    await engine.addLink('ops/quota-v2', 'ops/quota-v1', 'supersedes v1', 'supersedes', 'frontmatter', 'ops/quota-v2');
    await engine.addLink('ops/quota-v3-future', 'ops/quota-v2', 'supersedes v2', 'supersedes', 'frontmatter', 'ops/quota-v3-future');

    const q = 'edge-proxy burst-quota-rps ingress throttling anomaly';
    const until = '2026-01-10';

    // Point-in-time hybridSearch (keyed & keyless): v1 names v2, and v3-future NEVER leaks as row or superseded_by.
    const pitKeyed = await hybridSearch(engine, q, {
      limit: 6,
      beforeDate: until,
      beforeDateInclusive: true,
      useCache: false,
      queryEmbedFn: deterministicEmbed,
    });
    const pitKeyless = await hybridSearch(engine, q, {
      limit: 6,
      beforeDate: until,
      beforeDateInclusive: true,
      useCache: false,
      _embeddingOptedOut: true,
    });

    for (const rows of [pitKeyed, pitKeyless]) {
      expect(rows.find((r) => r.slug === 'ops/quota-v1')?.superseded_by).toBe('ops/quota-v2');
      expect(rows.some((r) => r.slug === 'ops/quota-v3-future')).toBe(false);
      expect(rows.some((r) => r.superseded_by === 'ops/quota-v3-future')).toBe(false);
      const v2 = rows.find((r) => r.slug === 'ops/quota-v2');
      expect(v2?.superseded).not.toBe(true);
    }

    // Point-in-time structuralExactLookup: v2 must NOT be hidden by future v3.
    const exactPit = await structuralExactLookup(engine, 'ops/quota-v2', {
      beforeDate: until,
      beforeDateInclusive: true,
    });
    expect(exactPit.some((r) => r.slug === 'ops/quota-v2')).toBe(true);

    // Point-in-time keyword search + stampKeywordSupersession: zero future leaks.
    const kwPit = await engine.searchKeyword(q, {
      limit: 10,
      beforeDate: until,
      beforeDateInclusive: true,
    });
    await stampKeywordSupersession(engine, kwPit, { beforeDate: until, beforeDateInclusive: true });
    expect(kwPit.some((r) => r.slug === 'ops/quota-v3-future')).toBe(false);
    expect(kwPit.some((r) => r.superseded_by === 'ops/quota-v3-future')).toBe(false);
    const v1Pit = kwPit.find((r) => r.slug === 'ops/quota-v1');
    expect(v1Pit?.superseded).toBe(true);
    expect(v1Pit?.superseded_by).toBe('ops/quota-v2');

    // G8 current-time keyword search + stampKeywordSupersession: stamps terminal v3 without mutating order or scores.
    const kwNow = await engine.searchKeyword(q, { limit: 10 });
    const snapshotBefore = kwNow.map((r) => ({ slug: r.slug, score: r.score }));
    await stampKeywordSupersession(engine, kwNow);
    const snapshotAfter = kwNow.map((r) => ({ slug: r.slug, score: r.score }));
    expect(snapshotAfter).toEqual(snapshotBefore);
    const v1Now = kwNow.find((r) => r.slug === 'ops/quota-v1');
    expect(v1Now?.superseded).toBe(true);
    expect(v1Now?.superseded_by).toBe('ops/quota-v3-future');
  });

  test('9. Search names the page that replaced a result one hop on, and a page nothing replaced stays unmarked', async () => {
    await putSealedPage('ops/clean-control', 'Clean Control Policy', 'Clean control billing cadence is monthly for standard workspace plans.', { date: '2026-01-05T00:00:00Z' });
    await putSealedPage('ops/def-v1', 'Default Off Anchor V1', 'Default-off invariant token quasar-default-off-901 uses legacy limit 10.', { date: '2026-01-01T00:00:00Z' });
    await putSealedPage('ops/def-v2', 'Default Off Interim V2', 'Interim limit 20.', { date: '2026-01-03T00:00:00Z' });
    await putSealedPage('ops/def-v3', 'Revision Three', 'Current active threshold is 30 units.', { date: '2026-01-06T00:00:00Z' });
    await engine.addLink('ops/def-v2', 'ops/def-v1', '', 'supersedes', 'frontmatter', 'ops/def-v2');
    await engine.addLink('ops/def-v3', 'ops/def-v2', '', 'supersedes', 'frontmatter', 'ops/def-v3');

    const rows = await hybridSearch(engine, 'quasar-default-off-901 legacy limit', { limit: 5, useCache: false, _embeddingOptedOut: true });
    expect(rows.some((r) => r.slug === 'ops/def-v3')).toBe(false);
    expect(rows.find((r) => r.slug === 'ops/def-v1')?.superseded_by).toBe('ops/def-v2');

    const cleanRows = await hybridSearch(engine, 'clean control billing cadence monthly standard workspace', { limit: 5, useCache: false, _embeddingOptedOut: true });
    const clean = cleanRows.find((r) => r.slug === 'ops/clean-control');
    expect(clean).toBeDefined();
    expect(clean?.superseded).toBeUndefined();
  });

  test('11. COO Ruling 259117000258445312: inaccessible correction non-leak (bit-for-bit identical) + mixed accessible/inaccessible chain', async () => {
    await putSealedPage(
      'ops/acl-orig',
      'Public Baseline Rule',
      'Public rule sentinel-acl-404 sets retry window to 15 seconds.',
      { date: '2026-01-01T00:00:00Z' },
    );

    // Capture exact output BEFORE the inaccessible private correction exists
    const beforePriv = await withCallerAccess({ identity: ['member:bob'] }, () =>
      hybridSearch(engine, 'sentinel-acl-404 retry window', {
        limit: 5,
        excludePrivate: true,
        requireSafeChunks: true,
        useCache: false,
        _embeddingOptedOut: true,
      }),
    );

    // Insert an inaccessible private correction targeting ops/acl-orig
    await putSealedPage(
      'ops/acl-secret-override',
      'Restricted Override Secret',
      'Private override sets retry window to 999 seconds.',
      { date: '2026-01-10T00:00:00Z', readableBy: ['member:alice'] },
    );
    await engine.addLink('ops/acl-secret-override', 'ops/acl-orig', 'private override', 'supersedes', 'frontmatter', 'ops/acl-secret-override');
    _resetSupersedeProbeForTests();

    const afterPriv = await withCallerAccess({ identity: ['member:bob'] }, () =>
      hybridSearch(engine, 'sentinel-acl-404 retry window', {
        limit: 5,
        excludePrivate: true,
        requireSafeChunks: true,
        useCache: false,
        _embeddingOptedOut: true,
      }),
    );

    // Bit-for-bit identical output for Bob: zero leak, zero demotion, zero annotation
    expect(afterPriv).toEqual(beforePriv);
    expect(afterPriv[0]?.superseded).toBeUndefined();
    expect(afterPriv[0]?.superseded_by).toBeUndefined();
    expect(JSON.stringify(afterPriv)).not.toContain('acl-secret-override');

    // Positive control: authorized caller Alice sees that the private override replaced the page
    const alicePriv = await withCallerAccess({ identity: ['member:alice'] }, () =>
      hybridSearch(engine, 'sentinel-acl-404 retry window', {
        limit: 5,
        excludePrivate: true,
        requireSafeChunks: true,
        useCache: false,
        _embeddingOptedOut: true,
      }),
    );
    expect(alicePriv.find((r) => r.slug === 'ops/acl-orig')?.superseded_by).toBe('ops/acl-secret-override');

    // Mixed chain: v1 (public) <- v2 (public) <- v3 (private to alice): bob is told of v2 and NEVER of v3
    await putSealedPage('ops/mix-v1', 'Mix V1', 'Mixed chain token prism-mix-808 value A.', { date: '2026-01-01T00:00:00Z' });
    await putSealedPage('ops/mix-v2', 'Mix V2', 'Public active value B.', { date: '2026-01-05T00:00:00Z' });
    await putSealedPage('ops/mix-v3-priv', 'Mix V3 Secret', 'Private secret value C.', { date: '2026-01-10T00:00:00Z', readableBy: ['member:alice'] });
    await engine.addLink('ops/mix-v2', 'ops/mix-v1', '', 'supersedes', 'frontmatter', 'ops/mix-v2');
    await engine.addLink('ops/mix-v3-priv', 'ops/mix-v2', '', 'supersedes', 'frontmatter', 'ops/mix-v3-priv');

    const bobMix = await withCallerAccess({ identity: ['member:bob'] }, () =>
      hybridSearch(engine, 'prism-mix-808', {
        limit: 5,
        excludePrivate: true,
        requireSafeChunks: true,
        useCache: false,
        _embeddingOptedOut: true,
      }),
    );
    expect(bobMix.find((r) => r.slug === 'ops/mix-v1')?.superseded_by).toBe('ops/mix-v2');
    expect(JSON.stringify(bobMix)).not.toContain('mix-v3-priv');
  });

  test('13. Opus 5.5 since + --anchor lower-bound fix: older anchor entity resolves and traverses into in-window neighbors while blocking future nodes', async () => {
    await putSealedPage('people/anchor-alice', 'Alice Anchor', 'Alice is engineering lead created in 2025.', { date: '2025-01-10T00:00:00Z' });
    await putSealedPage('notes/old-2025', 'Old 2025 Note', 'Old project note from 2025.', { date: '2025-02-01T00:00:00Z' });
    await putSealedPage('notes/in-window-2026', 'In-Window 2026 Note', 'Recent June 2026 architecture update for Alice.', { date: '2026-06-15T00:00:00Z' });
    await putSealedPage('notes/future-2026', 'Future 2026 Note', 'Post-cutoff August 2026 roadmap for Alice.', { date: '2026-08-20T00:00:00Z' });

    await engine.addLink('people/anchor-alice', 'notes/old-2025', '', 'related', 'markdown', 'notes/old-2025');
    await engine.addLink('people/anchor-alice', 'notes/in-window-2026', '', 'related', 'markdown', 'notes/in-window-2026');
    await engine.addLink('people/anchor-alice', 'notes/future-2026', '', 'related', 'markdown', 'notes/future-2026');

    const gathered = await runGather(engine, {
      question: 'Alice architecture updates',
      anchor: 'people/anchor-alice',
      since: '2026-06-01',
      until: '2026-06-30',
      windowSource: 'caller',
      remote: false,
    });

    expect(gathered.warnings).not.toContain('ANCHOR_PAGE_NOT_FOUND');
    expect(gathered.graphSlugs).toContain('people/anchor-alice');
    expect(gathered.graphSlugs).toContain('notes/in-window-2026');
    expect(gathered.graphSlugs).not.toContain('notes/old-2025');
    expect(gathered.graphSlugs).not.toContain('notes/future-2026');
  });

  test('15. relationalRetrieval stays off under --until (#12044)', async () => {
    await putSealedPage(
      'people/rel-alice-example',
      'Rel Alice Example',
      'Rel Alice Example leads engineering architecture.',
      { type: 'person', date: '2026-01-05T00:00:00Z' },
    );
    await putSealedPage(
      'companies/rel-acme-pre',
      'Rel Acme Pre',
      'Rel Acme Pre builds distributed consensus engines.',
      { type: 'company', date: '2026-01-06T00:00:00Z' },
    );
    await putSealedPage(
      'companies/rel-beta-post',
      'Rel Beta Post',
      'Rel Beta Post launched after the cutoff.',
      { type: 'company', date: '2026-06-15T00:00:00Z' },
    );
    await engine.addLink('people/rel-alice-example', 'companies/rel-acme-pre', 'works at', 'works_at', 'markdown', 'people/rel-alice-example');
    await engine.addLink('people/rel-alice-example', 'companies/rel-beta-post', 'joined later', 'works_at', 'markdown', 'companies/rel-beta-post');

    let metaOff: Record<string, unknown> | null = null;
    await hybridSearch(engine, 'Where does Rel Alice Example work?', {
      limit: 5,
      until: '2026-03-01',
      useCache: false,
      relationalRetrieval: true,
      relationalPlanner: true,
      _embeddingOptedOut: true,
      onRelationalMeta: (m) => { metaOff = m as unknown as Record<string, unknown>; },
    });
    expect(metaOff).toBeNull();
  });

  test('18. search(match="keyword") surfaces supersede_chain_truncated in retrieval meta.degraded on >8-hop chains', async () => {
    for (let i = 1; i <= 10; i++) {
      await putSealedPage(
        `ops/kw-chain-${i}`,
        `KW Chain ${i}`,
        i === 1 ? 'Unique kwchain777 anchor document.' : `KW chain step ${i} revision.`,
        { date: `2026-01-${String(i).padStart(2, '0')}T00:00:00Z` },
      );
      if (i > 1) {
        await engine.addLink(`ops/kw-chain-${i}`, `ops/kw-chain-${i - 1}`, '', 'supersedes', 'frontmatter', `ops/kw-chain-${i}`);
      }
    }
    const capturedMeta: Record<string, unknown> = {};
    const ctx = {
      engine,
      config: { engine: 'pglite' as const, brains: {} },
      brainName: 'default',
      remote: false,
      emitResponseMeta: (k: string, v: unknown) => { capturedMeta[k] = v; },
    } as unknown as Parameters<typeof operationsByName.search.handler>[0];

    await operationsByName.search.handler(ctx, { query: 'kwchain777', match: 'keyword', use_cache: false });
    const degraded = ((capturedMeta.retrieval as { degraded?: Array<{ stage: string; reason: string }> } | undefined)?.degraded) ?? [];
    expect(degraded).toContainEqual({ stage: 'supersede_chain_truncated', reason: 'bounds_exceeded' });
  });

  test('21. Write-map read classification, and usesLegacySupersedingSlugs through Proxy wrappers and own overrides', async () => {
    // Part A: the write map classifies supersedingPageEdges as read_name
    expect(READ_ONLY_MEMBERS.has('supersedingPageEdges')).toBe(true);
    expect(memberKind('supersedingPageEdges')).toBe('read_name');

    // Part B: Proxy wrappers (deadlineBoundEngine and a bound-method Proxy) do not trigger legacy downgrade
    const deadlined = deadlineBoundEngine(engine);
    expect(usesLegacySupersedingSlugs(deadlined)).toBe(false);
    const boundProxy = new Proxy(engine, {
      get(target, prop, receiver) {
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
    expect(usesLegacySupersedingSlugs(boundProxy)).toBe(false);
    const patched = Object.assign(Object.create(engine), {
      supersedingPageSlugs: async () => new Map<number, string>(),
    });
    expect(usesLegacySupersedingSlugs(patched)).toBe(true);

    // Part C: an engine carrying its own supersedingPageEdges, or a restored proto assignment, is not legacy
    const ownerIpcLike = Object.assign(Object.create(engine), {
      supersedingPageSlugs: async () => new Map<number, string>(),
      supersedingPageEdges: async () => [] as SupersedingEdgeRow[],
    });
    expect(usesLegacySupersedingSlugs(ownerIpcLike)).toBe(false);
    const restoredProto = Object.assign(Object.create(engine), {
      supersedingPageSlugs: Object.getPrototypeOf(engine).supersedingPageSlugs,
    });
    expect(usesLegacySupersedingSlugs(restoredProto)).toBe(false);
  });

  test('24. A quarantined replacement never demotes a result, and a 24:00:00Z --until bound rolls over cleanly', async () => {
    // Part A: local unrestricted search never bridges through or demotes via a quarantined superseder
    await putSealedPage('ops/q-old', 'Q Old', 'Unique quarbridge881 live note.', { date: '2026-01-01T00:00:00Z' });
    await putSealedPage('ops/q-quar', 'Q Quarantined', 'Quarantined intermediate page.', {
      date: '2026-01-02T00:00:00Z',
    });
    await engine.executeRaw(
      `UPDATE pages SET frontmatter = frontmatter || '{"quarantine": {"reason": "spam"}}'::jsonb WHERE slug = 'ops/q-quar'`,
    );
    await putSealedPage('ops/q-live', 'Q Live', 'Live page superseding quarantined page.', { date: '2026-01-03T00:00:00Z' });
    await engine.addLink('ops/q-quar', 'ops/q-old', '', 'supersedes', 'frontmatter', 'ops/q-quar');
    await engine.addLink('ops/q-live', 'ops/q-quar', '', 'supersedes', 'frontmatter', 'ops/q-live');
    const qRows = await hybridSearch(engine, 'quarbridge881', {
      limit: 5,
      useCache: false,
      _embeddingOptedOut: true,
    });
    expect(qRows[0]?.slug).toBe('ops/q-old');
    expect(qRows[0]?.superseded).toBeUndefined();
    expect(qRows.some((r) => r.slug === 'ops/q-live')).toBe(false);

    // Part B: valid ISO 24:00:00Z --until bound rolls over cleanly and out-of-range / invalid 24:* bounds fail uniformly
    const midnightRows = await hybridSearch(engine, 'refund policy', {
      limit: 5,
      until: '2026-01-15T24:00:00Z',
      useCache: false,
      _embeddingOptedOut: true,
    });
    expect(Array.isArray(midnightRows)).toBe(true);
    const { parseStrictUtcMicros, strictUtcCutoffDay } = await import('../src/core/link-validity.ts');
    const { resolveDateBoundary } = await import('../src/core/search/date-bounds.ts');
    expect(parseStrictUtcMicros('2026-01-15T24:00:00Z').iso).toBe('2026-01-16T00:00:00Z');
    expect(parseStrictUtcMicros('2026-01-15T24:00:00.000000Z').iso).toBe('2026-01-16T00:00:00Z');
    expect(parseStrictUtcMicros('2026-12-31T24:00:00Z').iso).toBe('2027-01-01T00:00:00Z');
    expect(strictUtcCutoffDay('2026-01-15T24:00:00Z', false)).toBe('2026-01-15');
    expect(strictUtcCutoffDay('2026-01-15T24:00:00Z', true)).toBe('2026-01-16');
    for (const bad of ['2026-01-15T24:00:01Z', '2026-01-15T24:01:00Z', '2026-01-15T24:00:00.000001Z', '2026-01-15T25:00:00Z', '9999-12-31T24:00:00Z']) {
      expect(() => parseStrictUtcMicros(bad)).toThrow(TypeError);
    }
    expect(() => resolveDateBoundary('9999-12-31T24:00:00Z', 'until')).toThrow(/invalid|range|ISO-8601/i);
    expect(() => resolveDateBoundary('0001-01-01T00:00:00+05:00', 'since')).toThrow(/invalid|range|ISO-8601/i);
  });

  test('25. A remote search demotes a page whose replacement has legacy chunks', async () => {
    // chunker_version=3 on the replacement: the old page is still demoted under excludePrivate/requireSafeChunks
    await putSealedPage('ops/legacy-old', 'Legacy Old Runbook', 'Unique legacy-chunked runbook marker xylophone-v1.', { date: '2026-01-01T00:00:00Z' });
    const newId = await putSealedPage('ops/legacy-new', 'Legacy New Runbook', 'Updated runbook xylophone-v2 without old token.', { date: '2026-02-01T00:00:00Z' });
    await engine.executeRaw('UPDATE pages SET chunker_version = 3 WHERE id = $1', [newId]);
    await engine.addLink('ops/legacy-new', 'ops/legacy-old', '', 'supersedes', 'frontmatter', 'ops/legacy-new');

    const offRemote = await hybridSearch(engine, 'xylophone-v1', {
      limit: 5,
      useCache: false,
      excludePrivate: true,
      requireSafeChunks: true,
      _embeddingOptedOut: true,
    });
    const oldOff = offRemote.find((r) => r.slug === 'ops/legacy-old');
    expect(oldOff?.superseded).toBe(true);
    expect(oldOff?.superseded_by).toBe('ops/legacy-new');
  });

  test('26. Keyword rows ignore a quarantined replacement and an edge whose author page was deleted', async () => {
    // Unrestricted local stampKeywordSupersession ignores quarantined bridge and soft-deleted origin
    await putSealedPage('ops/kw-q-old', 'KW Q Old', 'Unique kwquar771 active runbook.', { date: '2026-01-01T00:00:00Z' });
    await putSealedPage('ops/kw-q-quar', 'KW Q Quar', 'Quarantined bridge.', { date: '2026-01-02T00:00:00Z' });
    await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"quarantine": {"reason": "spam"}}'::jsonb WHERE slug = 'ops/kw-q-quar'`);
    await putSealedPage('ops/kw-q-live', 'KW Q Live', 'Live leaf after quarantine.', { date: '2026-01-03T00:00:00Z' });
    await engine.addLink('ops/kw-q-quar', 'ops/kw-q-old', '', 'supersedes', 'frontmatter', 'ops/kw-q-quar');
    await engine.addLink('ops/kw-q-live', 'ops/kw-q-quar', '', 'supersedes', 'frontmatter', 'ops/kw-q-live');
    const kwQ = await engine.searchKeyword('kwquar771', { limit: 5 });
    await stampKeywordSupersession(engine, kwQ, { excludePrivate: false, requireSafeChunks: false });
    expect(kwQ[0]?.superseded).toBeUndefined();

    await putSealedPage('ops/kw-orig-old', 'KW Orig Old', 'Unique kworig772 policy.', { date: '2026-01-01T00:00:00Z' });
    await putSealedPage('ops/kw-orig-new', 'KW Orig New', 'Newer policy.', { date: '2026-01-02T00:00:00Z' });
    await putSealedPage('ops/kw-orig-author', 'KW Orig Author', 'Deleted origin page.', { date: '2026-01-02T00:00:00Z' });
    await engine.addLink('ops/kw-orig-new', 'ops/kw-orig-old', '', 'supersedes', 'frontmatter', 'ops/kw-orig-author');
    await engine.softDeletePage('ops/kw-orig-author');
    const kwOrig = await engine.searchKeyword('kworig772', { limit: 5 });
    await stampKeywordSupersession(engine, kwOrig, { excludePrivate: false, requireSafeChunks: false });
    expect(kwOrig[0]?.superseded).toBeUndefined();
  });

});
