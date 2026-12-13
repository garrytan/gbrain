/**
 * Engine parity, extension of part8-rawvalue-final-red.test.ts. Same contract, more shapes and more served callers:
 *
 *  A. Cases 1-3 through the real callers, with the reserved key FIRST (not only nested), with a string value and an
 *     object value, in a seed (top level only, nested only), and a nested reserved key beside a float through seal and
 *     reopen; plus the version listing for purge.
 *  B. Case 4 widened: the stored number, the projected text, and which pages the duplicate lookup actually returns
 *     (two pages, one holding the number, one holding its neighbouring text as a string).
 *  C. Edge inputs a JavaScript caller can hand over (NaN, Infinity, an undefined property, an undefined array item, a
 *     lone surrogate), each on its own path, kept as separate outcomes. The expectation is what PGLite and Postgres do
 *     today; the per-step outcome is printed as `EDGE <case> <backend> <json>`. NaN, Infinity, -Infinity and the
 *     undefined array item are pinned per engine: Rust refuses them loudly at the napi boundary and writes nothing,
 *     a named finding for the edge-input PR (each case turns red when that PR changes what Rust does). The lone
 *     surrogate stays a parity case: Rust stores it as U+FFFD where both SQL engines refuse it.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: whatever a SQL arm stores or refuses, the Rust arm stores or refuses the same way, and what it stores
 *     reads back the same.
 *  2. Regression: a Rust decoder that reads JSON through serde_json's generic Value visitor (the reserved-name map
 *     becomes a raw JSON transport), a number read through a float, and a write path that parses incoming JSON text.
 *  3. Why existing coverage misses it: the final-red cases pin one shape each; these pin the neighbouring shapes.
 *  4. Seam: none. Real engines, real shadow seed.
 *
 * Red tests only: no fix is in this change.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { openRustEngine } from '../../src/core/rust-engine.ts';
import { flipInput, manifestRow, pageMeta, segmentText, stagingInput } from '../helpers/page-body-fixtures.ts';
import { seedInto } from '../helpers/shadow-seed-fixture.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms, type ParityBackend, type ParityContext } from './harness.ts';
import { loadRustArmAddon, rustArmRequested } from './rust-arm.ts';

const { parityTest, arms, resetArm } = parityArms(testBackends());

const RESERVED = '$serde_json::private::RawValue';
const LONG_KEY = 'a-key-that-is-longer-than-the-reserved-name';
const ONE = segmentText('# Intro\nfirst segment of the page\n');

type Settled<T> = { ok: T } | { error: string };
async function settle<T>(call: () => Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: await call() };
  } catch (error) {
    return { error: (error as Error).message };
  }
}
/** The outcome with no message: what a parity comparison and a pinned expectation may rely on. */
const plain = <T>(s: Settled<T>): { ok: T } | { refused: true } => ('ok' in s ? { ok: s.ok } : { refused: true });

