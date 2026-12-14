/**
 * C1 item 4 (EMBER-journal-4-46/-47): the embedding effect path's claim renewal and the effect pass's upkeep reads on a
 * Rust brain.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `renewEffectClaim` is a served Rust store member (store-members/effect-worker.ts, one `settleEffect` call,
 *    a WRITE member) and answers as RENEW_EFFECT_CLAIM_SQL does: true only for a running effect under its own token with
 *    no recovery, and it moves the claim's expiry. persistence/effects.ts sends no raw SQL for the source-scan cursor
 *    (`nextScanSlug`), the recovery check (`effectRecovering`), the source membership read (`readSourceMembership`) or
 *    the skipped-target write (`recordSkippedTarget`); the upkeep store serves the three upkeep statements outside the
 *    managed_persistence hold, so the production (unlifted) Rust engine answers them as PGLite and Postgres do.
 *  - Regression: on Rust the renewal was refused (no store member), so an embedding claim lapsed while the provider
 *    worked; the four raw statements were refused (raw_sql), so a source_changed failure stopped at a refusal instead of
 *    settling, and a source scan never advanced.
 *  - Behaviour change, Postgres only: the source-scan cursor orders and compares slugs under COLLATE "C" (byte order).
 *    On a database whose default collation is not C the scan visits slugs in a different order; each slug is still
 *    visited exactly once and the order never reaches output (the case below shows both orders on pg17 en_US.utf8).
 *  - Why existing coverage misses it: persistence-embedding-effects runs PGLite and Postgres only;
 *    persistence-upkeep-direct pins the statements with the hold lifted on Rust.
 *  - Seams: the walk case wraps the arm's engine in a TEST-ONLY Proxy that answers carry's three reads
 *    (readSegmentedEmbedPage, readPageIndexingState, readPageEmbeddingBudget) on the Rust arm only, because journal does
 *    not serve them (carry serves the first at e2ead419d9; items 3c and 3d own the other two). It is not a production
 *    path. Everything else is the arm's real engine.
 *
 * Strict: the file's Rust tally pin fails when any parity case ends on a typed refusal.
 */
import { describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { RENEW_EFFECT_CLAIM_SQL } from '../../src/core/engine-sql/persistence-effect-worker.ts';
import { PERSISTENCE_UPKEEP_SQL } from '../../src/core/engine-sql/persistence-upkeep.ts';
import { WRITE_MEMBERS } from '../../src/core/rust-engine/member-access.ts';
import * as effectWorker from '../../src/core/rust-engine/store-members/effect-worker.ts';
import { STORE_MEMBERS } from '../../src/core/rust-engine/store-members/index.ts';
import { submissionAuthority } from '../../src/core/persistence/authority.ts';
import { admitWrite, claimNextWrite } from '../../src/core/persistence/journal.ts';
import { localHostId, registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { preparePageMutation } from '../../src/core/persistence/page-prepare.ts';
import { publishMutation } from '../../src/core/persistence/coordinator.ts';
import { runPersistenceEffects } from '../../src/core/persistence/effects.ts';
import type { PersistenceEffect } from '../../src/core/persistence/effect-model.ts';
import { declarePersistenceProtocol } from '../../src/core/persistence/protocol.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { archiveSource, parityArms, rustArmTally, type ParityBackend } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';

const FILE = 'test/engine-parity/c1-effect-path.test.ts';
const { parityTest } = parityArms(testBackends());
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const TOKEN = 'c5000000-0000-4000-8000-0000000000a1';
const OTHER = 'c5000000-0000-4000-8000-0000000000a2';
const client = (n: number) => `c5000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// ------------------------------------------------------------------------------------------------- statements

/** The raw statements persistence/effects.ts sent at 70eaae81bc, frozen. */
const RAW_SCAN_SQL = 'SELECT slug FROM pages WHERE source_id=$1 AND ($2::text IS NULL OR slug>$2) ORDER BY slug LIMIT 1';
const RAW_RECOVERING_SQL = 'SELECT recovery IS NOT NULL AS recovering FROM persistence_effects WHERE id=$1';
const RAW_SKIPPED_SQL = `UPDATE persistence_effects SET data=jsonb_set(data,'{skipped}',COALESCE(data->'skipped','[]'::jsonb)||$3::text::jsonb)
    WHERE id=$1 AND execution_token=$2::uuid AND jsonb_array_length(COALESCE(data->'skipped','[]'::jsonb))<$4`;

test('the statements keep their bytes; the scan cursor adds only COLLATE "C" (sha256 pins)', () => {
  expect({
    renew: sha(RENEW_EFFECT_CLAIM_SQL), scan: sha(PERSISTENCE_UPKEEP_SQL.nextScanSlug),
    recovering: sha(PERSISTENCE_UPKEEP_SQL.effectRecovering), skipped: sha(PERSISTENCE_UPKEEP_SQL.recordSkippedTarget),
  }).toEqual({
    renew: '06764e51bcbcb454a95b9702e8093471aa92035761668b76291199111ffe8bea', scan: sha(PERSISTENCE_UPKEEP_SQL.nextScanSlug),
    recovering: sha(RAW_RECOVERING_SQL), skipped: sha(RAW_SKIPPED_SQL),
  });
  expect(PERSISTENCE_UPKEEP_SQL.effectRecovering).toBe(RAW_RECOVERING_SQL);
  expect(PERSISTENCE_UPKEEP_SQL.recordSkippedTarget).toBe(RAW_SKIPPED_SQL);
  expect(PERSISTENCE_UPKEEP_SQL.nextScanSlug.replaceAll(' COLLATE "C"', '')).toBe(RAW_SCAN_SQL);
  expect(PERSISTENCE_UPKEEP_SQL.nextScanSlug.split('COLLATE "C"').length - 1).toBe(3);
});

test('effects.ts sends none of the four raw statements and calls the typed members at each site', () => {
  const src = readFileSync('src/core/persistence/effects.ts', 'utf8');
  expect(src.split(/\.executeRaw\s*[<(]/).length - 1).toBe(12);
  for (const raw of ['FROM pages WHERE source_id=$1 AND ($2::text IS NULL OR slug>$2)', 'SELECT recovery IS NOT NULL AS recovering',
    "data=jsonb_set(data,'{skipped}'", 'SELECT incarnation,archived FROM sources']) expect({ raw, found: src.includes(raw) }).toEqual({ raw, found: false });
  expect(src).toContain('slug = await (await engine.persistenceUpkeepStore()).nextScanSlug(effect.source_id, effect.data.after_slug ?? null) ?? undefined;');
  expect(src).toContain('await (await engine.persistenceUpkeepStore()).recordSkippedTarget(effect.id, effect.execution_token, JSON.stringify([target]), SKIPPED_TARGET_LIMIT);');
  expect(src).toContain('const recovering = await (await engine.persistenceUpkeepStore()).effectRecovering(effect.id);\n    const source = await engine.readSourceMembership(effect.source_id);\n    if (!recovering && (!source');
  expect(src).toContain('if (await (await engine.persistenceUpkeepStore()).effectRecovering(effect.id)) { await retryEffect(engine, effect, code, 30_000); return; }');
});

test('renewEffectClaim is the served Rust store member, a write member, and one settleEffect call', () => {
  expect(typeof (effectWorker as Record<string, unknown>).renewEffectClaim).toBe('function');
  expect((STORE_MEMBERS as Record<string, unknown>).renewEffectClaim).toBe((effectWorker as Record<string, unknown>).renewEffectClaim);
  expect(WRITE_MEMBERS.has('renewEffectClaim')).toBe(true);
  const src = readFileSync('src/core/rust-engine/store-members/effect-worker.ts', 'utf8');
  const body = src.slice(src.indexOf('export const renewEffectClaim:'));
  expect(body.slice(0, body.indexOf(';\n') + 1)).toContain("settleEffect(brain, 'renewEffectClaim', claim);");
});

test('the upkeep hold skips exactly the re-arm pair, the floor and the three effect-pass statements', () => {
  const src = readFileSync('src/core/rust-engine/store-members/persistence-upkeep.ts', 'utf8');
  const ret = src.slice(src.indexOf('return { ...heldStore(this, store)'));
  const exempt = [...ret.slice(0, ret.indexOf('};')).matchAll(/(\w+): store\.\1/g)].map(m => m[1]);
  expect(exempt).toEqual(['lockRearmableEffects', 'rearmEffect', 'floorPreparationAttempts', 'nextScanSlug', 'effectRecovering', 'recordSkippedTarget']);
});

// ------------------------------------------------------------------------------------------------- fixtures

async function request(e: BrainEngine, clientId: string, kinds: string[] = ['links']): Promise<string> {
  const source = (await e.readSourceMembership('default'))!;
  const keys = ['brain', 'principal:local_cli:effect-path'];
  await e.lockPersistenceCounters(keys);
  const row = await e.insertWriteRequest({ principalKind: 'local_cli', principalId: 'effect-path', requestId: clientId, operation: 'put_page', sourceId: 'default',
    sourceIncarnation: source.incarnation, slug: 'notes/effect-path', pageId: null, worktreeId: null, topologyGeneration: null, digest: 'e'.repeat(64),
    intent: { kind: 'put_page' }, authority: { scopes: ['write'] }, intentBytes: 100, terminalReservation: 4096, targetKind: 'page', protocolVersion: 1,
    admitterVersion: 'parity', admitterHostId: null, counterKeys: keys, clientRequestId: null, state: 'queued', deferredRefreshId: null });
  await e.transaction(tx => tx.insertPublicationEffects({ requestId: row.id, sourceId: 'default', sourceIncarnation: source.incarnation, worktreeId: null,
    revision: null, effects: kinds.map(kind => ({ kind, data: { slug: 'notes/effect-path' } })) }));
  return row.id;
}

/** Claims the next queued effect under `token`; its id. */
async function claim(e: BrainEngine, token = TOKEN): Promise<string> {
  const next = (await e.selectClaimableEffect<{ id: string }>(localHostId(), []))!;
  const row = (await e.stampEffectClaim<{ id: string }>({ id: next.id, token, ownerJson: '{"fixture":true}' }))!;
  return String(row.id);
}

/** One effect row, read back whole (FOR UPDATE inside a transaction). */
const effectRow = (e: BrainEngine, id: string) => e.transaction(tx => tx.lockEffectRow(id)) as Promise<Record<string, unknown> | null>;
const ms = (value: unknown) => (value instanceof Date ? value.getTime() : value === null || value === undefined ? null : new Date(String(value)).getTime());

/** Puts a recovery record on an effect, as a mirror publication reserves one. */
async function holdRecovery(e: BrainEngine, id: string): Promise<void> {
  await e.transaction(async tx => {
    await declarePersistenceProtocol(tx);
    await (await tx.publicationJournalStore()).growRecoveryStaging('persistence_effects', id, { v: 1, fixture: true }, 10);
  });
}

// ------------------------------------------------------------------------------------------------- renewEffectClaim

describe('engine parity: renewEffectClaim', () => {
  parityTest('the renewal answers own token, wrong token, not running and held recovery alike, and moves the expiry', {
    methods: ['renewEffectClaim', 'stampEffectClaim', 'selectClaimableEffect', 'lockEffectRow', 'completeEffectRow', 'publicationJournalStore'],
  }, async e => {
    await request(e, client(1), ['links', 'git']);
    const queued = await e.selectClaimableEffect<{ id: string }>(localHostId(), []);
    const notYet = await e.renewEffectClaim({ id: queued!.id, token: TOKEN });
    const id = await claim(e);
    const before = ms((await effectRow(e, id))!.claim_expires_at)!;
    await Bun.sleep(25);
    const own = await e.renewEffectClaim({ id, token: TOKEN });
    const afterRow = (await effectRow(e, id))!;
    const after = ms(afterRow.claim_expires_at)!;
    const lease = after - Date.now();
    const wrong = await e.renewEffectClaim({ id, token: OTHER });
    const nullToken = await e.renewEffectClaim({ id, token: null });
    const missing = await e.renewEffectClaim({ id: '987654321', token: TOKEN });
    const unchanged = ms((await effectRow(e, id))!.claim_expires_at) === after;
    const other = await claim(e);
    await holdRecovery(e, other);
    const recovering = await e.renewEffectClaim({ id: other, token: TOKEN });
    await e.completeEffectRow({ id, token: TOKEN, outcomeJson: '{}' });
    const settled = await e.renewEffectClaim({ id, token: TOKEN });
    const out = { notYet, own, moved: after > before, leaseNearTwoMinutes: lease > 110_000 && lease <= 120_000, wrong, nullToken, missing, unchanged,
      recovering, settled, state: afterRow.state, token: afterRow.execution_token };
    expect(out).toEqual({ notYet: false, own: true, moved: true, leaseNearTwoMinutes: true, wrong: false, nullToken: false, missing: false, unchanged: true,
      recovering: false, settled: false, state: 'running', token: TOKEN });
    return out;
  });
});

// ------------------------------------------------------------------------------------------------- upkeep statements, unlifted

describe('engine parity: the effect-pass upkeep statements on the production (unlifted) Rust engine', () => {
  parityTest('effectRecovering: false for a running effect, true once it holds recovery, null for an unknown id', {
    methods: ['persistenceUpkeepStore', 'publicationJournalStore'],
  }, async e => {
    await request(e, client(2));
    const id = await claim(e);
    const store = await e.persistenceUpkeepStore();
    const out = { clear: await store.effectRecovering(id), held: null as boolean | null, unknown: await store.effectRecovering('987654321') };
    await holdRecovery(e, id);
    out.held = await store.effectRecovering(id);
    expect(out).toEqual({ clear: false, held: true, unknown: null });
    return out;
  });

  parityTest('recordSkippedTarget: own token appends, a wrong token or a settled effect writes nothing, the list stops at the limit, a duplicate appends', {
    methods: ['persistenceUpkeepStore', 'lockEffectRow', 'completeEffectRow'],
  }, async e => {
    await request(e, client(3), ['links', 'git']);
    const id = await claim(e);
    const store = await e.persistenceUpkeepStore();
    const skipped = async (effect: string) => ((await effectRow(e, effect))!.data as { skipped?: unknown[] }).skipped ?? null;
    const a = JSON.stringify([{ slug: 'notes/a', reason: 'metafile' }]);
    const b = JSON.stringify([{ slug: 'notes/b', reason: 'unbound' }]);
    await store.recordSkippedTarget(id, TOKEN, a, 3);
    const own = await skipped(id);
    await store.recordSkippedTarget(id, OTHER, b, 3);
    await store.recordSkippedTarget(id, null, b, 3);
    const wrong = await skipped(id);
    await store.recordSkippedTarget(id, TOKEN, a, 3);
    const duplicate = await skipped(id);
    await store.recordSkippedTarget(id, TOKEN, b, 3);
    await store.recordSkippedTarget(id, TOKEN, b, 3);
    const atLimit = await skipped(id);
    const other = await claim(e);
    await e.completeEffectRow({ id: other, token: TOKEN, outcomeJson: '{}' });
    await store.recordSkippedTarget(other, TOKEN, a, 3);
    const settled = await skipped(other);
    await store.recordSkippedTarget('987654321', TOKEN, a, 3);
    const out = { own, wrong, duplicate, atLimit, settled };
    expect(out).toEqual({ own: [{ slug: 'notes/a', reason: 'metafile' }], wrong: [{ slug: 'notes/a', reason: 'metafile' }],
      duplicate: [{ slug: 'notes/a', reason: 'metafile' }, { slug: 'notes/a', reason: 'metafile' }],
      atLimit: [{ slug: 'notes/a', reason: 'metafile' }, { slug: 'notes/a', reason: 'metafile' }, { slug: 'notes/b', reason: 'unbound' }], settled: null });
    return out;
  });

  /**
   * Slugs whose order differs under en_US.utf8 and under C (byte order). A page slug is stored lower case, so 'notes/aB'
   * and 'notes/Ab' are the page 'notes/ab'; 'notes/a-c' and 'notes/ac' keep a pair that differs without case.
   */
  const SCAN_SLUGS = ['notes/a-b', 'notes/aB', 'notes/ab', 'notes/Ab', 'notes/a_c', 'notes/a-c', 'notes/ac'];
  const C_ORDER = ['notes/a-b', 'notes/a-c', 'notes/a_c', 'notes/ab', 'notes/ac', 'notes/zz-deleted'];

  parityTest('nextScanSlug walks every slug once in byte order, a soft-deleted page included, on every arm', {
    methods: ['persistenceUpkeepStore', 'putPage', 'softDeletePage'],
  }, async (e, backend) => {
    for (const slug of [...SCAN_SLUGS, 'notes/zz-deleted']) await e.putPage(slug, { type: 'note', title: slug, compiled_truth: slug, timeline: '' });
    expect(await e.softDeletePage('notes/zz-deleted')).toEqual({ slug: 'notes/zz-deleted' });
    const store = await e.persistenceUpkeepStore();
    const visited: string[] = [];
    for (let after: string | null = null, guard = 0; guard < 20; guard++) {
      const next: string | null = await store.nextScanSlug('default', after);
      if (next === null) break;
      visited.push(next);
      after = next;
    }
    expect(visited).toEqual(C_ORDER);
    expect(new Set(visited).size).toBe(visited.length);
    if (backend === 'postgres') {
      // The database's own order (the raw statement's) differs from the cursor's byte order on pg17 en_US.utf8.
      const dflt = (await e.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id='default' AND slug LIKE 'notes/a%' ORDER BY slug")).map(r => r.slug);
      const [{ collate }] = await e.executeRaw<{ collate: string }>('SELECT datcollate AS collate FROM pg_database WHERE datname=current_database()');
      expect({ collate, dflt }).toEqual({ collate: 'en_US.utf8', dflt: ['notes/a-b', 'notes/ab', 'notes/a-c', 'notes/a_c', 'notes/ac'] });
      expect(dflt).not.toEqual(C_ORDER.slice(0, 5));
    }
    const other = await store.nextScanSlug('missing', null);
    return { visited, other };
  });
});

// ------------------------------------------------------------------------------------------------- the effect pass

const BODY = `---\ntype: note\ntitle: Effect path\n---\n\nA plain page with no links.\n`;
const configFor = (backend: ParityBackend, embeddingDisabled = true) => ({ engine: backend, embedding_disabled: embeddingDisabled }) as unknown as GBrainConfig;
const refusalOf = (error: unknown) => {
  const err = error as { code?: string; reason?: string; message?: string } | null;
  return err ? { code: err.code, reason: err.reason, message: err.message } : null;
};

async function withHome<T>(run: () => Promise<T>): Promise<T> {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'gbrain-effect-path-')));
  try { return await withEnv({ GBRAIN_HOME: home }, run); } finally { rmSync(home, { recursive: true, force: true }); }
}

/** A remote stdio put_page of BODY, admitted, claimed and published; the committed request id. */
async function stdioPutPage(engine: BrainEngine, backend: ParityBackend, slug: string, config = configFor(backend)): Promise<string> {
  await registerLocalWriter(engine, 'stdio');
  const incarnation = String((await engine.readSourceState('default'))!.incarnation);
  const ctx = { engine, config, dryRun: false, remote: true, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
  const authority = await submissionAuthority(ctx, 'put_page', 'default', incarnation, slug);
  await admitWrite(engine, { principal: authority.principal, authority, operation: 'put_page', sourceId: 'default', sourceIncarnation: incarnation,
    slug, pageId: null, requestId: randomUUID(), callerIntent: { content: BODY }, intent: { content: BODY } } as never);
  const row = (await claimNextWrite(engine, localHostId()))!;
  return (await publishMutation(engine, row, await preparePageMutation(engine, row, config)) as { id: string }).id;
}

/** An effect row's settled fields as JSON text, key order kept; the page id becomes `own` when it is this arm's page. */
function effectRowBytes(row: PersistenceEffect, pageId: string | null): string {
  const data = row.data && typeof row.data === 'object' && 'page_id' in row.data && pageId !== null && String(row.data.page_id) === pageId
    ? { ...row.data, page_id: 'own' } : row.data;
  return JSON.stringify({ kind: row.kind, state: row.state, error_code: row.error_code, attempts: row.attempts, data, outcome: row.outcome });
}

describe('engine parity: the effect pass', () => {
  parityTest('a source archived after the write fails its links effect source_changed on every arm (recordFailure settles, nothing refuses)', {
    methods: ['readRequestEffects', 'readSourceMembership', 'persistenceUpkeepStore'], timeout: 120_000,
  }, async (e, backend) => withHome(async () => {
    try {
      const id = await stdioPutPage(e, backend, 'notes/source-changed');
      await archiveSource(e, backend, 'default');
      const pass = await runPersistenceEffects(e, configFor(backend), { hostId: localHostId() }).then(n => ({ n }), (error: unknown) => ({ error: refusalOf(error) }));
      const effects = Object.fromEntries((await e.readRequestEffects(id)).map(r => [r.kind, { state: r.state, error_code: r.error_code }]));
      expect(effects.links).toEqual({ state: 'failed', error_code: 'source_changed' });
      return { pass, effects };
    } finally {
      await disposePersistenceConsumer(e);
    }
  }));

  /** The empty page-embedding budget row (no marker, no spend). */
  const EMPTY_BUDGET = { marker: null, state: null, reason: null, embedding_signature: null, spent_usd: 0, reserved_usd: 0, cap_usd: 0, unpriced_calls: 0, reservation_window: null };
  /** TEST-ONLY answers for carry's three reads, used on the Rust arm only (journal does not serve them). */
  const CARRY_READS: Record<string, unknown> = {
    readSegmentedEmbedPage: null,
    readPageIndexingState: { chunker_version: null, corpus_generation: null, page_kind: 'markdown' },
    readPageEmbeddingBudget: EMPTY_BUDGET,
  };
  /** The members that settle an effect row by id (as c1-effect-pass-served.test.ts records them). */
  const SETTLE_MEMBERS = new Set(['advanceEffectRow', 'completeEffectRow', 'retryEffectRow', 'retryBusyEffectRow', 'requeueEffectRow', 'parkEffectRow', 'failEffectRow']);
  /**
   * TEST-ONLY: the engine (and each transaction) that records the settled effect ids and the renewals on every arm and,
   * with `carry`, answers carry's three reads; every other call is the arm's own.
   */
  function withCarryReads(target: BrainEngine, seen: { claimed: Set<string>; renewals: number }, carry: boolean): BrainEngine {
    return new Proxy(target, { get(t, prop) {
      const value = Reflect.get(t, prop, t) as unknown;
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if (carry && prop in CARRY_READS) return Promise.resolve(CARRY_READS[prop]);
        if (prop === 'renewEffectClaim') seen.renewals++;
        if (SETTLE_MEMBERS.has(prop)) seen.claimed.add(String((args[0] as { id: string | number }).id));
        if (prop === 'transaction') return (value as (...a: unknown[]) => unknown).call(t, (tx: BrainEngine) => (args[0] as (tx: BrainEngine) => unknown)(withCarryReads(tx, seen, carry)), ...args.slice(1));
        return (value as (...a: unknown[]) => unknown).apply(t, args);
      };
    } }) as BrainEngine;
  }

  parityTest('an embedding effect commits under a renewed claim; the settled rows match PGLite byte for byte (carry reads answered test-only on Rust)', {
    methods: ['lockEffectRow', 'renewEffectClaim'], timeout: 120_000,
  }, async (e, backend) => withHome(async () => {
    const { __setEffectRenewalIntervalForTests } = await import('../../src/core/persistence/effects.ts');
    const restore = __setEffectRenewalIntervalForTests(1);
    try {
      const config = configFor(backend, false);
      await stdioPutPage(e, backend, 'notes/embedded', config);
      const page = await e.getPage('notes/embedded');
      const seen = { claimed: new Set<string>(), renewals: 0 };
      const engine = withCarryReads(e, seen, backend === 'rust');
      let calls = 0;
      const embed = async (texts: string[]) => {
        calls++;
        await Bun.sleep(20); // the provider works past one renewal interval
        return texts.map(() => { const v = new Float32Array(1536); v[0] = 1; return v; });
      };
      const passes = [];
      for (let pass = 0; pass < 2; pass++) {
        passes.push(await runPersistenceEffects(engine, config, { hostId: localHostId(), embedding: { signature: 'test:model:1536', model: 'test:model', embed: embed as never } })
          .then(n => ({ n }), (error: unknown) => ({ error: refusalOf(error) })));
      }
      // The full settled rows (kind, state, error_code, attempts, data, outcome) of every effect the passes settled.
      const settled = await e.transaction(tx => Promise.all([...seen.claimed].map(claimed => tx.lockEffectRow(claimed))));
      const rows = settled.map(r => effectRowBytes(r!, page ? String(page.id) : null)).sort();
      const out = { passes, calls, renewed: seen.renewals > 0, rows };
      expect({ calls, renewed: out.renewed }).toEqual({ calls: 1, renewed: true });
      expect(rows.map(r => JSON.parse(r).state)).toEqual(['committed', 'committed']);
      return out;
    } finally {
      restore();
      await disposePersistenceConsumer(e);
    }
  }));
});

test('the Rust arm compares each case of this file, refusing and diverging on none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally(FILE);
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 6, refused: 0, diverged: 0 });
});
