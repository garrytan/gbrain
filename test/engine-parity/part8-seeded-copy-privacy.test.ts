/**
 * Engine parity: a folder-ruled page reads as restricted on every engine, and a seeded Rust copy, which holds no
 * folder rules, refuses every part 8 read that would have to judge them.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: on a brain with the folder rule `hr/` (readable by alice-example only), the live person page
 *     `hr/bob-example` reads as not world-readable (`listLiveEntityPages`), folder-restricted
 *     (`listEntityHintPages`) and restricted (`readHeldAccessState`) on PGLite, Postgres and a native Rust store.
 *     A seeded Rust copy holds no folder rules or stamps (the seed copies neither), so each part 8 read that judges a
 *     page by them, or that serves `excludePrivate`, refuses `folder_rules_unseeded` there, as `getPage`,
 *     `isFolderRestricted` and `readPageWorldVisible` already do. A native Rust store serves the same reads. An
 *     input that can match nothing (no slug, no changed page, an empty holder allow-list, an empty take query)
 *     answers empty on every engine, and the copy serves it the same, since no row can leave; an empty reader list
 *     still refuses there (SQL fails it with 42601).
 *  2. Regression: before the gates, the copy answered `world_readable: true` and `folder_restricted: false` for the
 *     restricted page, so slot tagging and the dream cycle treated restricted facts as open, and the `excludePrivate`
 *     reads (forecast, versions, takes, raw data, files, MCP take counts, the unscoped-source check) served rows
 *     from folder-restricted pages.
 *  3. Why existing coverage misses it: rust-engine-private-reads.test.ts lists only the master members; no case ran
 *     the part 8 members on a seeded copy.
 *  4. Seam: the copy is a fresh Rust store that a seed claimed (`configureSeedFingerprintContext` + `importRelation`),
 *     the same fixture snapshot-record-privacy.test.ts uses. The owner-only case drives the members over a recording
 *     store double under a PGLite engine scope, as rust-engine-private-reads.test.ts does.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { openRustEngine, type RustEngine } from '../../src/core/rust-engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { withEngineScope } from '../../src/core/engine-scope.ts';
import { STORE_MEMBERS } from '../../src/core/rust-engine/store-members/index.ts';
import { loadRustArmAddon, rustArmRequested } from './rust-arm.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const PERSON = 'hr/bob-example';
const person = { type: 'person' as const, title: 'Bob Example', compiled_truth: 'Bob Example works in HR.', timeline: '', frontmatter: { visibility: 'world' } };

/** Every part 8 read that judges a page by its folder rules, or serves `excludePrivate`, called callerless. */
const CALLS: Array<[member: string, run: (e: BrainEngine) => Promise<unknown>]> = [
  ['listLiveEntityPages', e => e.listLiveEntityPages('default', [PERSON])],
  ['listEntityHintPages', e => e.listEntityHintPages('default', [PERSON])],
  ['readHeldAccessState', e => e.readHeldAccessState('default', PERSON)],
  ['listOpenTwinRows', e => e.listOpenTwinRows([{ source_id: 'default', slug: PERSON }], [{ identity: ['member:bob-example'], satisfied: [] }])],
  ['listDreamAtomPages', e => e.listDreamAtomPages('default')],
  ['readForecastPredictions', e => e.readForecastPredictions({ sourceIds: null, holders: null, about: null, since: null, until: null, excludePrivate: true })],
  ['getVersions', e => e.getVersions(PERSON, { excludePrivate: true })],
  ['listTakes', e => e.listTakes({ excludePrivate: true } as never)],
  ['searchTakes', e => e.searchTakes('bob', { excludePrivate: true } as never)],
  ['getScorecard', e => e.getScorecard({ excludePrivate: true } as never, undefined)],
  ['getCalibrationCurve', e => e.getCalibrationCurve({ excludePrivate: true } as never, undefined)],
  ['getRawData', e => e.getRawData(PERSON, undefined, { excludePrivate: true })],
  ['listReadableFileRows', e => e.listReadableFileRows(PERSON, true)],
  ['listReadableFilePaths', e => e.listReadableFilePaths(undefined, true)],
  ['readReadableFileForUrl', e => e.readReadableFileForUrl('hr/bob-example/photo.png', true)],
  ['readReadableFileForVerify', e => e.readReadableFileForVerify('hr/bob-example/photo.png', true)],
  ['readReadablePageId', e => e.readReadablePageId(PERSON, 'default', true)],
  ['countUnreadableFilesAt', e => e.countUnreadableFilesAt('hr/bob-example/photo.png', true)],
  ['countMcpResolvedTakes', e => e.countMcpResolvedTakes({ sourceIds: null, holders: null, excludePrivate: true })],
  ['readSourcesNotReadable', e => e.readSourcesNotReadable(['default'], { facts: false, excludePrivate: true })],
];

/**
 * The same reads with an input that can match nothing: SQL answers each empty, so no row can leave, and a seeded copy
 * serves them with the same answer instead of refusing. Each pairs with its SQL answer on PGLite and Postgres.
 */