/** File-backed PGLite is essential: reconnect on the harness's in-memory arm is a no-op. */
async function withReopenStore<T>(backend: ParityBackend, ctx: ParityContext, run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const opened = ctx.unconnectedEngine();
  const dir = backend === 'pglite' ? mkdtempSync(join('/var/tmp/', 'p8-final-red-ext-')) : null;
  const config = dir ? { ...opened.config, database_path: dir } : opened.config;
  try {
    await opened.engine.connect(config);
    if (backend !== 'postgres') await opened.engine.initSchema();
    return await run(opened.engine);
  } finally {
    await opened.engine.disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/** Publish ONE as generation 1 of a segmented page whose frontmatter is `frontmatter`; the page id. */
async function publishSegmented(engine: BrainEngine, slug: string, frontmatter: Record<string, unknown>): Promise<number> {
  const meta = { ...pageMeta('Reserved version'), frontmatter };
  const { id: pageId } = await engine.createSegmentedPageShell(slug, meta, { sourceId: 'default' });
  const [occurrenceId] = await engine.allocateBodyOccurrenceIds(1);
  const staging = stagingInput({ slug, pageId, mode: 'create' });
  await engine.transaction(async (tx) => {
    await tx.openBodyStaging(staging);
    await tx.stageSegmentTexts('default', [ONE], { stagingId: staging.id });
    await tx.stageManifestRows([manifestRow({ pageId, occurrenceId: occurrenceId!, genFrom: 1, seq: 0, text: ONE, byteStart: 0, stagingId: staging.id })]);
  });
  await engine.transaction(async (tx) => {
    await tx.flipBodyGeneration(flipInput(pageId, 0, staging.id, [ONE], { meta }));
    await tx.setBodyStagingState(staging.id, 'committed');
  });
  return pageId;
}

/** Seed a Rust store from one SQL primary holding `frontmatter`, then read the page back; one entry per SQL primary. */
async function seededRead(slug: string, frontmatter: Record<string, unknown>): Promise<{ seededFrom: Record<string, unknown>; expected: Record<string, unknown> }> {
  const seededFrom: Record<string, unknown> = {};
  const expected: Record<string, unknown> = {};
  for (const arm of arms().filter((a) => a.backend !== 'rust')) {
    await resetArm(arm);
    await arm.engine.putPage(slug, { type: 'note', title: 'Seeded reserved', compiled_truth: 'seed', timeline: '', frontmatter });
    const primary = (await arm.engine.getPage(slug))!.frontmatter;
    expect({ arm: arm.backend, primary }).toEqual({ arm: arm.backend, primary: frontmatter });
    if (!rustArmRequested()) continue;
    const addon = await loadRustArmAddon();
    const dir = mkdtempSync(join('/var/tmp/', 'p8-final-red-ext-seed-'));
    try {
      expected[arm.backend] = primary;
      const seed = await seedInto(arm.engine, addon, dir, arm.backend as 'pglite' | 'postgres').then((r) => r, (e: Error) => e);
      if (seed instanceof Error) { seededFrom[arm.backend] = `seed refused: ${seed.message}`; continue; }
      const rust = openRustEngine({ addon, databasePath: seed.storePath });
      await rust.connect({ engine: 'pglite', database_path: seed.storePath } as never);
      try {
        seededFrom[arm.backend] = await rust.getPage(slug).then((p) => p?.frontmatter, (e: Error) => `read refused: ${e.message}`);
      } finally {
        await rust.disconnect();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return { seededFrom, expected };
}

const bits = (n: number): string => {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, n);
  return view.getBigUint64(0).toString(16).padStart(16, '0');
};

describe('engine parity: part 8 RawValue final red cases, extension', () => {
  // ---- A. cases 1-3 through the real callers, reserved key first --------------------------------------------------
  const FIRST_VERSION: Record<string, Record<string, unknown>> = {
    'first, string value': { [RESERVED]: 'hello' },
    'first, object value': { [RESERVED]: { inner: 1 } },
  };
  for (const [label, frontmatter] of Object.entries(FIRST_VERSION)) {
    parityTest(`ext 1a: a segmented page version keeps a reserved key (${label}) in its frontmatter (createVersion, getVersions)`,
      { methods: ['createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts', 'stageManifestRows',
        'flipBodyGeneration', 'setBodyStagingState', 'createVersion', 'getVersions'] }, async (engine, backend) => {
        const slug = 'notes/ext-version';
        await publishSegmented(engine, slug, frontmatter);
        const created = await settle(async () => (await engine.createVersion(slug)).frontmatter);
        const listed = await settle(async () => (await engine.getVersions(slug, { includeBody: false })).map((v) => v.frontmatter));
        console.log(`EDGE ext1a ${label} ${backend} ${JSON.stringify({ created, listed })}`);
        expect({ created, listed }).toEqual({ created: { ok: frontmatter }, listed: { ok: [frontmatter] } });
        return { created, listed };
      });
    parityTest(`ext 1b: a segmented page version keeps a reserved key (${label}) for the purge listing (updateSlug, listSegmentedVersionsForPurge)`,
      { methods: ['createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts', 'stageManifestRows',
        'flipBodyGeneration', 'setBodyStagingState', 'updateSlug', 'createVersion', 'listSegmentedVersionsForPurge'] }, async (engine, backend) => {
        const pageId = await publishSegmented(engine, 'notes/ext-purge', frontmatter);
        await engine.updateSlug('notes/ext-purge', 'notes/ext-purge-renamed');
        await engine.createVersion('notes/ext-purge-renamed');
        // Not settled: a typed capability refusal from an arm that cannot list for purge must stay a typed refusal.
        const rows = (await engine.listSegmentedVersionsForPurge('default', 'no-such-claim-text', [pageId], 0))
          .map((r) => ({ slug: r.slug, frontmatter: r.frontmatter }));
        console.log(`EDGE ext1b ${label} ${backend} ${JSON.stringify(rows)}`);
        // updateSlug takes one snapshot on SQL and createVersion the other.
        expect(rows).toEqual([{ slug: 'notes/ext-purge-renamed', frontmatter }, { slug: 'notes/ext-purge-renamed', frontmatter }]);
        return rows;
      });
    parityTest(`ext 3: an inline putPage keeps a reserved key (${label}) in its frontmatter`,
      { methods: ['putPage', 'getPage'] }, async (engine, backend) => {
        const written = await settle(async () => { await engine.putPage('notes/ext-inline', { type: 'note', title: 'Inline reserved', compiled_truth: 'inline', timeline: '', frontmatter }); return true; });
        const read = await settle(async () => (await engine.getPage('notes/ext-inline'))?.frontmatter);
        console.log(`EDGE ext3 ${label} ${backend} ${JSON.stringify({ written, read })}`);
        expect({ written, read }).toEqual({ written: { ok: true }, read: { ok: frontmatter } });
        return { written, read };
      });
  }

  // A nested reserved key that sits beside a float, through a seal and a reopen (case 5 with the reserved key last).
  const SEAL_NESTED = { data: { [LONG_KEY]: 5.838770264591312e71, [RESERVED]: 'x' } };
  parityTest('ext 5: a nested reserved key beside a float survives sealing a segmented shell and a store reopen',
    { methods: ['createSegmentedPageShell', 'sealSegmentedPage', 'getPage', 'connect', 'disconnect', 'reconnect'] },
    async (_engine, backend, ctx) => withReopenStore(backend, ctx, async (engine) => {
      const slug = 'notes/ext-seal-reopen';
      const { id: pageId } = await engine.createSegmentedPageShell(slug, { ...pageMeta('Reserved seal reopen'), frontmatter: SEAL_NESTED }, { sourceId: 'default' });
      await engine.sealSegmentedPage(pageId);
      const sealed = await settle(async () => JSON.stringify((await engine.getPage(slug))!.frontmatter));
      await engine.reconnect();
      const reopened = await settle(async () => (await engine.getPage(slug))!.frontmatter);
      console.log(`EDGE ext5 ${backend} ${JSON.stringify({ sealed, reopened })}`);
      expect(reopened).toEqual({ ok: SEAL_NESTED });
      expect(sealed).toHaveProperty('ok');
      return { sealed, reopened };
    }));

  // Seeds: the reserved key alone at the top level, and nested only.
  const SEEDS: Record<string, Record<string, unknown>> = {
    'top level only': { [RESERVED]: 'hello' },
    'nested only': { data: { [RESERVED]: 'hello' } },
  };
  for (const [label, frontmatter] of Object.entries(SEEDS)) {
    test(`ext 2: a Rust store seeded from each SQL primary keeps a frontmatter with the reserved key (${label})`, async () => {
      const { seededFrom, expected } = await seededRead('notes/ext-seed', frontmatter);
      console.log(`EDGE ext2 ${label} ${JSON.stringify(seededFrom)}`);
      expect(seededFrom).toEqual(expected);
    });
  }

  // ---- B. case 4 widened -----------------------------------------------------------------------------------------
  const WIDE = 100000000000000.12;
  const NEIGHBOUR = '100000000000000.13';
  /** Page A holds the number; page B (written second) holds its neighbour's spelling as a string. */
  async function putNumberPages(engine: BrainEngine): Promise<void> {
    await engine.putPage('people/ext-number-a', { type: 'person', title: 'Number Fixture', compiled_truth: 'number a', timeline: '', frontmatter: { identity: WIDE, id: WIDE } });
    await engine.putPage('people/ext-number-b', { type: 'person', title: 'Number Fixture', compiled_truth: 'number b', timeline: '', frontmatter: { identity: NEIGHBOUR, id: NEIGHBOUR } });
  }
  parityTest('ext 4a: a frontmatter number reads back as the same double',
    { methods: ['putPage', 'getPage'] }, async (engine, backend) => {
      await putNumberPages(engine);
      const a = ((await engine.getPage('people/ext-number-a'))!.frontmatter as { id: number; identity: number });
      const out = { id: a.id, idBits: bits(a.id), identityBits: bits(a.identity) };
      console.log(`EDGE ext4a ${backend} ${JSON.stringify(out)}`);
      expect(out).toEqual({ id: WIDE, idBits: bits(WIDE), identityBits: bits(WIDE) });
      return out;
    });
  parityTest('ext 4b: the identity-sibling read projects each frontmatter value as the text jsonb prints',
    { methods: ['putPage', 'readIdentitySiblingCandidates'] }, async (engine, backend) => {
      await putNumberPages(engine);
      const rows = await engine.readIdentitySiblingCandidates('default', { types: ['person'], subject: 'number fixture', limit: 5 });
      const out = rows.map((r) => ({ slug: r.slug, identity: r.identity }));
      console.log(`EDGE ext4b ${backend} ${JSON.stringify(out)}`);
      expect(out).toEqual([{ slug: 'people/ext-number-a', identity: '100000000000000.12' }, { slug: 'people/ext-number-b', identity: NEIGHBOUR }]);
      return out;
    });
  parityTest('ext 4c: the duplicate lookup by frontmatter id returns the page that holds that id, not its neighbour',
    { methods: ['putPage', 'findDuplicatePage'] }, async (engine, backend) => {
      await putNumberPages(engine);
      const byNumber = (await engine.findDuplicatePage!('default', { hash: 'no-such-hash', frontmatterId: '100000000000000.12' }))?.slug ?? null;
      const byNeighbour = (await engine.findDuplicatePage!('default', { hash: 'no-such-hash', frontmatterId: NEIGHBOUR }))?.slug ?? null;
      const out = { byNumber, byNeighbour };
      console.log(`EDGE ext4c ${backend} ${JSON.stringify(out)}`);
      // The neighbour's text is held by page B as a string; page A (written first) holds the number whose text is .12.
      expect(out).toEqual({ byNumber: 'people/ext-number-a', byNeighbour: 'people/ext-number-b' });
      return out;
    });

  // ---- C. edge inputs a JavaScript caller can hand over ------------------------------------------------------------
  const LONE = '\ud800';
  const EDGES: Record<string, unknown> = {
    NaN: Number.NaN,
    Infinity: Number.POSITIVE_INFINITY,
    '-Infinity': Number.NEGATIVE_INFINITY,
    'undefined property': { a: undefined, b: 1 },
    'undefined array item': [1, undefined, 2],
    'lone surrogate': LONE,
  };
  // What PGLite and Postgres do today. JSON.stringify turns NaN, Infinity and -Infinity into null, drops an undefined
  // property and writes null for an undefined array item; Postgres jsonb refuses the lone surrogate.
  const stored = (json: string) => ({ written: { ok: true }, read: { ok: json } });
  const EDGE_PUT: Record<string, unknown> = {
    NaN: stored('{"v":null}'),
    Infinity: stored('{"v":null}'),
    '-Infinity': stored('{"v":null}'),
    'undefined property': stored('{"v":{"b":1}}'),
    'undefined array item': stored('{"v":[1,null,2]}'),
    'lone surrogate': { written: { refused: true }, read: { ok: 'null' } },
  };
  const shelled = (json: string) => ({ shell: 'ok', sealed: { ok: undefined }, before: { ok: json }, after: { ok: json } });
  const EDGE_SHELL: Record<string, unknown> = {
    NaN: shelled('{"v":null}'),
    Infinity: shelled('{"v":null}'),
    '-Infinity': shelled('{"v":null}'),
    'undefined property': shelled('{"v":{"b":1}}'),
    'undefined array item': shelled('{"v":[1,null,2]}'),
    'lone surrogate': { shell: 'refused' },
  };
  // FINDING for the edge-input PR: the Rust engine refuses these at the napi boundary (napi's own `InvalidArg`, not a
  // gbrain error code) and writes nothing, where PGLite and Postgres store what JSON.stringify writes. Pinned per
  // engine so the case turns red when the edge-input PR changes what Rust does.
  const RUST_REFUSAL: Record<string, { code: string; message: string }> = {
    NaN: { code: 'InvalidArg', message: 'Failed to convert js number to serde_json::Number' },
    Infinity: { code: 'InvalidArg', message: 'Failed to convert js number to serde_json::Number' },
    '-Infinity': { code: 'InvalidArg', message: 'Failed to convert js number to serde_json::Number' },
    'undefined array item': { code: 'InvalidArg', message: 'undefined cannot be represented as a serde_json::Value' },
  };
  const refusal = (e: unknown) => ({ code: (e as { code?: string }).code, message: (e as Error).message });
  const slugsLike = async (engine: BrainEngine, slug: string) => [...(await engine.getAllSlugs())].filter((s) => s === slug);
  for (const [label, rust] of Object.entries(RUST_REFUSAL)) {
    const value = EDGES[label];
    test(`ext edge: a frontmatter value (${label}) through putPage and getPage: pinned per engine (Rust refuses loudly)`, async () => {
      const slug = 'notes/ext-edge';
      for (const arm of arms()) {
        await resetArm(arm);
        let error: unknown = null;
        try {
          await arm.engine.putPage(slug, { type: 'note', title: 'Edge', compiled_truth: 'edge', timeline: '', frontmatter: { v: value } });
        } catch (e) { error = e; }
        const read = JSON.stringify((await arm.engine.getPage(slug))?.frontmatter ?? null);
        const slugs = await slugsLike(arm.engine, slug);
        console.log(`EDGE put ${label} ${arm.backend} ${JSON.stringify({ error: error ? refusal(error) : null, read, slugs })}`);
        if (arm.backend === 'rust') {
          expect({ error: error ? refusal(error) : null, read, slugs }).toEqual({ error: rust, read: 'null', slugs: [] });
        } else {
          expect({ written: error ? { refused: true } : { ok: true }, read: { ok: read } }).toEqual(EDGE_PUT[label] as never);
        }
      }
    });
    test(`ext edge: a frontmatter value (${label}) through a segmented shell, seal and reopen: pinned per engine (Rust refuses loudly)`, async () => {
      const slug = 'notes/ext-edge-shell';
      for (const arm of arms()) {
        await resetArm(arm);
        const ctx: ParityContext = { unconnectedEngine: () => arm.unconnected() };
        await withReopenStore(arm.backend, ctx, async (engine) => {
          let error: unknown = null;
          let pageId = 0;
          try {
            pageId = (await engine.createSegmentedPageShell(slug, { ...pageMeta('Edge shell'), frontmatter: { v: value } }, { sourceId: 'default' })).id;
          } catch (e) { error = e; }
          if (arm.backend === 'rust') {
            const before = { read: JSON.stringify((await engine.getPage(slug))?.frontmatter ?? null), slugs: await slugsLike(engine, slug) };
            await engine.reconnect();
            const after = { read: JSON.stringify((await engine.getPage(slug))?.frontmatter ?? null), slugs: await slugsLike(engine, slug) };
            const out = { error: error ? refusal(error) : null, before, after };
            console.log(`EDGE shell ${label} rust ${JSON.stringify(out)}`);
            const nothing = { read: 'null', slugs: [] };
            expect(out).toEqual({ error: rust, before: nothing, after: nothing });
            return;
          }
          expect(error).toBeNull();
          const sealed = await settle(() => engine.sealSegmentedPage(pageId));
          const before = await settle(async () => JSON.stringify((await engine.getPage(slug))?.frontmatter ?? null));
          await engine.reconnect();
          const after = await settle(async () => JSON.stringify((await engine.getPage(slug))?.frontmatter ?? null));
          console.log(`EDGE shell ${label} ${arm.backend} ${JSON.stringify({ sealed, before, after })}`);
          expect({ shell: 'ok', sealed: plain(sealed), before: plain(before), after: plain(after) }).toEqual(EDGE_SHELL[label] as never);
        });
      }
    });
  }
  for (const [label, value] of Object.entries(EDGES)) {
    if (label in RUST_REFUSAL) continue;
    parityTest(`ext edge: a frontmatter value (${label}) through putPage and getPage`,
      { methods: ['putPage', 'getPage'] }, async (engine, backend) => {
        const written = await settle(async () => { await engine.putPage('notes/ext-edge', { type: 'note', title: 'Edge', compiled_truth: 'edge', timeline: '', frontmatter: { v: value } }); return true; });
        const read = await settle(async () => JSON.stringify((await engine.getPage('notes/ext-edge'))?.frontmatter ?? null));
        console.log(`EDGE put ${label} ${backend} ${JSON.stringify({ written, read })}`);
        const out = { written: plain(written), read: plain(read) };
        expect(out).toEqual(EDGE_PUT[label] as never);
        return out;
      });
    // A refused shell has nothing to seal, so that case declares only the shell member; a Rust arm that stores the
    // value where SQL refuses it shows as a different outcome.
    const shellEdge = (backend: ParityBackend, ctx: ParityContext) => withReopenStore(backend, ctx, async (engine) => {
      const slug = 'notes/ext-edge-shell';
      const shell = await settle(() => engine.createSegmentedPageShell(slug, { ...pageMeta('Edge shell'), frontmatter: { v: value } }, { sourceId: 'default' }));
      if ('error' in shell) {
        console.log(`EDGE shell ${label} ${backend} ${JSON.stringify(shell)}`);
        const refused = { shell: 'refused' };
        expect(refused).toEqual(EDGE_SHELL[label] as never);
        return refused;
      }
      const sealed = await settle(() => engine.sealSegmentedPage(shell.ok.id));
      const before = await settle(async () => JSON.stringify((await engine.getPage(slug))?.frontmatter ?? null));
      await engine.reconnect();
      const after = await settle(async () => JSON.stringify((await engine.getPage(slug))?.frontmatter ?? null));
      console.log(`EDGE shell ${label} ${backend} ${JSON.stringify({ sealed, before, after })}`);
      const out = { shell: 'ok', sealed: plain(sealed), before: plain(before), after: plain(after) };
      expect(out).toEqual(EDGE_SHELL[label] as never);
      return out;
    });
    if (label === 'lone surrogate') {
      parityTest(`ext edge: a frontmatter value (${label}) through a segmented shell (refused on SQL)`,
        { methods: ['createSegmentedPageShell'] }, async (_engine, backend, ctx) => shellEdge(backend, ctx));
    } else {
      parityTest(`ext edge: a frontmatter value (${label}) through a segmented shell, seal and reopen`,
        { methods: ['createSegmentedPageShell', 'sealSegmentedPage', 'getPage', 'reconnect'] }, async (_engine, backend, ctx) => shellEdge(backend, ctx));
    }
  }
});
