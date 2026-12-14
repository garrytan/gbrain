/**
 * EFFECT-PASS-SERVED: the effect worker pass with its entry gate removed (EMBER-journal-4-12, option B).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on a Rust brain `runPersistenceEffects` runs the pass instead of refusing at its entry. A fresh stdio
 *    put_page's links effect commits with the same links and wanted rows on PGLite, Postgres and Rust. The writer slug
 *    fence (`readWriterSlugFence`) gives the same answer on every arm for a local writer and a malformed id. Three
 *    Rust-only branches keep PGLite and Postgres unchanged: a refused non-embedding effect fails at once
 *    (`recordFailure`), a refused recovery claim throws (`claimAndRecoverEffect`), and a refused cleanup is thrown after
 *    every cleanup ran (EFFECT-SWALLOW-2). A pass that fails on its own throws its own error on every arm, even when a
 *    Rust cleanup refusal is also kept. A pass that settles every effect of a request trues the request up on every arm
 *    (`listTrueUpRequests`, `trueUpReservations`, option A): a request whose page a later write moved on (its embedding
 *    effect completes as superseded before any page read) settles both effects in one pass, refuses nothing, and its
 *    reservation shrinks to the same bytes on PGLite, Postgres and Rust, with the same counter release. The settled
 *    effect rows (state, error_code, attempts, data and outcome, as JSON text with key order kept) are byte-identical on
 *    every arm, for a page that keeps its revision and for one moved on; the page id in `data` is each arm's own page.
 *  - Regression: a Rust put_page whose links effect never drains leaves mention links missing forever; a Rust pass that
 *    touched a request threw the true-up's executeRaw refusal and never gave back the reservation.
 *  - Why existing coverage misses it: the pass refused at its entry on Rust, so no case reached the worker there.
 *  - Seam: SQL-arm proofs inject a typed capability refusal with a one-member spy on the arm's own engine.
 * Named limits (Rust only): the embedding effect refuses at `readSegmentedEmbedPage` and stays queued on its retry path
 * (`queued`, `engine_capability_missing`, attempts 1 after one pass),
 * so its request stays unfinished and keeps its reservation until that effect settles; an OAuth client put_page refuses
 * at submission (`readOAuthClientWriteGrant`, OAUTH-PUT-1).
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { authorizeWrite, submissionAuthority } from '../../src/core/persistence/authority.ts';
import { admitWrite, claimNextWrite } from '../../src/core/persistence/journal.ts';
import { localHostId, registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { preparePageMutation } from '../../src/core/persistence/page-prepare.ts';
import { publishMutation } from '../../src/core/persistence/coordinator.ts';
import { claimAndRecoverEffect, runPersistenceEffects } from '../../src/core/persistence/effects.ts';
import type { PersistenceEffect } from '../../src/core/persistence/effect-model.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { retainedReceiptBytes, TRUE_UP_CLAMPED_KEY } from '../../src/core/persistence/receipt-bytes.ts';
import { capabilityMissing } from '../../src/core/rust-engine/errors.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { parityArms, rustArmTally, type ParityBackend } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';

const { parityTest, arms, resetArm } = parityArms(testBackends());
const SOURCE = 'default';
const BODY = `---\ntype: note\ntitle: Served pass\n---\n\nMet [[people/alice-example]] today. Also [[people/bob-missing]].\n`;
const configFor = (backend: ParityBackend) => ({ engine: backend, embedding_disabled: true }) as unknown as GBrainConfig;
const refusalOf = (error: unknown) => {
  const e = error as { code?: string; reason?: string; detail?: string; message?: string } | null;
  return e ? { code: e.code, reason: e.reason, detail: e.detail, message: e.message } : null;
};

async function withHome<T>(run: (home: string) => Promise<T>): Promise<T> {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'gbrain-pass-served-')));
  try { return await withEnv({ GBRAIN_HOME: home }, () => run(home)); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

/** A remote stdio put_page of BODY, admitted, claimed and published; resolves the committed request id. */
async function stdioPutPage(engine: BrainEngine, backend: ParityBackend, slug: string): Promise<string> {
  const config = configFor(backend);
  await engine.putPage('people/alice-example', { type: 'person', title: 'Alice', compiled_truth: 'Alice.', timeline: '', frontmatter: {} } as never, { sourceId: SOURCE } as never);
  await registerLocalWriter(engine, 'stdio');
  const incarnation = String((await engine.readSourceState(SOURCE))!.incarnation);
  const ctx = { engine, config, dryRun: false, remote: true, sourceId: SOURCE, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
  const authority = await submissionAuthority(ctx, 'put_page', SOURCE, incarnation, slug);
  await admitWrite(engine, { principal: authority.principal, authority, operation: 'put_page', sourceId: SOURCE, sourceIncarnation: incarnation,
    slug, pageId: null, requestId: randomUUID(), callerIntent: { content: BODY }, intent: { content: BODY } } as never);
  const row = (await claimNextWrite(engine, localHostId()))!;
  const committed = await publishMutation(engine, row, await preparePageMutation(engine, row, config)) as { id: string };
  return committed.id;
}

const effectsOf = async (engine: BrainEngine, id: string) => Object.fromEntries((await engine.readRequestEffects(id))
  .map(e => [e.kind, { state: e.state, error_code: e.error_code, outcome: e.outcome }]));

/** The effect-row writes of a pass; each names the effect row it writes by `opts.id`. */
const EFFECT_ROW_WRITES = ['advanceEffectRow', 'completeEffectRow', 'retryEffectRow', 'retryBusyEffectRow', 'requeueEffectRow', 'parkEffectRow', 'failEffectRow'] as const;

/** An effect row's settled fields as JSON text, key order kept; the page id becomes `own` when it is this arm's page. */
function effectRowBytes(row: PersistenceEffect, pageId: string): string {
  const data = row.data && typeof row.data === 'object' && 'page_id' in row.data && String(row.data.page_id) === pageId
    ? { ...row.data, page_id: 'own' } : row.data;
  return JSON.stringify({ state: row.state, error_code: row.error_code, attempts: row.attempts, data, outcome: row.outcome });
}

/** One pass, its outcome as a value: the count, or the error's typed fields. */
const passOutcome = (engine: BrainEngine, backend: ParityBackend) => runPersistenceEffects(engine, configFor(backend), { hostId: localHostId() })
  .then(n => ({ n }), (error: unknown) => ({ error: refusalOf(error) }));

/** The Rust engine's refusal of `executeRaw` (the test's own wanted_links read, the recovery claim). */
const EXECUTE_RAW_REFUSAL = {
  code: 'engine_capability_missing', reason: 'raw_sql', detail: 'member=executeRaw capability=raw_sql outcome=none written=nothing',
  message: "This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran.",
};

describe('engine parity: the writer slug fence', () => {
  parityTest('readWriterSlugFence answers a local writer, an unknown id, other spellings and a malformed id alike', {
    methods: ['readWriterSlugFence'], timeout: 60_000,
  }, async (engine) => withHome(async () => {
    const stdio = await registerLocalWriter(engine, 'stdio', { sourceIds: ['*'], operations: null, scopes: ['read', 'write'], slugPrefixes: ['notes/'] } as never);
    const cli = await registerLocalWriter(engine, 'cli');
    const fence = (kind: string, id: string) => engine.readWriterSlugFence({ kind, id } as never).then(value => ({ value }), (error: unknown) =>
      ({ error: { code: (error as { code?: string }).code, message: (error as Error).message } }));
    const bare = stdio.id.replace(/-/g, '');
    return {
      stdio: await fence('local_stdio', stdio.id),
      stdioUpper: await fence('local_stdio', stdio.id.toUpperCase()),
      stdioBraced: await fence('local_stdio', `{${stdio.id}}`),
      stdioBare: await fence('local_stdio', bare),
      cli: await fence('local_cli', cli.id),
      unknown: await fence('local_cli', '00000000-0000-4000-8000-00000000f00d'),
      malformed: await fence('local_cli', 'not-a-uuid'),
      application: await fence('application', stdio.id),
    };
  }));

  test('an OAuth client fence reads no row on PGLite and Postgres and refuses by name on Rust (OAUTH-PUT-1)', async () => {
    const seen: Record<string, unknown> = {};
    for (const arm of arms()) {
      await resetArm(arm);
      seen[arm.backend] = await arm.engine.readWriterSlugFence({ kind: 'oauth_client', id: 'client-example' } as never)
        .then(value => ({ value }), (error: unknown) => ({ error: refusalOf(error) }));
    }
    for (const backend of ['pglite', 'postgres'] as const) if (backend in seen) expect(seen[backend]).toEqual({ value: null });
    if (rustArmRequested()) expect(seen.rust).toEqual({ error: {
      code: 'engine_capability_missing', reason: 'persistence_journal',
      detail: 'member=readWriterSlugFence (an OAuth client writer: the Rust engine serves no OAuth write grant) capability=persistence_journal outcome=none written=nothing',
      message: "This brain's engine does not support readWriterSlugFence (an OAuth client writer: the Rust engine serves no OAuth write grant) yet (it needs the persistence_journal capability), so nothing ran.",
    } });
  }, 60_000);
});

describe('engine parity: a served effect pass', () => {
  test('a fresh stdio put_page commits the same links effect, links and wanted rows on every arm', async () => {
    const seen: Record<string, unknown> = {};
    for (const arm of arms()) {
      await resetArm(arm);
      const { engine, backend } = arm;
      seen[backend] = await withHome(async () => {
        try {
          const id = await stdioPutPage(engine, backend, 'notes/served-pass');
          const before = await effectsOf(engine, id);
          const first = await passOutcome(engine, backend);
          const second = await passOutcome(engine, backend);
          const after = await effectsOf(engine, id);
          const links = (await engine.getLinks('notes/served-pass', { sourceId: SOURCE } as never)).map(l => ({ to: l.to_slug, type: l.link_type, source: l.link_source }));
          const wanted = await engine.executeRaw<{ target_ref: string; link_type: string }>(
            `SELECT target_ref, link_type FROM wanted_links ORDER BY target_ref`).catch((error: unknown) => refusalOf(error));
          return { before, first, second, after, links, wanted };
        } finally {
          await disposePersistenceConsumer(engine);
        }
      });
    }
    const sql = seen.pglite as Record<string, any>;
    const embeddingSkipped = { state: 'committed', error_code: null, outcome: { reason: 'embedding_disabled', embedding: 'skipped' } };
    expect(sql.before.links).toEqual({ state: 'queued', error_code: null, outcome: null });
    expect(sql.after.embedding).toEqual(embeddingSkipped);
    expect(sql.after.links.state).toBe('committed');
    expect(sql.links).toEqual([{ to: 'people/alice-example', type: 'mentions', source: expect.any(String) }]);
    expect(sql.wanted).toEqual([{ target_ref: 'people/bob-missing', link_type: 'mentions' }]);
    expect({ first: sql.first, second: sql.second }).toEqual({ first: { n: 2 }, second: { n: 0 } });
    if ('postgres' in seen) expect(seen.postgres).toEqual(sql);
    if (rustArmRequested()) {
      const rust = seen.rust as Record<string, any>;
      // Same links effect, same links. The wanted rows are read back through executeRaw, which Rust refuses.
      expect({ before: rust.before.links, after: rust.after.links, links: rust.links })
        .toEqual({ before: sql.before.links, after: sql.after.links, links: sql.links });
      // The pass runs both effects and refuses nothing (the true-up's members are served). Named divergence: the
      // embedding effect refuses at readSegmentedEmbedPage and waits on its retry backoff, so the second pass claims
      // nothing and the request stays unfinished (the true-up leaves its reservation as it is).
      expect(rust.after.embedding).toEqual({ state: 'queued', error_code: 'engine_capability_missing', outcome: null });
      expect({ first: rust.first, second: rust.second }).toEqual({ first: sql.first, second: sql.second });
      expect(rust.wanted).toEqual(EXECUTE_RAW_REFUSAL);
    }
  }, 120_000);

  test('the links outcome and the effect rows are byte-identical on every arm', async () => {
    const seen: Record<string, Record<string, Record<string, string>>> = {};
    for (const arm of arms()) {
      await resetArm(arm);
      const { engine, backend } = arm;
      seen[backend] = await withHome(async () => {
        const target = engine as unknown as Record<string, unknown>;
        const touched = new Set<string>();
        const owned: Array<[string, boolean, unknown]> = [];
        const restore = () => { for (const [member, own, original] of owned.splice(0)) if (own) target[member] = original; else delete target[member]; };
        try {
          // `kept` keeps its page; `moved` is moved on by a direct write after it publishes, so its embedding is superseded.
          const kept = await stdioPutPage(engine, backend, 'notes/byte-kept');
          const moved = await stdioPutPage(engine, backend, 'notes/byte-moved');
          await engine.putPage('notes/byte-moved', { type: 'note', title: 'Moved on', compiled_truth: 'Rewritten.', timeline: '', frontmatter: {} } as never, { sourceId: SOURCE } as never);
          for (const member of EFFECT_ROW_WRITES) {
            owned.push([member, Object.prototype.hasOwnProperty.call(target, member), target[member]]);
            const original = target[member] as (...a: unknown[]) => Promise<unknown>;
            // A function, not an arrow: a transaction handle that inherits from the engine calls it with itself as `this`.
            target[member] = function (this: unknown, opts: { id: string | number }, ...rest: unknown[]) { touched.add(String(opts.id)); return original.call(this, opts, ...rest); };
          }
          await passOutcome(engine, backend);
          await passOutcome(engine, backend);
          restore();
          const rows = (await engine.transaction(async tx => Promise.all([...touched].map(e => tx.lockEffectRow(e))))).filter(r => r !== null);
          const byRequest = async (id: string, slug: string) => {
            const pageId = String((await engine.getPage(slug, { sourceId: SOURCE } as never))!.id);
            return Object.fromEntries(rows.filter(r => r!.request_id === id).map(r => [r!.kind, effectRowBytes(r!, pageId)]));
          };
          return { kept: await byRequest(kept, 'notes/byte-kept'), moved: await byRequest(moved, 'notes/byte-moved') };
        } finally {
          restore();
          await disposePersistenceConsumer(engine);
        }
      });
    }
    const row = (state: string, error: string | null, slug: string, outcome: unknown) =>
      JSON.stringify({ state, error_code: error, attempts: 1, data: { slug, page_id: 'own' }, outcome });
    const sql = seen.pglite!;
    // Text equality: the same keys, in the same order, with the same values (the page id is each arm's own page).
    expect(sql).toEqual({
      kept: {
        embedding: row('committed', null, 'notes/byte-kept', { reason: 'embedding_disabled', embedding: 'skipped' }),
        links: row('committed', null, 'notes/byte-kept', { added: 1, links: 'committed', removed: 0, skipped_targets: [{ slug: 'people/bob-missing', reason: 'missing' }] }),
      },
      moved: {
        embedding: row('committed', null, 'notes/byte-moved', { reason: 'revision_changed', embedding: 'superseded' }),
        links: row('committed', null, 'notes/byte-moved', { links: 'skipped', reason: 'superseded' }),
      },
    });
    if ('postgres' in seen) expect(seen.postgres).toEqual(sql);
    if (rustArmRequested()) {
      const rust = seen.rust!;
      expect({ kept: rust.kept!.links, moved: rust.moved }).toEqual({ kept: sql.kept!.links, moved: sql.moved });
      // Named divergence: the kept page's embedding refuses at readSegmentedEmbedPage and waits on its retry backoff.
      expect(rust.kept!.embedding).toBe(row('queued', 'engine_capability_missing', 'notes/byte-kept', null));
    }
  }, 120_000);

  parityTest('a pass that settles every effect of a request trues it up: same reservation and counter release on every arm', {
    methods: ['listTrueUpRequests', 'trueUpReservations', 'lockPersistenceCounters', 'readJournalCounterTotals', 'readRequestEffects', 'getConfig'],
    timeout: 120_000,
  }, async (engine, backend) => withHome(async () => {
    try {
      const id = await stdioPutPage(engine, backend, 'notes/trued-up');
      // A later direct write moves the page past the request's revision, so its embedding effect completes as superseded
      // before it reads the page on every arm.
      await engine.putPage('notes/trued-up', { type: 'note', title: 'Trued up', compiled_truth: 'Rewritten.', timeline: '', frontmatter: {} } as never,
        { sourceId: SOURCE } as never);
      const principal = (await engine.listTrueUpRequests([id]))[0]!;
      const keys = ['brain', `principal:${principal.principal_kind}:${principal.principal_id}`];
      const counters = async () => Object.fromEntries((await engine.readJournalCounterTotals(keys))
        .map(c => [c.key === 'brain' ? 'brain' : 'principal', Number(c.terminal_bytes)]));
      const reservation = async () => {
        const [row] = await engine.listTrueUpRequests([id]);
        return { reservation: Number(row!.terminal_reservation), atFormula: Number(row!.terminal_reservation) === retainedReceiptBytes(row!, { stage: 'terminal', effects: Number(row!.effect_bytes) }),
          effect_bytes: Number(row!.effect_bytes), unfinished: row!.unfinished };
      };
      const before = { request: await reservation(), counters: await counters() };
      const first = await passOutcome(engine, backend);
      const second = await passOutcome(engine, backend);
      const after = { request: await reservation(), counters: await counters() };
      // Effect bytes count the effect data, which holds the page id; Postgres keeps its id sequences across cases, so the
      // arms compare the reservation less its effect bytes (the receipt part) and whether both counters fell by the freed bytes.
      const freed = before.request.reservation - after.request.reservation;
      const answers = { first, second, effects: await effectsOf(engine, id), unshrunk: before.request.reservation,
        receipt: after.request.reservation - after.request.effect_bytes, atFormula: after.request.atFormula,
        countersFellByFreed: before.counters.brain! - after.counters.brain! === freed && before.counters.principal! - after.counters.principal! === freed, clamped: await engine.getConfig(TRUE_UP_CLAMPED_KEY) };
      // Both effects settle in the first pass (the embedding is superseded before any page read), the pass refuses nothing,
      // and the true-up gives back what the receipt does not keep, from the request and from both counters alike.
      expect({ first, second, unfinished: [before.request.unfinished, after.request.unfinished] })
        .toEqual({ first: { n: 2 }, second: { n: 0 }, unfinished: [true, false] });
      expect(answers.effects).toEqual({ links: { state: 'committed', error_code: null, outcome: expect.anything() },
        embedding: { state: 'committed', error_code: null, outcome: { embedding: 'superseded', reason: 'revision_changed' } } });
      expect(freed).toBeGreaterThan(0);
      expect(answers.atFormula).toBe(true);
      expect(after.counters).toEqual({ brain: before.counters.brain! - freed, principal: before.counters.principal! - freed });
      expect(answers.clamped).toBeNull();
      return answers;
    } finally {
      await disposePersistenceConsumer(engine);
    }
  }));
});

describe('engine parity: Rust-only failure branches leave PGLite and Postgres unchanged', () => {
  /** Replace one member of the arm's own engine with a typed refusal for the length of `run`. */
  async function refusing<T>(engine: BrainEngine, member: string, run: () => Promise<T>): Promise<T> {
    const target = engine as unknown as Record<string, unknown>;
    const own = Object.prototype.hasOwnProperty.call(target, member);
    const original = target[member];
    target[member] = async () => { throw capabilityMissing('raw_sql', member); };
    try { return await run(); } finally { if (own) target[member] = original; else delete target[member]; }
  }

  test('recordFailure: a refused links effect is requeued on PGLite and Postgres and fails at once on Rust', async () => {
    const seen: Record<string, unknown> = {};
    for (const arm of arms()) {
      await resetArm(arm);
      const { engine, backend } = arm;
      seen[backend] = await withHome(async () => {
        try {
          const id = await stdioPutPage(engine, backend, 'notes/refused-links');
          // runLinksEffect reads the page snapshot first; the refusal there stands for any unserved call of the effect.
          await refusing(engine, 'readPageSnapshot', () => passOutcome(engine, backend));
          const links = (await engine.readRequestEffects(id)).find(e => e.kind === 'links')!;
          return { state: links.state, error_code: links.error_code };
        } finally {
          await disposePersistenceConsumer(engine);
        }
      });
    }
    for (const backend of ['pglite', 'postgres'] as const) if (backend in seen) {
      expect({ backend, links: seen[backend] }).toEqual({ backend, links: { state: 'queued', error_code: 'engine_capability_missing' } });
    }
    if (rustArmRequested()) expect(seen.rust).toEqual({ state: 'failed', error_code: 'engine_capability_missing' });
  }, 120_000);

  test('claimAndRecoverEffect: a refused claim is swallowed on PGLite and Postgres and thrown on Rust', async () => {
    const seen: Record<string, unknown> = {};
    for (const arm of arms()) {
      await resetArm(arm);
      const { engine, backend } = arm;
      const claim = () => claimAndRecoverEffect(engine, 1, '00000000-0000-4000-8000-0000000000a1')
        .then(value => ({ value: value ?? null }), (error: unknown) => ({ error: refusalOf(error) }));
      // The Rust engine refuses executeRaw itself; the SQL arms get the same typed refusal from a spy.
      seen[backend] = backend === 'rust' ? await claim() : await refusing(engine, 'executeRaw', claim);
    }
    for (const backend of ['pglite', 'postgres'] as const) if (backend in seen) expect({ backend, claim: seen[backend] }).toEqual({ backend, claim: { value: null } });
    if (rustArmRequested()) expect(seen.rust).toEqual({ error: EXECUTE_RAW_REFUSAL });
  }, 60_000);

  test('EFFECT-SWALLOW-2: a refused cleanup is swallowed on PGLite and Postgres and thrown after the pass on Rust', async () => {
    const seen: Record<string, unknown> = {};
    for (const arm of arms()) {
      await resetArm(arm);
      const { engine, backend } = arm;
      seen[backend] = await withHome(async () => {
        try {
          const id = await stdioPutPage(engine, backend, 'notes/refused-cleanup');
          // hasRearmableTargets runs in the cleanup after the pass for the requests it touched.
          const outcome = await refusing(engine, 'hasRearmableTargets', () => passOutcome(engine, backend));
          const links = (await engine.readRequestEffects(id)).find(e => e.kind === 'links')!;
          return { outcome, links: links.state };
        } finally {
          await disposePersistenceConsumer(engine);
        }
      });
    }
    for (const backend of ['pglite', 'postgres'] as const) if (backend in seen) {
      expect({ backend, seen: seen[backend] }).toEqual({ backend, seen: { outcome: { n: 2 }, links: 'committed' } });
    }
    // The spy's refusal is the one thrown after every cleanup ran, and the links effect the pass ran stays committed.
    if (rustArmRequested()) expect(seen.rust).toEqual({ outcome: { error: {
      code: 'engine_capability_missing', reason: 'raw_sql', detail: 'member=hasRearmableTargets capability=raw_sql outcome=none written=nothing',
      message: "This brain's engine does not support hasRearmableTargets yet (it needs the raw_sql capability), so nothing ran.",
    } }, links: 'committed' });
  }, 120_000);
});

describe('engine parity: the pass\'s own failure wins over a kept cleanup refusal (EFFECT-SWALLOW-2)', () => {
  test('a claim that fails after the first effect ran throws that failure on every arm, not a kept cleanup refusal', async () => {
    const seen: Record<string, unknown> = {};
    for (const arm of arms()) {
      await resetArm(arm);
      const { engine, backend } = arm;
      seen[backend] = await withHome(async () => {
        const target = engine as unknown as Record<string, unknown>;
        const own = Object.prototype.hasOwnProperty.call(target, 'transactionDirect');
        const original = target.transactionDirect as BrainEngine['transactionDirect'];
        const ownRearm = Object.prototype.hasOwnProperty.call(target, 'hasRearmableTargets');
        const originalRearm = target.hasRearmableTargets;
        try {
          await stdioPutPage(engine, backend, 'notes/pass-fails');
          // The second claim of the pass fails with a plain error. The first effect has run, so its request is touched
          // and the cleanups run; the rearm cleanup refuses, and Rust keeps that refusal, but the pass's own error is thrown.
          let claims = 0;
          let refusedCleanups = 0;
          target.hasRearmableTargets = async () => { refusedCleanups++; throw capabilityMissing('raw_sql', 'hasRearmableTargets'); };
          target.transactionDirect = (fn: (tx: BrainEngine) => Promise<unknown>, ...rest: unknown[]) =>
            (original as (...a: unknown[]) => Promise<unknown>).call(engine, (tx: BrainEngine) => fn(new Proxy(tx, {
              get(t, key) {
                if (key === 'selectClaimableEffect') return (...a: unknown[]) => {
                  if (++claims === 2) throw new Error('second claim failed');
                  return (t.selectClaimableEffect as (...b: unknown[]) => unknown).apply(t, a);
                };
                const value = Reflect.get(t, key, t);
                return typeof value === 'function' ? value.bind(t) : value;
              },
            })), ...rest);
          const outcome = await passOutcome(engine, backend);
          return { outcome, claims, refusedCleanups };
        } finally {
          if (own) target.transactionDirect = original; else delete target.transactionDirect;
          if (ownRearm) target.hasRearmableTargets = originalRearm; else delete target.hasRearmableTargets;
          await disposePersistenceConsumer(engine);
        }
      });
    }
    if (rustArmRequested()) expect(Object.keys(seen)).toContain('rust');
    for (const backend of Object.keys(seen)) {
      expect({ backend, seen: seen[backend] }).toEqual({ backend, seen: { outcome: { error: { code: undefined, reason: undefined, detail: undefined, message: 'second claim failed' } }, claims: 2, refusedCleanups: 1 } });
    }
  }, 120_000);
});

describe('engine parity: an OAuth client put_page on Rust (OAUTH-PUT-1)', () => {
  test('authorizeWrite denies an unknown OAuth client on PGLite and Postgres and refuses by name on Rust', async () => {
    const seen: Record<string, unknown> = {};
    for (const arm of arms()) {
      await resetArm(arm);
      const { engine } = arm;
      const incarnation = String((await engine.readSourceState(SOURCE))!.incarnation);
      seen[arm.backend] = await authorizeWrite(engine as never, {
        version: 1, principal: { kind: 'oauth_client', id: 'client-example' }, sourceId: SOURCE, sourceIncarnation: incarnation,
        scopes: ['write'], remote: true,
      } as never, 'put_page', 'notes/oauth-example').then(() => ({ allowed: true }), (error: unknown) => ({ error: refusalOf(error) }));
    }
    for (const backend of ['pglite', 'postgres'] as const) if (backend in seen) {
      expect({ backend, message: (seen[backend] as { error?: { message?: string } }).error?.message })
        .toEqual({ backend, message: 'The owning OAuth client is revoked or its source changed.' });
    }
    if (rustArmRequested()) expect((seen.rust as { error: unknown }).error).toEqual({
      code: 'engine_capability_missing', reason: 'persistence_journal',
      detail: 'member=readOAuthClientWriteGrant capability=persistence_journal outcome=none written=nothing',
      message: "This brain's engine does not support readOAuthClientWriteGrant yet (it needs the persistence_journal capability), so nothing ran.",
    });
  }, 60_000);
});

test('the Rust arm compares the writer slug fence case and the true-up pass case', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-effect-pass-served.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 0, diverged: 0 });
});