const ZERO_SCORECARD = { total_bets: 0, resolved: 0, correct: 0, incorrect: 0, partial: 0, accuracy: null, brier: null, partial_rate: null, unresolvable_count: 0, unresolvable_rate: null };
const EMPTY_CALLS: Array<[member: string, run: (e: BrainEngine) => Promise<unknown>, sql: unknown]> = [
  ['listEntityHintPages', e => e.listEntityHintPages('default', []), []],
  ['listOpenTwinRows', e => e.listOpenTwinRows([], [{ identity: ['member:bob-example'], satisfied: [] }]), []],
  ['listTakes', e => e.listTakes({ excludePrivate: true, takesHoldersAllowList: [] } as never), []],
  ['searchTakes', e => e.searchTakes('bob', { excludePrivate: true, takesHoldersAllowList: [] } as never), []],
  ['searchTakes', e => e.searchTakes('', { excludePrivate: true } as never), []],
  ['getScorecard', e => e.getScorecard({ excludePrivate: true } as never, []), ZERO_SCORECARD],
  ['getCalibrationCurve', e => e.getCalibrationCurve({ excludePrivate: true } as never, []), []],
];

/** A folder-ruled person page holding one take by alice-example, with a twin slug in a second source. */
async function seedTakes(engine: BrainEngine): Promise<void> {
  await engine.putPage(PERSON, person);
  const pageId = Number((await engine.getPage(PERSON, { sourceId: 'default' }))!.id);
  await engine.addTakesBatch([{ page_id: pageId, row_num: 1, claim: 'bob ships the hr plan', kind: 'bet', holder: 'alice-example', weight: 0.5 } as never]);
}

const outcomeOf = async (member: string, run: () => Promise<unknown>): Promise<string> => {
  const { namedRefusalOf } = await import('../../src/core/rust-engine/errors.ts');
  try { await run(); return `${member}: served`; } catch (e) {
    return `${member}: ${String((e as { code?: unknown }).code)}:${String(namedRefusalOf(e) ?? (e as Error).message)}`;
  }
};

