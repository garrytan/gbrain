/**
 * C1 owner-only presence: `readOwnerOnlySourcesPresent` (access/owner-only.ts `ownerOnlySourcesPresent`) on every arm,
 * and the two places it changes output: the read policy a stored remote write's links effect is held to
 * (persistence/page-visibility.ts `writerReadPolicy`, effect-links.ts `writableTargets`) and whether a remote read hides
 * private pages under the operator's hatch (search/private-visibility.ts `resolveExcludePrivatePages`).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a brain answers "owner-only data present" once it holds an owner-only source, and keeps answering it
 *    after that source is removed, turned open, or the brain is reopened. Each arm follows its own form of one rule:
 *    PGLite and Postgres call `gbrain_owner_only_lineage()` (migration v322: an owner-only source exists, or the
 *    one-way OWNER_ONLY_HELD catalog flag the first owner-only source set); Rust tests its source rows and reads the
 *    store's sticky record (`ownerOnlyMarkState().held`, gbrain_owner_only_held(): the brain holds or held an owner-only
 *    source or a mark). A brain that never held one answers no. Any unreadable answer is yes (fail closed).
 *    Under search.remote_private_pages=visible on an unrestricted brain, a remote read hides private pages only while
 *    the answer is yes. A remote stdio put_page's links effect writes the same links and skips the same targets, with
 *    the same reasons, on every arm, for a writer that is or is not the owner, with or without an owner-only source.
 *  - Regression: on a Rust brain the member was held, so the answer was always yes: the hatch never showed private
 *    pages to remote readers there, and the owner's stored writes read as the owner where PGLite read them as a member.
 *    The trunk member (rust-engine/main 31dafce26a, source rows only) answers no after a removal, where PGLite answers
 *    yes: the cases below that remove or open a source pin the held clause.
 *  - Why existing coverage misses it: no parity file called the member, and the links parity file
 *    (c1-remote-links.test.ts) passes the policy in by hand.
 *  - Seams: the links cases wrap the Rust arm's engine in a TEST-ONLY Proxy that answers carry's three reads
 *    (readSegmentedEmbedPage, readPageIndexingState, readPageEmbeddingBudget) as c1-effect-path.test.ts does, because
 *    the effect pass's embedding effect reads them and journal does not serve them (carry owns them). It is not a
 *    production path, and the links effect reads none of them. The links cases turn facts extraction off on every arm
 *    (facts.extraction_enabled=false), so no facts-backstop job is admitted. The admission is served on Rust (jobs.ts:274-277
 *    falls back to the native tx.admitJob after coalesceOnIdempotencyKey refuses raw SQL), but the harness fails a case that
 *    caught a refusal; the setting goes when carry 0d10 types the coalesce read. Fixture SQL only creates or opens a source, as harness.ts
 *    does. A Postgres reopen is a new pool on the same database. The member's fail-closed answers use a fake store handle.
 *
 * Named limit (Rust): `gbrain sources remove` (sources-ops.ts:1000 removeSource) reads the source row through raw SQL
 * (sources-ops.ts:310 fetchSourceRow) before it reaches source-delete.ts deleteSourceRow; the Rust engine refuses that read,
 * so on Rust the source stays and the answer stays yes. The pin stays until carry 0d9b (SOURCES-REMOVE) lands.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { submissionAuthority } from '../../src/core/persistence/authority.ts';
import { admitWrite, claimNextWrite } from '../../src/core/persistence/journal.ts';
import { localHostId, registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { preparePageMutation } from '../../src/core/persistence/page-prepare.ts';
import { publishMutation } from '../../src/core/persistence/coordinator.ts';
import { runPersistenceEffects } from '../../src/core/persistence/effects.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { writerReadPolicy } from '../../src/core/persistence/page-visibility.ts';
import { isOwnerOnlySourceConfig, ownerOnlySourcesPresent } from '../../src/core/access/owner-only.ts';
import { __resetPrivateVisibilityCacheForTests, ACCESS_RESTRICTIONS_KEY, REMOTE_PRIVATE_PAGES_KEY, resolveExcludePrivatePages } from '../../src/core/search/private-visibility.ts';
import { removeSource } from '../../src/core/sources-ops.ts';
import { openRustEngine, type RustEngine } from '../../src/core/rust-engine.ts';
import * as cliSources from '../../src/core/rust-engine/store-members/cli-sources.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { createSource, parityArms, rustArmTally, type ParityArm, type ParityBackend } from './harness.ts';
import { loadRustArmAddon, rustArmRequested } from './rust-arm.ts';

const { parityTest, arms, resetArm } = parityArms(testBackends());
const BODY = `---\ntype: note\ntitle: Owner links\n---\n\nMet [[people/alice-example]] and [[people/secret-example]]. Also [[people/bob-missing]].\n`;
const configFor = (backend: ParityBackend) => ({ engine: backend, embedding_disabled: true }) as unknown as GBrainConfig;
const refusalOf = (error: unknown) => {
  const e = error as { code?: string; message?: string } | null;
  return e ? { code: e.code, message: e.message } : null;
};
const person = (title: string, frontmatter: Record<string, unknown> = {}) =>
  ({ type: 'person', title, compiled_truth: `${title}.`, timeline: '', frontmatter }) as never;
const OWNER = { id: 'owner-example', displayName: 'Owner', email: 'owner@example.test', kind: 'person', groups: [], bindTokenId: null };

/** Fixture: turn a source's owner-only config open (BrainEngine has no typed source config write). Harness-style SQL. */
async function openSourceConfig(engine: BrainEngine, backend: ParityBackend, id: string): Promise<void> {
  if (backend === 'rust') await (engine as unknown as RustEngine).openStore('createSource').brain.upsertSource({ id, name: id, config: {}, local_path: null });
  else await engine.executeRaw(`UPDATE sources SET config = '{}'::jsonb WHERE id = $1`, [id]);
}

