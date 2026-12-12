/**
 * C1 carry parity: the reads and seals a fresh Rust brain reaches on import, search, get and recall, on every arm
 * (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts): page trust rows, the
 * case-sensitive alias rows, the notifier coverage probe, the unsealed-page probe with the import seal, the cycle lock
 * rows, the owner-only trigger state, the extracted-events probe and the held fence cells.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each member returns the same value on every arm, with a positive effect and a control in each case.
 *  - Regression: on a Rust brain each member stopped with a typed `engine_capability_missing`, so import, search, get
 *    and recall stopped on the first one they reached, or a caller's catch read the refusal as "nothing".
 *  - Why existing coverage misses it: the families' parity files count a Rust refusal as an expected stop.
 *  - Seam: none. Real engines, typed members; setup the public surface lacks uses SQL on the SQL arms and the native
 *    store on the Rust arm.
 *
 * Strict: a typed `engine_capability_missing` anywhere in a case is a failure, and the completion check below proves
 * every selected arm reached every member.
 */
import { afterAll, describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { CHRONICLE_EXTRACTOR_VERSION } from '../../src/core/chronicle/contract.ts';
import { SAFE_FENCE_CHUNKER_VERSION } from '../../src/core/search/safe-chunks.ts';
import { createSource, parityArms, sorted } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['readPageTrustRows', 'resolveCaseSensitiveAliases', 'hasNotifierCoverage', 'hasUnsealedPages', 'sealImportedPage',
  'readCycleLocks', 'ownerOnlyMarkTriggers', 'hasExtractedEvents', 'listHeldFenceCells'] as const;

/** The engine, with each member call recorded as reached on success and a typed refusal turned into a failure (transactions included). */
function strict(engine: BrainEngine, backend: string): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if (prop === 'transaction' && typeof args[0] === 'function') {
          const run = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => run(wrap(tx)), ...args.slice(1)];
        }
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (!(result instanceof Promise)) return result;
        return result.then(done => { reached.add(`${backend}:${prop}`); return done; }, (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${prop}: typed refusal is a parity failure`);
          throw error;
        });
      };
    },
  });
  return wrap(engine);
}

afterAll(() => {
  for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true);
});

const native = (engine: BrainEngine, member: string) => (engine as unknown as RustEngine).openStore(member).brain;
const note = (title: string, type = 'note') => ({ type: type as 'note', title, compiled_truth: 'body', timeline: '' });

describe('c1 carry parity: reads and seals', () => {
  parityTest('readPageTrustRows reads pages by id (deleted ones too) and by key (a deleted page only with includeDeleted), a guest source flagged', {
    methods: ['putPage', 'softDeletePage', 'readPageTrustRows'],
  }, async (raw, backend) => {
    const e = strict(raw, backend);
    await createSource(raw, backend as never, 'guest-a', { guest: true });
    const a = await e.putPage('notes/a', note('A'));
    const b = await e.putPage('notes/b', note('B'));
    const g = await e.putPage('notes/g', note('G'), { sourceId: 'guest-a' });
    await e.softDeletePage('notes/b');
    const label: Record<string, string> = { [String(a.id)]: 'a', [String(b.id)]: 'b', [String(g.id)]: 'g' };
    const view = (rows: Awaited<ReturnType<BrainEngine['readPageTrustRows']>>) =>
      sorted(rows.map(r => ({ ...r, id: label[String(r.id)] ?? `unlabelled:${r.id}` })), r => `${r.byId}|${r.source_id}|${r.slug}`);
    const keys = [{ source_id: 'default', slug: 'notes/a' }, { source_id: 'default', slug: 'notes/b' }, { source_id: 'guest-a', slug: 'notes/g' },
      { source_id: 'default', slug: 'notes/missing' }];
    const live = view(await e.readPageTrustRows({ ids: [Number(a.id), Number(b.id), 999999], keys }));
    const withDeleted = view(await e.readPageTrustRows({ ids: [Number(b.id)], keys: [{ source_id: 'default', slug: 'notes/b' }], includeDeleted: true }));
    const none = await e.readPageTrustRows({});
    expect(live.map(r => `${r.id}:${r.byId}:${r.guest}`)).toEqual(['a:false:false', 'g:false:true', 'a:true:false', 'b:true:false']);
    expect(withDeleted.map(r => `${r.id}:${r.byId}`)).toEqual(['b:false', 'b:true']);
    expect(none).toEqual([]);
    return { live, withDeleted, none };
  });

  parityTest('resolveCaseSensitiveAliases returns the case-sensitive derived rows of the asked sources, by source, slug, alias', {
    methods: ['putPage', 'replaceDerivedAliases', 'resolveCaseSensitiveAliases'],
  }, async (raw, backend) => {
    const e = strict(raw, backend);
    await createSource(raw, backend as never, 'other');
    await e.putPage('companies/widget-co', note('Widget Co', 'company'));
    await e.putPage('companies/acme-example', note('Acme Example', 'company'));
    await e.putPage('companies/widget-co', note('Widget Co', 'company'), { sourceId: 'other' });
    await e.replaceDerivedAliases('companies/widget-co', 'default', [
      { alias_norm: 'wgco', origin: 'declared', case_sensitive: true, alias_text: 'WGCO' },
      { alias_norm: 'copper fox', origin: 'declared', case_sensitive: false, alias_text: 'Copper Fox' },
    ]);
    await e.replaceDerivedAliases('companies/acme-example', 'default', [{ alias_norm: 'wgco', origin: 'declared', case_sensitive: true, alias_text: 'WgCo' }]);
    await e.replaceDerivedAliases('companies/widget-co', 'other', [{ alias_norm: 'wgco', origin: 'declared', case_sensitive: true, alias_text: 'WGCO' }]);
    const found = await e.resolveCaseSensitiveAliases(['wgco', 'copper fox', 'none'], ['default']);
    const both = await e.resolveCaseSensitiveAliases(['wgco'], ['other', 'default']);
    const empty = [await e.resolveCaseSensitiveAliases([], ['default']), await e.resolveCaseSensitiveAliases(['wgco'], [])];
    expect(found.map(r => `${r.slug}:${r.alias_text}`)).toEqual(['companies/acme-example:WgCo', 'companies/widget-co:WGCO']);
    expect(both).toHaveLength(3);
    expect(empty).toEqual([[], []]);
    return { found, both, empty };
  });

  parityTest('hasNotifierCoverage is false on a fresh brain and true once a source has a coverage record', {
    methods: ['hasNotifierCoverage'],
  }, async (raw, backend) => {
    const e = strict(raw, backend);
    await createSource(raw, backend as never, 'alpha', {}, '/srv/brain/alpha');
    const before = await e.hasNotifierCoverage();
    const coverage = { head: 'abc123', mode: 'poll', ownerHostId: 'host-b', ownerKind: 'serve', ownerPid: 4242 };
    if (backend === 'rust') await native(raw, 'hasNotifierCoverage').writeNotifierCoverage('alpha', coverage);
    else await raw.executeRaw(`INSERT INTO sync_notifier_sources (source_id, source_incarnation, observed_head, observed_at, detection_mode, owner_host_id, owner_kind, owner_pid, owner_seen_at, updated_at)
      SELECT s.id, s.incarnation::text, $2, now(), $3, $4, $5, $6, now(), now() FROM sources s WHERE s.id = $1`,
    ['alpha', coverage.head, coverage.mode, coverage.ownerHostId, coverage.ownerKind, coverage.ownerPid]);
    const after = await e.hasNotifierCoverage();
    expect({ before, after }).toEqual({ before: false, after: true });
    return { before, after };
  });

  parityTest('hasUnsealedPages finds a page sealed below the chunker fence until a seal at the fence, under the type and prefix filters', {
    methods: ['putPage', 'sealImportedPage', 'hasUnsealedPages'],
  }, async (raw, backend) => {
    const e = strict(raw, backend);
    await e.putPage('notes/seal', note('Seal'));
    const probe = async () => ({
      all: await e.hasUnsealedPages({}),
      source: await e.hasUnsealedPages({ sourceId: 'default' }),
      noSource: await e.hasUnsealedPages({ sourceIds: [] }),
      otherType: await e.hasUnsealedPages({ types: ['person'] }),
      noteType: await e.hasUnsealedPages({ types: ['note'] }),
      prefixed: await e.hasUnsealedPages({ excludeSlugPrefixes: ['notes/'] }),
    });
    const fresh = await probe();
    const seal = (chunkerVersion: number, slug = 'notes/seal') => e.sealImportedPage(slug, { sourceId: 'default', revision: null, timelineText: '', chunkerVersion });
    const below = await seal(SAFE_FENCE_CHUNKER_VERSION - 1);
    const belowProbe = await probe();
    const at = await seal(SAFE_FENCE_CHUNKER_VERSION);
    const atProbe = await probe();
    const missing = await seal(SAFE_FENCE_CHUNKER_VERSION, 'notes/missing');
    expect(belowProbe).toEqual({ all: true, source: true, noSource: false, otherType: false, noteType: true, prefixed: false });
    expect(atProbe).toEqual({ all: false, source: false, noSource: false, otherType: false, noteType: false, prefixed: false });
    expect({ sealed: below !== null && at !== null && below.id === at.id, missing }).toEqual({ sealed: true, missing: null });
    return { fresh, belowProbe, atProbe, sealed: below?.id === at?.id, missing };
  });

  parityTest('readCycleLocks reads a lease by id, by ids, the stale ones and all of them', {
    methods: ['acquireCycleLock', 'readCycleLocks'],
  }, async (raw, backend) => {
    const e = strict(raw, backend);
    const lease = (pid: number, token: string, ttlMinutes: number) => ({ holderPid: pid, holderHost: `host-${pid}`, acquisitionToken: token, ttlMinutes, stealGraceSeconds: 0 });
    await e.acquireCycleLock('gbrain-fs:live', lease(101, '00000000-0000-4000-8000-00000000000a', 30));
    await e.acquireCycleLock('gbrain-fs:stale', lease(102, '00000000-0000-4000-8000-00000000000b', -1));
    const view = (rows: Awaited<ReturnType<BrainEngine['readCycleLocks']>>) => sorted(rows.map(r => ({
      id: r.id, holder_pid: r.holder_pid, holder_host: r.holder_host, token: r.acquisition_token,
      dated: [r.acquired_at, r.ttl_expires_at, r.last_refreshed_at].every(d => d instanceof Date || typeof d === 'string'),
    })), r => r.id);
    const byId = view(await e.readCycleLocks({ by: 'id', lockId: 'gbrain-fs:live' }));
    const byIds = view(await e.readCycleLocks({ by: 'ids', lockIds: ['gbrain-fs:stale', 'gbrain-fs:none'] }));
    const stale = view(await e.readCycleLocks({ by: 'stale' }));
    const all = view(await e.readCycleLocks({ by: 'all' }));
    const none = await e.readCycleLocks({ by: 'id', lockId: 'gbrain-fs:none' });
    expect(all.map(r => r.id)).toEqual(['gbrain-fs:live', 'gbrain-fs:stale']);
    expect({ byId: byId.map(r => r.id), byIds: byIds.map(r => r.id), stale: stale.map(r => r.id), none })
      .toEqual({ byId: ['gbrain-fs:live'], byIds: ['gbrain-fs:stale'], stale: ['gbrain-fs:stale'], none: [] });
    return { byId, byIds, stale, all, none };
  });

  parityTest('ownerOnlyMarkTriggers reports no missing trigger and open lineage on a fresh brain, read and ensured', {
    methods: ['ownerOnlyMarkTriggers'],
  }, async (raw, backend) => {
    const e = strict(raw, backend);
    const read = await e.ownerOnlyMarkTriggers();
    const ensured = await e.ownerOnlyMarkTriggers({ ensure: true });
    const view = (s: typeof read) => ({ missing: s.missing, closed: s.closed, rowSecurity: s.rowSecurity, held: s.held, unflagged: s.unflagged,
      deniedLogins: s.deniedLogins, closedLogins: s.closedLogins });
    expect([view(read), view(ensured)]).toEqual([0, 1].map(() => ({ missing: [], closed: false, rowSecurity: false, held: false, unflagged: false, deniedLogins: [], closedLogins: [] })));
    return [view(read), view(ensured)];
  });

  parityTest('hasExtractedEvents is true only for an extracted chronicle row of the page that carries event hashes', {
    methods: ['putPage', 'upsertChronicleRow', 'chronicleStore', 'hasExtractedEvents'],
  }, async (raw, backend) => {
    const e = strict(raw, backend);
    const p = await e.putPage('daily/2026-01-02', note('Day'));
    const q = await e.putPage('daily/2026-01-03', note('Other day'));
    const pageId = Number(p.id);
    const row = (id: number, slug: string, hash: string) => ({ sourceId: 'default', pageId: id, contentHash: hash, extractorVersion: CHRONICLE_EXTRACTOR_VERSION, slug,
      state: 'pending', reason: null, trigger: 'auto', principalKind: null, principalId: null, requestId: null, noExtract: false, nextAttemptAt: null });
    await e.upsertChronicleRow(row(pageId, p.slug, 'hash-p'));
    await e.upsertChronicleRow(row(Number(q.id), q.slug, 'hash-q'));
    const pending = await e.hasExtractedEvents('default', pageId);
    const store = await e.chronicleStore();
    const finish = (eventHashes: string[] | null) => ({ state: 'extracted', reason: null, nextAttemptAt: null, unpriced: null, eventSlugs: eventHashes ? ['events/e1'] : null,
      eventHashes, attempt: 0, judgeInputHash: null, judgeWindowChars: null, judgeWindowHash: null, keepJudged: false, failures: 0 });
    await store.finish(['default', Number(q.id), 'hash-q', CHRONICLE_EXTRACTOR_VERSION], finish(null));
    await store.finish(['default', pageId, 'hash-p', CHRONICLE_EXTRACTOR_VERSION], finish(['h1']));
    const extracted = await e.hasExtractedEvents('default', pageId);
    const noHashes = await e.hasExtractedEvents('default', Number(q.id));
    const otherSource = await e.hasExtractedEvents('other', pageId);
    expect({ pending, extracted, noHashes, otherSource }).toEqual({ pending: false, extracted: true, noHashes: false, otherSource: false });
    return { pending, extracted, noHashes, otherSource };
  });

  parityTest('listHeldFenceCells names each held cell once, by row number, restatement and cut claim', {
    methods: ['insertFacts', 'expireFact', 'listHeldFenceCells'],
  }, async (raw, backend) => {
    const e = strict(raw, backend);
    const SLUG = 'people/held-example';
    const OTHER = 'people/other-example';
    const fact = (slug: string, row_num: number, text: string, visibility: 'world' | 'private') =>
      ({ fact: text, entity_slug: slug, source_markdown_slug: slug, row_num, kind: 'fact' as const, visibility, source: 'fence' });
    const { ids } = await e.insertFacts([
      fact(SLUG, 1, 'Ana lives in Lima', 'world'),
      fact(SLUG, 2, 'Ana keeps bees tapirheld', 'private'),
      fact(SLUG, 4, 'Ana paints', 'world'),
      fact(SLUG, 5, 'Ana sings opera', 'private'),
      fact(SLUG, 6, 'Ana paints', 'private'),
      fact(SLUG, 7, 'Ana walks dogs daily', 'private'),
      fact(SLUG, 8, 'Ana rode horses', 'private'),
      fact(OTHER, 3, 'Ana lives in Lima', 'private'),
    ] as never, { source_id: 'default' });
    await e.expireFact(ids[6]!);
    const key = (slug: string, rowNum: number, claim: string, partial = false) => ({ sourceId: 'default', slug, rowNum, claim, partial });
    const found = await e.listHeldFenceCells([
      key(SLUG, 1, 'Ana lives in Lima'),
      key(SLUG, 2, 'Ana keeps bees tapirheld'),
      key(SLUG, 2, 'Ana keeps bees tapirheld', true),
      key(SLUG, 3, 'Ana sings opera'),
      key(SLUG, 4, 'Ana paints'),
      key(SLUG, 8, 'Ana rode horses'),
      key(SLUG, 10, 'Ana walks'),
      key(SLUG, -1, 'Ana walks', true),
      key(OTHER, 2, 'Ana keeps bees tapirheld'),
      key(OTHER, 3, 'Ana lives in Lima'),
      { sourceId: 'source-b', slug: SLUG, rowNum: 2, claim: 'Ana keeps bees tapirheld', partial: false },
    ]);
    const cells = sorted(found.map((f) => `${f.source_id}|${f.slug}|${f.row_num}|${f.claim}`));
    expect(cells).toEqual(sorted([
      `default|${SLUG}|2|Ana keeps bees tapirheld`,
      `default|${SLUG}|3|Ana sings opera`,
      `default|${SLUG}|-1|Ana walks`,
      `default|${OTHER}|3|Ana lives in Lima`,
    ]));
    const empty = await e.listHeldFenceCells([]);
    expect(empty).toEqual([]);
    return { cells, empty };
  });
});