describe('engine parity: a folder-ruled page on every engine, and on a seeded Rust copy', () => {
  parityTest('a folder-ruled person page reads as restricted through the entity, hint and held-access reads', {
    methods: ['insertAccessMember', 'putPage', 'ensureAccessPolicyState', 'applyAccessRuleChanges', 'finishAccessRestamp', 'listLiveEntityPages', 'listEntityHintPages', 'readHeldAccessState'],
  }, async engine => {
    await engine.insertAccessMember({ id: 'alice-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
    await engine.putPage(PERSON, person);
    await engine.ensureAccessPolicyState('default');
    await engine.applyAccessRuleChanges('default', { remove: [], insert: [{ rule_id: 'r-hr', prefix: 'hr/', readable_by: ['member:alice-example'], covers_derived: true }], pending: ['hr/'], revision: 1, actor: 'owner' });
    await engine.finishAccessRestamp('default');
    const live = (await engine.listLiveEntityPages('default', [PERSON])).map(r => ({ slug: r.slug, world_readable: r.world_readable }));
    const hint = (await engine.listEntityHintPages('default', [PERSON])).map(r => ({ slug: r.slug, folder_restricted: r.folder_restricted }));
    const held = (await engine.readHeldAccessState('default', PERSON)).map(r => ({ restricted: r.restricted }));
    expect(live).toEqual([{ slug: PERSON, world_readable: false }]);
    expect(hint).toEqual([{ slug: PERSON, folder_restricted: true }]);
    expect(held).toEqual([{ restricted: true }]);
    return { live, hint, held };
  });

  parityTest('an input that can match nothing answers empty on every engine', {
    methods: ['putPage', 'getPage', 'addTakesBatch', 'listEntityHintPages', 'listOpenTwinRows', 'listTakes', 'searchTakes', 'getScorecard', 'getCalibrationCurve'],
  }, async engine => {
    await seedTakes(engine);
    const answers: unknown[] = [];
    for (const [, run] of EMPTY_CALLS) answers.push(await run(engine));
    expect(answers).toEqual(EMPTY_CALLS.map(([, , sql]) => sql));
    return answers;
  });

  describe('a seeded Rust copy', () => {
    const dirs: string[] = [];
    let seeded: RustEngine | undefined;
    let native: RustEngine | undefined;
    beforeAll(async () => {
      if (!rustArmRequested()) return;
      const addon = await loadRustArmAddon();
      const open = async (claim: boolean): Promise<RustEngine> => {
        const dir = mkdtempSync(join(tmpdir(), claim ? 'p8-seeded-copy-' : 'p8-native-store-'));
        dirs.push(dir);
        const engine = openRustEngine({ addon, databasePath: dir });
        await engine.connect({ engine: 'pglite', database_path: dir } as never);
        await engine.initSchema();
        if (claim) {
          // A fresh store that a seed claimed: its own storedSeedId answers with the seed, the shape a copy has.
          const store = (engine as unknown as { openStore(member: string): { brain: {
            configureSeedFingerprintContext(id: string, context: string): Promise<unknown>;
            importRelation(id: string, rel: string, rows: unknown[]): Promise<unknown>;
            storedSeedId(): Promise<string | null>;
          } } }).openStore('importRelation').brain;
          await store.configureSeedFingerprintContext('seed-hr', 'native-v1');
          await store.importRelation('seed-hr', 'pages', []);
          expect(await store.storedSeedId()).toBe('seed-hr');
        }
        await seedTakes(engine);
        return engine;
      };
      seeded = await open(true);
      native = await open(false);
    }, 120_000);
    afterAll(async () => {
      await seeded?.disconnect().catch(() => undefined);
      await native?.disconnect().catch(() => undefined);
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    });

    test.skipIf(!rustArmRequested())('refuses every folder-rule or excludePrivate read by name (folder_rules_unseeded)', async () => {
      const outcomes: string[] = [];
      for (const [member, run] of CALLS) outcomes.push(await outcomeOf(member, () => withEngineScope(seeded!, () => run(seeded!))));
      expect(outcomes).toEqual(CALLS.map(([member]) => `${member}: engine_capability_missing:folder_rules_unseeded`));
    }, 120_000);

    test.skipIf(!rustArmRequested())('serves an input that can match nothing with the SQL answer; an empty reader list still refuses', async () => {
      const answers: unknown[] = [];
      for (const [member, run] of EMPTY_CALLS) {
        answers.push(await withEngineScope(seeded!, () => run(seeded!)).catch(async e => outcomeOf(member, () => Promise.reject(e))));
      }
      expect(answers).toEqual(EMPTY_CALLS.map(([, , sql]) => sql));
      // No reader outside the change renders `AND ()`, which SQL fails with 42601: the copy refuses rather than answer [].
      expect(await outcomeOf('listOpenTwinRows', () => withEngineScope(seeded!, () => seeded!.listOpenTwinRows([], []))))
        .toBe('listOpenTwinRows: engine_capability_missing:folder_rules_unseeded');
    }, 120_000);

    test.skipIf(!rustArmRequested())('a native Rust store serves the same reads (the refusals come from the seed)', async () => {
      const outcomes: string[] = [];
      for (const [member, run] of CALLS) outcomes.push(await outcomeOf(member, () => withEngineScope(native!, () => run(native!))));
      expect(outcomes).toEqual(CALLS.map(([member]) => `${member}: served`));
    }, 120_000);
  });
});

/** The policy reads the owner-only gate covers, as store members over a recording double (no addon needed). */
const POLICY_CALLS: Array<[member: string, args: unknown[]]> = [
  ['listLiveEntityPages', ['default', [PERSON]]],
  ['listDreamAtomPages', ['default']],
  ['readForecastPredictions', [{ sourceIds: null, holders: null, about: null, since: null, until: null, excludePrivate: true }]],
  ['getVersions', [PERSON, { excludePrivate: true }]],
  ['listTakes', [{ excludePrivate: true }]],
  ['searchTakes', ['bob', { excludePrivate: true }]],
  ['getScorecard', [{ excludePrivate: true }, undefined]],
  ['getCalibrationCurve', [{ excludePrivate: true }, undefined]],
  ['getRawData', [PERSON, undefined, { excludePrivate: true }]],
  ['listReadableFileRows', [PERSON, true]],
  ['listReadableFilePaths', [undefined, true]],
  ['readReadableFileForUrl', ['hr/bob-example/photo.png', true]],
  ['readReadableFileForVerify', ['hr/bob-example/photo.png', true]],
  ['readReadablePageId', [PERSON, 'default', true]],
  ['countUnreadableFilesAt', ['hr/bob-example/photo.png', true]],
  ['countMcpResolvedTakes', [{ sourceIds: null, holders: null, excludePrivate: true }]],
  ['readSourcesNotReadable', [['default'], { facts: false, excludePrivate: true }]],
];

describe('a global row_security owner-only mark: the part 8 policy reads refuse on a native store (owner_only_closed)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'p8-owner-only-'));
  let primary: PGLiteEngine;
  beforeAll(async () => {
    primary = new PGLiteEngine();
    await primary.connect({ engine: 'pglite', database_path: join(dir, 'primary') } as never);
    await primary.initSchema();
  }, 120_000);
  afterAll(async () => {
    await primary?.disconnect().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  });
  const members = STORE_MEMBERS as unknown as Record<string, (brain: never, ...args: unknown[]) => Promise<unknown>>;
  test('each member refuses before its native read', async () => {
    const outcomes: string[] = [];
    for (const [member, args] of POLICY_CALLS) {
      const calls: string[] = [];
      // A native store (storedSeedId null) that holds a global ('*', 'row_security') mark.
      const brain = new Proxy({}, { get: (_target, property) => async () => {
        calls.push(String(property));
        if (property === 'storedSeedId') return null;
        if (property === 'ownerOnlyMarkState') return { closed: false, rowSecurity: true, held: true, mirrorGap: null };
        throw new Error(`native read ${String(property)}`);
      } });
      outcomes.push(await outcomeOf(member, () => withEngineScope(primary, () => members[member]!(brain as never, ...args))));
    }
    expect(outcomes).toEqual(POLICY_CALLS.map(([member]) => `${member}: engine_capability_missing:owner_only_closed`));
  }, 60_000);
});