/** The owner-only source ids among the source rows: proves a removal or an opening reached every arm. */
const ownerOnlyRows = async (engine: BrainEngine) =>
  (await engine.listSourceRoutingRows()).filter(row => isOwnerOnlySourceConfig(row.config)).map(row => row.id).sort();

/** The empty page-embedding budget row (no marker, no spend). */
const EMPTY_BUDGET = { marker: null, state: null, reason: null, embedding_signature: null, spent_usd: 0, reserved_usd: 0, cap_usd: 0, unpriced_calls: 0, reservation_window: null };
/** TEST-ONLY answers for carry's three reads (as c1-effect-path.test.ts gives them), used on the Rust arm only. */
const CARRY_READS: Record<string, unknown> = {
  readSegmentedEmbedPage: null,
  readPageIndexingState: { chunker_version: null, corpus_generation: null, page_kind: 'markdown' },
  readPageEmbeddingBudget: EMPTY_BUDGET,
};
/** TEST-ONLY: the arm's engine (and each transaction) with carry's three reads answered; every other call is its own. */
function withCarryReads(target: BrainEngine): BrainEngine {
  return new Proxy(target, { get(t, prop) {
    const value = Reflect.get(t, prop, t) as unknown;
    if (typeof value !== 'function' || typeof prop !== 'string') return value;
    return (...args: unknown[]) => {
      if (prop in CARRY_READS) return Promise.resolve(CARRY_READS[prop]);
      if (prop === 'transaction') return (value as (...a: unknown[]) => unknown).call(t, (tx: BrainEngine) => (args[0] as (tx: BrainEngine) => unknown)(withCarryReads(tx)), ...args.slice(1));
      return (value as (...a: unknown[]) => unknown).apply(t, args);
    };
  } }) as BrainEngine;
}

interface LinksShape { owner: boolean; ownerOnlySource: boolean; restricted: boolean; source: string }

/**
 * A remote stdio put_page of BODY on `shape.source`, admitted, claimed and published, then effect passes until its links
 * effect settles. Returns the presence answer, the writer policy's owner flag, the hatch reads, the links effect row and
 * the links.
 */
async function linksScenario(armEngine: BrainEngine, backend: ParityBackend, shape: LinksShape) {
  const engine = backend === 'rust' ? withCarryReads(armEngine) : armEngine;
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'gbrain-owner-links-')));
  try {
    return await withEnv({ GBRAIN_HOME: home }, async () => {
      try {
        // Facts extraction off on every arm: the facts backstop is not this file's subject (its job admission reads raw SQL on Rust).
        await engine.setConfig('facts.extraction_enabled', 'false');
        if (shape.ownerOnlySource) await createSource(engine, backend, 'vault', { owner_only: true });
        if (shape.owner) {
          await engine.insertAccessMember(OWNER as never);
          await engine.setConfig('access.owner_member', OWNER.id);
          await engine.setConfig('mcp.stdio_member', OWNER.id);
        }
        if (shape.restricted) await engine.setConfig(ACCESS_RESTRICTIONS_KEY, '1');
        const src = shape.source;
        await engine.putPage('people/alice-example', person('Alice'), { sourceId: src } as never);
        await engine.putPage('people/secret-example', person('Secret', { visibility: 'private' }), { sourceId: src } as never);
        await registerLocalWriter(engine, 'stdio');
        const incarnation = String((await engine.readSourceState(src))!.incarnation);
        const ctx = { engine, config: configFor(backend), dryRun: false, remote: true, sourceId: src, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
        const slug = 'notes/owner-links';
        const authority = await submissionAuthority(ctx, 'put_page', src, incarnation, slug);
        await admitWrite(engine, { principal: authority.principal, authority, operation: 'put_page', sourceId: src, sourceIncarnation: incarnation,
          slug, pageId: null, requestId: randomUUID(), callerIntent: { content: BODY }, intent: { content: BODY } } as never);
        const row = (await claimNextWrite(engine, localHostId()))!;
        const committed = await publishMutation(engine, row, await preparePageMutation(engine, row, configFor(backend))) as { id: string };
        const linksRow = async () => (await engine.readRequestEffects(committed.id)).find(e => e.kind === 'links')!;
        const passes: unknown[] = [];
        for (let i = 0; i < 4 && (await linksRow()).state === 'queued'; i++)
          passes.push(await runPersistenceEffects(engine, configFor(backend), { hostId: localHostId() }).then(n => ({ n }), e => ({ error: refusalOf(e) })));
        const l = await linksRow();
        return {
          present: await ownerOnlySourcesPresent(engine),
          policyOwner: (await writerReadPolicy(engine as never, authority)).owner,
          excludePrivate: await hatchReads(engine),
          passes,
          effect: { state: l.state, error_code: l.error_code, outcome: l.outcome },
          links: (await engine.getLinks(slug, { sourceId: src } as never)).map(link => ({ to: link.to_slug, type: link.link_type })),
        };
      } finally {
        await disposePersistenceConsumer(engine);
      }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

const SKIPPED = [{ slug: 'people/secret-example', reason: 'not_visible' }, { slug: 'people/bob-missing', reason: 'missing' }];
const COMMITTED = { state: 'committed', error_code: null, outcome: { added: 1, links: 'committed', removed: 0, skipped_targets: SKIPPED } };
// A remote read hides private pages under both hatch settings, except on an unrestricted brain with no owner-only data.
const HIDDEN = { hatchDefault: true, hatchVisible: true };
const HIDDEN_UNLESS_HATCH = { hatchDefault: true, hatchVisible: false };
const NOT_FOUND = { state: 'committed', error_code: null, outcome: { links: 'skipped', reason: 'page_not_found' } };
const LINKS_SHAPES: Array<[string, LinksShape, { present: boolean; policyOwner: boolean; excludePrivate: unknown; effect: unknown; links: unknown[] }]> = [
  ['a fresh brain (the C1 init path: no owner configured)', { owner: false, ownerOnlySource: false, restricted: false, source: 'default' },
    { present: false, policyOwner: false, excludePrivate: HIDDEN_UNLESS_HATCH, effect: COMMITTED, links: [{ to: 'people/alice-example', type: 'mentions' }] }],
  ['the owner writing, no owner-only source (a member makes the brain restricted)', { owner: true, ownerOnlySource: false, restricted: false, source: 'default' },
    { present: false, policyOwner: false, excludePrivate: HIDDEN, effect: COMMITTED, links: [{ to: 'people/alice-example', type: 'mentions' }] }],
  ['the owner writing on a restricted brain, no owner-only source', { owner: true, ownerOnlySource: false, restricted: true, source: 'default' },
    { present: false, policyOwner: false, excludePrivate: HIDDEN, effect: COMMITTED, links: [{ to: 'people/alice-example', type: 'mentions' }] }],
  ['the owner writing in default while an owner-only source exists', { owner: true, ownerOnlySource: true, restricted: false, source: 'default' },
    { present: true, policyOwner: true, excludePrivate: HIDDEN, effect: NOT_FOUND, links: [] }],
  ['the owner writing in the owner-only source that holds the targets', { owner: true, ownerOnlySource: true, restricted: false, source: 'vault' },
    { present: true, policyOwner: true, excludePrivate: HIDDEN, effect: NOT_FOUND, links: [] }],
  ['the owner writing in the owner-only source on a restricted brain', { owner: true, ownerOnlySource: true, restricted: true, source: 'vault' },
    { present: true, policyOwner: true, excludePrivate: HIDDEN, effect: NOT_FOUND, links: [] }],
];

describe('engine parity: a remote links effect under the owner-only answer', () => {
  for (const [name, shape, want] of LINKS_SHAPES) {
    parityTest(`links: ${name}`, { methods: ['readOwnerOnlySourcesPresent'], timeout: 120_000 }, async (engine, backend) => {
      const result = await linksScenario(engine, backend, shape);
      expect(result).toMatchObject(want);
      return result;
    });
  }
});

/** Whether a remote read hides private pages: under the default hatch, then under search.remote_private_pages=visible. */
async function hatchReads(engine: BrainEngine) {
  // The hatch answer is cached per engine; drop it so each read sees the setting just written.
  __resetPrivateVisibilityCacheForTests();
  const hatchDefault = await resolveExcludePrivatePages(engine, true);
  await engine.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');
  __resetPrivateVisibilityCacheForTests();
  const hatchVisible = await resolveExcludePrivatePages(engine, true);
  await engine.unsetConfig(REMOTE_PRIVATE_PAGES_KEY);
  __resetPrivateVisibilityCacheForTests();
  return { hatchDefault, hatchVisible };
}

/** The presence answer, the hatch reads and the owner-only source rows at one state. */
async function readState(engine: BrainEngine) {
  const present = await ownerOnlySourcesPresent(engine);
  return { present, excludePrivate: await hatchReads(engine), ownerOnlyRows: await ownerOnlyRows(engine) };
}

const state = (present: boolean, hatchVisible: boolean, rows: string[]) => ({ present, excludePrivate: { hatchDefault: true, hatchVisible }, ownerOnlyRows: rows });

describe('engine parity: the owner-only answer is sticky, and the hatch follows it', () => {
  for (const restricted of [false, true]) {
    const brain = restricted ? 'a restricted brain' : 'an unrestricted brain';
    // Unrestricted: the hatch shows private pages only while no owner-only source was ever held. Restricted: never.
    const shown = (present: boolean) => restricted || present;
    parityTest(`${brain}: none, an owner-only source, then the source deleted`, {
      methods: ['readOwnerOnlySourcesPresent', 'deleteSourceRecord', 'listSourceRoutingRows'], timeout: 60_000,
    }, async (engine, backend) => {
      if (restricted) await engine.setConfig(ACCESS_RESTRICTIONS_KEY, '1');
      const none = await readState(engine);
      await createSource(engine, backend, 'vault', { owner_only: true });
      const vault = await readState(engine);
      const deleted = await engine.deleteSourceRecord('vault');
      const removed = await readState(engine);
      const result = { none, vault, deleted, removed };
      expect(result).toEqual({ none: state(false, shown(false), []), vault: state(true, shown(true), ['vault']), deleted: { deleted: true, stranded: 0 },
        removed: state(true, shown(true), []) });
      return result;
    });
    parityTest(`${brain}: an owner-only source turned open`, {
      methods: ['readOwnerOnlySourcesPresent', 'listSourceRoutingRows'], timeout: 60_000,
    }, async (engine, backend) => {
      if (restricted) await engine.setConfig(ACCESS_RESTRICTIONS_KEY, '1');
      await createSource(engine, backend, 'vault', { owner_only: true });
      const vault = await readState(engine);
      await openSourceConfig(engine, backend, 'vault');
      const opened = await readState(engine);
      expect({ vault, opened }).toEqual({ vault: state(true, shown(true), ['vault']), opened: state(true, shown(true), []) });
      return { vault, opened };
    });
  }
});

/** A brain of the arm's kind that can be closed and opened again on the same storage. */
interface Reopenable { engine: BrainEngine; reopen(): Promise<BrainEngine>; done(): Promise<void> }

async function reopenable(arm: ParityArm): Promise<Reopenable> {
  if (arm.backend === 'pglite') {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'gbrain-owner-reopen-')));
    // The arm's own unconnected engine, connected to a brain directory instead of memory so a reopen finds the same data.
    const open = async () => { const { engine: e } = arm.unconnected(); await e.connect({ engine: 'pglite', database_path: dir } as never); await e.initSchema(); return e; };
    const r: Reopenable = { engine: await open(), reopen: async () => { await r.engine.disconnect(); r.engine = await open(); return r.engine; },
      done: async () => { await r.engine.disconnect(); rmSync(dir, { recursive: true, force: true }); } };
    return r;
  }
  await resetArm(arm);
  if (arm.backend === 'postgres') {
    const extra: BrainEngine[] = [];
    const r: Reopenable = { engine: arm.engine, reopen: async () => {
      const { engine, config } = arm.unconnected();
      // A new pool on the same database; initSchema stays the first open's job.
      await engine.connect(config); extra.push(engine); r.engine = engine; return engine;
    }, done: async () => { for (const e of extra) await e.disconnect().catch(() => undefined); } };
    return r;
  }
  // Rust: close the arm's brain and open its directory again; the arm keeps the reopened engine for its own cleanup.
  const addon = await loadRustArmAddon();
  const r: Reopenable = { engine: arm.engine, reopen: async () => {
    const path = (arm.engine as unknown as { databasePath: string }).databasePath;
    await arm.engine.disconnect();
    const engine = openRustEngine({ addon, databasePath: path } as never);
    await engine.connect({ engine: 'pglite', database_path: path } as never);
    await engine.initSchema();
    arm.engine = engine as unknown as BrainEngine; r.engine = arm.engine; return arm.engine;
  }, done: async () => undefined };
  return r;
}

type Step = (engine: BrainEngine, backend: ParityBackend) => Promise<unknown>;
const REOPEN_CASES: Array<[string, Step]> = [
  ['fresh', async () => null],
  ['deleteSourceRecord', async (e, b) => { await createSource(e, b, 'vault', { owner_only: true }); return e.deleteSourceRecord('vault'); }],
  ['sources remove', async (e, b) => {
    await createSource(e, b, 'vault', { owner_only: true });
    return removeSource(e, { id: 'vault', yes: true, confirmDestructive: true } as never).then(r => ({ removed: r.id }), refusalOf);
  }],
  ['opened', async (e, b) => { await createSource(e, b, 'vault', { owner_only: true }); await openSourceConfig(e, b, 'vault'); return null; }],
];

describe('engine parity: the owner-only answer survives a reopen', () => {
  test('fresh stays no; a deleted, removed or opened owner-only source stays yes, before and after a reopen', async () => {
    const seen: Record<string, Record<string, unknown>> = {};
    for (const arm of arms()) {
      seen[arm.backend] = {};
      for (const [name, step] of REOPEN_CASES) {
        const brain = await reopenable(arm);
        try {
          const outcome = await step(brain.engine, arm.backend);
          const before = { present: await ownerOnlySourcesPresent(brain.engine), rows: await ownerOnlyRows(brain.engine) };
          const reopened = await brain.reopen();
          const after = { present: await ownerOnlySourcesPresent(reopened), rows: await ownerOnlyRows(reopened) };
          seen[arm.backend]![name] = { outcome, before, after };
        } finally { await brain.done(); }
      }
    }
    const pglite = seen.pglite!;
    const removed = { removed: 'vault' };
    expect(pglite).toEqual({
      fresh: { outcome: null, before: { present: false, rows: [] }, after: { present: false, rows: [] } },
      deleteSourceRecord: { outcome: { deleted: true, stranded: 0 }, before: { present: true, rows: [] }, after: { present: true, rows: [] } },
      'sources remove': { outcome: removed, before: { present: true, rows: [] }, after: { present: true, rows: [] } },
      opened: { outcome: null, before: { present: true, rows: [] }, after: { present: true, rows: [] } },
    });
    if ('postgres' in seen) expect(seen.postgres).toEqual(pglite);
    if (rustArmRequested()) {
      const rust = seen.rust!;
      const { 'sources remove': rustRemove, ...rest } = rust;
      const { 'sources remove': _sqlRemove, ...sqlRest } = pglite;
      expect(rest).toEqual(sqlRest);
      // Named limit: removeSource deletes through raw SQL, which Rust refuses; the source stays and the answer stays yes.
      expect(rustRemove).toMatchObject({ outcome: { code: 'engine_capability_missing' }, before: { present: true, rows: ['vault'] }, after: { present: true, rows: ['vault'] } });
    }
  }, 240_000);
});

describe('the Rust member fails closed', () => {
  /** A store handle answering the two reads the member makes. */
  const brainWith = (rows: () => Promise<unknown>, held: () => Promise<unknown>) =>
    ({ listSourceRoutingRows: rows, ownerOnlyMarkState: held }) as never;
  const rowsOf = (...configs: unknown[]) => async () => configs.map((config, i) => ({ id: `s${i}`, config }));
  const refusal = () => Promise.reject(Object.assign(new Error('refused'), { code: 'engine_capability_missing' }));
  const member = (brain: never) => cliSources.readOwnerOnlySourcesPresent(brain);

  test('the held record answers for a brain whose source rows hold no owner-only source', async () => {
    const answers = {
      heldFalse: await member(brainWith(rowsOf({}), async () => ({ held: false }))),
      heldTrue: await member(brainWith(rowsOf({}), async () => ({ held: true }))),
      heldMissing: await member(brainWith(rowsOf({}), async () => ({}))),
      heldText: await member(brainWith(rowsOf({}), async () => ({ held: 'false' }))),
      stateNull: await member(brainWith(rowsOf({}), async () => null)),
      stateUndefined: await member(brainWith(rowsOf({}), async () => undefined)),
      heldThrows: await member(brainWith(rowsOf({}), async () => { throw new TypeError('boom'); })),
      heldRefuses: await member(brainWith(rowsOf({}), refusal)),
    };
    expect(answers).toEqual({ heldFalse: false, heldTrue: true, heldMissing: true, heldText: true, stateNull: true, stateUndefined: true,
      heldThrows: true, heldRefuses: true });
  });

  test('an owner-only source row answers yes whatever the held record says', async () => {
    expect(await member(brainWith(rowsOf({}, { owner_only: true }), async () => ({ held: false })))).toBe(true);
    expect(await member(brainWith(rowsOf(JSON.stringify({ owner_only: 'true' })), async () => ({ held: false })))).toBe(true);
  });

  test('an unreadable source-rows read refuses, and the owner-only check reads it as yes', async () => {
    for (const rows of [refusal, async () => { throw new TypeError('boom'); }, async () => null]) {
      const brain = brainWith(rows, async () => ({ held: false }));
      await expect(member(brain)).rejects.toBeDefined();
      expect(await ownerOnlySourcesPresent({ readOwnerOnlySourcesPresent: () => member(brain) } as never)).toBe(true);
    }
  });
});

test('the Rust arm compares every links shape and every sticky-state case', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-owner-only-links.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: LINKS_SHAPES.length + 4, refused: 0, diverged: 0 });
});

