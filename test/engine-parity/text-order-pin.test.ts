/**
 * BrainEngine text order: the reads whose ORDER BY master sends without a collation list their text keys the way the
 * engine's own text order sorts them (ruling A1, RUST_ENGINE_INTERFACES.md "Text order"): PGLite and the Rust engine sort
 * bytes, a Postgres brain sorts by its database collation (en_US here).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each list below is seeded with keys whose byte order and en_US order differ (`a-z` against `ab`, `B` against
 *    `a`, a name that starts with a capital against names that start lower case), and every arm must answer in its own
 *    text order: bytes on PGLite and Rust, en_US on Postgres. The arms are checked against their own pinned answer, not
 *    against each other, because the order is the one answer that differs by design.
 *  - Regression: commit 33fccf83d3 removed `COLLATE "C"` from these statements so Postgres matches master's order. A statement
 *    that gets `COLLATE "C"` back sorts a Postgres brain in bytes, and every parity case before this one used keys that sort
 *    the same either way, so nothing went red.
 *  - Why existing coverage misses it: test/engine-parity/generation-ledger-members.test.ts and part8-83-served.test.ts seed
 *    plain letters on purpose (the arms are compared with each other there), and test/files-ops-sites-sql-pin.test.ts pins
 *    statement text on a recording fake, never the rows a database returns.
 *  - Callers: three callers are pinned through the caller itself, not the member: the token names of `gbrain access serves`
 *    (unboundCredentials), the sources `gbrain quarantine clear` names for an ambiguous slug, and the slugs the refusal
 *    breaker holds back (listSuppressedWrites, also cut at its limit). Part 9 had moved each onto a member that sorts in
 *    byte order (`COLLATE "C"`, master's own order for other callers), so a Postgres brain printed them in another order
 *    than master; these cases were red at b807f85ab3 on the Postgres arm.
 *  - Seam: none. Typed members only, plus the harness `createSource` fixture. Postgres runs when DATABASE_URL is set
 *    (testBackends) and must have an en_US database collation, which this file checks; the Rust arm runs through harness.ts.
 *  - Not pinned: the `ORDER BY 1, 2` of the git-gap census's parked effect targets (`persistence_effects` has no typed
 *    write on every arm), and the tie-break on `a.id`/`id` columns, which hold uuids and integers that sort alike.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { unboundCredentials } from '../../src/commands/access-serves.ts';
import { runQuarantine } from '../../src/commands/quarantine.ts';
import { declarePersistenceProtocol } from '../../src/core/persistence/protocol.ts';
import { listSuppressedWrites } from '../../src/core/persistence/refusal-breaker.ts';
import { createSource, parityArms, type ParityArm } from './harness.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { arms, resetArm } = parityArms(testBackends());

/** Byte order and en_US order of the same keys; `en_US` is what a Postgres brain with an en_US collation answers. */
interface Orders { bytes: string[]; enUS: string[] }

/** The same keys in byte order and in en_US order: `-` is ignored at first (`ab` < `a-z`), case only breaks ties (`a` < `B`). */
const orders = (bytes: string[], enUS: string[]): Orders => ({ bytes, enUS });

const SOURCES = orders(['a-z', 'ab'], ['ab', 'a-z']);
const MIXED = orders(['B', 'a-z', 'ab'], ['ab', 'a-z', 'B']);
const SLUGS = orders(['notes/a-z', 'notes/ab'], ['notes/ab', 'notes/a-z']);
const MIXED_SLUGS = orders(['notes/B', 'notes/a-z', 'notes/ab'], ['notes/ab', 'notes/a-z', 'notes/B']);
const SYMBOLS = orders(['Zaed', 'a-z', 'ab', 'alpha'], ['ab', 'alpha', 'a-z', 'Zaed']);
const PATHS = orders(['B.txt', 'a-z.txt', 'ab.txt'], ['ab.txt', 'a-z.txt', 'B.txt']);

const jsBytes = (keys: readonly string[]): string[] => [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** The collation of the database a Postgres arm is connected to. */
async function postgresCollation(engine: BrainEngine): Promise<string> {
  const rows = await engine.executeRaw<{ datcollate: string }>('SELECT datcollate FROM pg_database WHERE datname = current_database()');
  return rows[0]!.datcollate;
}

/** What `arm` must answer: en_US order on a Postgres arm (after proving its collation is en_US), byte order on the others. */
async function expectedOrder(arm: ParityArm, o: Orders): Promise<string[]> {
  if (arm.backend !== 'postgres') return o.bytes;
  expect(await postgresCollation(arm.engine), 'the Postgres test database must use an en_US collation for this pin to mean anything').toMatch(/^en_US/);
  return o.enUS;
}

/** Run `seedAndRead` on every arm from a reset brain; each answer must equal that arm's own order of `o`. */
function textOrderCase(name: string, o: Orders, seedAndRead: (engine: BrainEngine, backend: ParityArm['backend']) => Promise<string[]>, cut = false): void {
  test(name, async () => {
    expect(arms().length).toBeGreaterThan(0);
    expect(jsBytes(o.bytes)).toEqual(o.bytes);
    expect(o.enUS).not.toEqual(o.bytes);
    // A list cut at a limit keeps different rows in each order; every other list holds the same keys in both.
    if (!cut) expect([...o.enUS].sort()).toEqual([...o.bytes].sort());
    for (const arm of arms()) {
      await resetArm(arm);
      const answer = await seedAndRead(arm.engine, arm.backend).catch((error: unknown) => {
        if (error instanceof Error) error.message = `[${arm.backend}] ${error.message}`;
        throw error;
      });
      expect({ backend: arm.backend, answer }).toEqual({ backend: arm.backend, answer: await expectedOrder(arm, o) });
    }
  }, 120_000);
}

const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '', frontmatter: {} });
const activation = (operationId: string) => ({ generation: 1, runId: null, operationId, inputPin: 'p', inputSize: 1, completeness: '{}',
  setHash: 'h', restoreOf: null, activationId: null, locator: null });
const pendingItems = (keys: readonly string[]) => keys.map(item_key => ({ item_key, identity_hash: `id-${item_key}`, action: 'published',
  preimage: null, preimage_bytes: null, pending: true }));

describe('engine text order: a Postgres brain sorts by its collation, PGLite and the Rust engine by bytes', () => {
  describe('listGenerationSourceIncarnations (generation-repair.ts, ORDER BY id)', () => {
    textOrderCase('lists source ids', SOURCES, async (engine, backend) => {
      for (const id of SOURCES.bytes) await createSource(engine, backend, id);
      return (await engine.listGenerationSourceIncarnations(['ab', 'a-z', 'missing'])).map(row => row.id);
    });
  });

  describe('listAliasTargets (alias-orphans.ts, ORDER BY source_id, slug)', () => {
    /** One soft-deleted page per (source, slug) that an alias still names. */
    async function orphanAliases(engine: BrainEngine, backend: ParityArm['backend'], targets: ReadonlyArray<readonly [string, string]>): Promise<string[]> {
      for (const id of new Set(targets.map(([source]) => source))) if (id !== 'default') await createSource(engine, backend, id);
      for (const [sourceId, slug] of targets) {
        await engine.putPage(slug, note(slug), { sourceId });
        await engine.setPageAliases(slug, sourceId, [`alias of ${sourceId} ${slug}`]);
        await engine.softDeletePage(slug, { sourceId });
      }
      return (await engine.listAliasTargets(null)).map(row => `${row.source_id} ${row.slug}`);
    }
    textOrderCase('orders the targets by source id', orders(SOURCES.bytes.map(s => `${s} notes/one`), SOURCES.enUS.map(s => `${s} notes/one`)),
      (engine, backend) => orphanAliases(engine, backend, SOURCES.enUS.map(s => [s, 'notes/one'] as const)));
    textOrderCase('orders the targets of one source by slug', orders(SLUGS.bytes.map(s => `default ${s}`), SLUGS.enUS.map(s => `default ${s}`)),
      (engine, backend) => orphanAliases(engine, backend, SLUGS.enUS.map(s => ['default', s] as const)));
  });

  describe('listQualifiedSymbolNames (chunk-reads.ts, ORDER BY symbol_name_qualified)', () => {
    async function seedSymbols(engine: BrainEngine): Promise<void> {
      await engine.putPage('src/names', { type: 'code', page_kind: 'code', title: 'names (typescript)', compiled_truth: 'names', timeline: '' } as never);
      await installChunks(engine, 'src/names', SYMBOLS.enUS.map((name, index) => chunk(index, `function ${index}() {}`,
        { language: 'typescript', symbol_name: name, symbol_type: 'function', symbol_name_qualified: name })));
    }
    textOrderCase('lists the qualified names a symbol is contained in', SYMBOLS, async engine => {
      await seedSymbols(engine);
      return engine.listQualifiedSymbolNames('default', 'a', { match: 'contains', limit: 25 });
    });
    textOrderCase('cuts the list at its limit in that order', orders(SYMBOLS.bytes.slice(0, 2), SYMBOLS.enUS.slice(0, 2)), async engine => {
      await seedSymbols(engine);
      return engine.listQualifiedSymbolNames('default', 'a', { match: 'contains', limit: 2 });
    }, true);
  });

  describe('listPendingGenerationMembers (generation-activations.ts, ORDER BY source_id, kind, owner_key, retired, item_key)', () => {
    /** One live generation per (source, kind, owner) holding pending members `items`; the read lists them all. */
    async function pending(engine: BrainEngine, backend: ParityArm['backend'],
      rows: ReadonlyArray<{ source: string; kind: string; owner: string; items: readonly string[] }>, pick: (row: { source_id: string; kind: string; owner_key: string; slug: string }) => string): Promise<string[]> {
      for (const source of new Set(rows.map(row => row.source))) await createSource(engine, backend, source);
      let n = 0;
      for (const row of rows) {
        await engine.transaction(tx => tx.activateGenerationRows({ sourceId: row.source, kind: row.kind, ownerKey: row.owner }, null,
          activation(`pending-${n++}`), pendingItems(row.items)));
      }
      const sources = [...new Set(rows.map(row => row.source))];
      return (await engine.listPendingGenerationMembers(sources, null)).map(pick);
    }
    textOrderCase('orders members by source id', SOURCES, (engine, backend) => pending(engine, backend,
      SOURCES.enUS.map(source => ({ source, kind: 'managed_walk', owner: 'input:one', items: ['notes/one'] })), row => row.source_id));
    textOrderCase('orders members of one source by generation kind', MIXED, (engine, backend) => pending(engine, backend,
      MIXED.enUS.map(kind => ({ source: 'ord-kind', kind, owner: 'input:one', items: ['notes/one'] })), row => row.kind));
    textOrderCase('orders members of one kind by owner key', orders(MIXED.bytes.map(k => `input:${k}`), MIXED.enUS.map(k => `input:${k}`)), (engine, backend) => pending(engine, backend,
      MIXED.enUS.map(k => ({ source: 'ord-owner', kind: 'managed_walk', owner: `input:${k}`, items: ['notes/one'] })), row => row.owner_key));
    textOrderCase('orders the members of one generation by item key', MIXED_SLUGS, (engine, backend) => pending(engine, backend,
      [{ source: 'ord-item', kind: 'managed_walk', owner: 'input:one', items: MIXED_SLUGS.enUS }], row => row.slug));
  });

  describe('listGenerationOrphanCandidates (generation-activations.ts, ORDER BY source_id, kind, owner_key, slug, id)', () => {
    /** One pending activation per (source, kind, owner) whose `create` members are live pages; the read lists them all. */
    async function orphans(engine: BrainEngine, backend: ParityArm['backend'],
      rows: ReadonlyArray<{ source: string; kind: string; owner: string; slugs: readonly string[] }>, pick: (row: { source_id: string; kind: string; owner_key: string; slug: string }) => string): Promise<string[]> {
      for (const source of new Set(rows.map(row => row.source))) await createSource(engine, backend, source);
      let n = 0;
      for (const row of rows) {
        for (const slug of row.slugs) await engine.putPage(slug, note(slug), { sourceId: row.source });
        const activationId = `00000000-0000-8000-a000-${String(++n).padStart(12, '0')}`;
        await engine.transaction(tx => tx.recordGenerationActivation({ sourceId: row.source, kind: row.kind, ownerKey: row.owner },
          { activationId, expectedGeneration: 0, inputPin: 'p', setHash: 'h',
            members: row.slugs.map(slug => ({ slug, action: 'create', identity: `id-${slug}`, before: null })) }));
      }
      const sources = [...new Set(rows.map(row => row.source))];
      return (await engine.listGenerationOrphanCandidates(sources, null)).map(pick);
    }
    textOrderCase('orders candidates by source id', SOURCES, (engine, backend) => orphans(engine, backend,
      SOURCES.enUS.map(source => ({ source, kind: 'orphan_walk', owner: 'input:one', slugs: ['notes/one'] })), row => row.source_id));
    textOrderCase('orders candidates of one source by generation kind', MIXED, (engine, backend) => orphans(engine, backend,
      MIXED.enUS.map(kind => ({ source: 'ord-kind', kind, owner: 'input:one', slugs: ['notes/one'] })), row => row.kind));
    textOrderCase('orders candidates of one kind by owner key', orders(MIXED.bytes.map(k => `input:${k}`), MIXED.enUS.map(k => `input:${k}`)), (engine, backend) => orphans(engine, backend,
      MIXED.enUS.map(k => ({ source: 'ord-owner', kind: 'orphan_walk', owner: `input:${k}`, slugs: ['notes/one'] })), row => row.owner_key));
    textOrderCase('orders the candidates of one activation by slug', SLUGS, (engine, backend) => orphans(engine, backend,
      [{ source: 'ord-slug', kind: 'orphan_walk', owner: 'input:one', slugs: SLUGS.enUS }], row => row.slug));
  });

  describe('readGitGapSourceRows (git-gap-census.ts, GROUP BY 1 ORDER BY 1)', () => {
    textOrderCase('orders the link sources of a source', orders(['a-z', 'ab', 'b-c'], ['ab', 'a-z', 'b-c']), async (engine, backend) => {
      await createSource(engine, backend, 'gap', {}, '/var/brain/gap');
      await engine.putPage('notes/from', note('From'), { sourceId: 'gap' });
      for (const [index, linkSource] of ['b-c', 'ab', 'a-z'].entries()) {
        await engine.putPage(`notes/to-${index}`, note(`To ${index}`), { sourceId: 'gap' });
        await engine.addLink('notes/from', `notes/to-${index}`, 'ctx', 'mentions', linkSource, undefined, undefined, { fromSourceId: 'gap', toSourceId: 'gap' });
      }
      return (await engine.readGitGapSourceRows('gap', ['frontmatter'], 'sync-hold')).links.map(row => row.link_source);
    });
    textOrderCase('orders the hold codes of a source', MIXED, async (engine, backend) => {
      await createSource(engine, backend, 'gap', {}, '/var/brain/gap');
      const incarnation = (await engine.readGitGapSourceRow('gap'))!.incarnation;
      for (const [index, code] of ['ab', 'B', 'a-z'].entries()) {
        await engine.writeOpCheckpointRecord('sync-hold', `hold-${index}`, [{ source_id: 'gap', incarnation, code }]);
      }
      return (await engine.readGitGapSourceRows('gap', ['frontmatter'], 'sync-hold')).holds.map(row => row.code!);
    });
  });

  describe('listUnboundClientIds (access-setup.ts, ORDER BY client_id)', () => {
    // Ids that differ only by '-', '.', '_' and a letter: en_US ignores the punctuation first, then breaks the tie on it.
    const CLIENTS = orders(['a-z', 'a.b', 'a_b', 'ab'], ['a.b', 'a_b', 'ab', 'a-z']);
    textOrderCase('lists the client ids bound to no member', CLIENTS, async engine => {
      for (const id of CLIENTS.enUS) await engine.insertOauthClient({ client_id: id, client_name: `Client ${id}` });
      return engine.listUnboundClientIds();
    });
  });

  describe('listKeysReadingSource (access-setup.ts, ORDER BY name)', () => {
    textOrderCase('lists the member keys that still read a source by name', MIXED, async engine => {
      for (const name of MIXED.enUS) {
        await engine.insertAccessToken({ name, token_hash: `h-${name}`, scopes: ['read'], permissions: {}, source_grant: 'federated',
          source_id: 'default', federated_read: ['default', 'b-c'], allowed_operations: null, takes_holders: null, member_id: 'alice-example' });
      }
      return (await engine.listKeysReadingSource('b-c')).map(row => row.name);
    });
  });

  // The three callers below sent master's statement through executeRaw; part 9 first moved them onto typed members that
  // sort in byte order (COLLATE "C"), so a Postgres brain listed them in another order than master. Each case calls the
  // caller itself, so the pin holds whatever member the caller reads.
  describe('unboundCredentials token names (access-serves.ts, master ORDER BY name)', () => {
    textOrderCase('gbrain access serves lists the token names bound to no member', MIXED, async engine => {
      for (const name of MIXED.enUS) {
        await engine.insertAccessToken({ name, token_hash: `h-${name}`, scopes: ['read'], permissions: {}, source_grant: null,
          source_id: null, federated_read: null, allowed_operations: null, takes_holders: null, member_id: null });
      }
      return (await unboundCredentials(engine, 'alice-example')).filter(u => u.kind === 'token').map(u => u.name);
    });
  });

  describe('gbrain quarantine clear (quarantine.ts, master ORDER BY source_id)', () => {
    textOrderCase('names the sources holding an ambiguous slug', SOURCES, async (engine, backend) => {
      for (const id of SOURCES.bytes) {
        await createSource(engine, backend, id);
        await engine.putPage('notes/dup', note(`dup in ${id}`), { sourceId: id });
      }
      const errors: string[] = [];
      const origError = console.error;
      const origExit = process.exit;
      console.error = (...a: unknown[]) => { errors.push(a.map(String).join(' ')); };
      (process.exit as unknown as (code?: number) => void) = ((code?: number) => { throw new Error(`__EXIT_${code ?? 0}__`); }) as never;
      try {
        await expect(runQuarantine(engine, ['clear', 'notes/dup'])).rejects.toThrow('__EXIT_2__');
      } finally {
        console.error = origError;
        process.exit = origExit;
      }
      const listed = /exists in 2 sources: (.+)\.\n/.exec(errors.join('\n'));
      expect(listed, errors.join('\n')).not.toBeNull();
      return listed![1]!.split(', ');
    });
  });

  describe('listSuppressedWrites (refusal-breaker.ts, master ORDER BY slug LIMIT $4)', () => {
    /** Three refused `submit_job` attempts of one write per slug in 'default': the breaker's default threshold. */
    async function refuse(engine: BrainEngine, backend: ParityArm['backend'], slugs: readonly string[]): Promise<void> {
      const membership = await engine.readSourceMembership('default');
      if (!membership) throw new Error('no default source');
      let n = 0;
      for (const slug of slugs) {
        for (let attempt = 0; attempt < 3; attempt++) {
          const row = await engine.insertWriteRequest({
            principalKind: 'local_cli', principalId: 'breaker', requestId: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
            operation: 'submit_job', sourceId: 'default', sourceIncarnation: membership.incarnation, pageId: null, slug, worktreeId: null,
            topologyGeneration: null, digest: `d-${slug}`, intent: {}, authority: {}, intentBytes: 0, terminalReservation: 0, targetKind: 'page',
            protocolVersion: 1, admitterVersion: 'v-breaker', admitterHostId: null, counterKeys: [], clientRequestId: null, state: 'queued',
            deferredRefreshId: null,
          });
          const completion = { id: row.id, state: 'failed' as const, outcome: null, errorCode: 'revision_conflict', errorMessage: null,
            consumerVersion: 'v-breaker', consumerHostId: null, errorDetail: null, resultBytes: 0, counterKeys: [], intentBytes: 0,
            retainedBytes: 0, terminalReservation: 0, probePurges: false };
          // The Rust engine does not serve completeWriteRow; its fixture settles the row through the store (carried-jobs-reads.test.ts).
          if (backend === 'rust') await (engine as RustEngine).openStore('text-order-pin breaker fixture').brain.completeWriteRow(completion);
          else await engine.transaction(async tx => { await declarePersistenceProtocol(tx); await tx.completeWriteRow(completion); });
        }
      }
    }
    textOrderCase('gbrain doctor lists the slugs the refusal breaker holds back', MIXED, async (engine, backend) => {
      await refuse(engine, backend, MIXED.enUS);
      return (await listSuppressedWrites(engine, 'default')).map(row => row.slug);
    });
    textOrderCase('cuts the held-back slugs at the limit in that order', orders(MIXED.bytes.slice(0, 2), MIXED.enUS.slice(0, 2)), async (engine, backend) => {
      await refuse(engine, backend, MIXED.enUS);
      return (await listSuppressedWrites(engine, 'default', 2)).map(row => row.slug);
    }, true);
  });

  describe('the file reads (files-ops.ts, ORDER BY storage_path / page_slug, filename, id)', () => {
    const file = (storage_path: string, over: Record<string, unknown> = {}) => ({ page_slug: null as string | null, filename: storage_path, storage_path,
      mime_type: 'text/plain' as string | null, size_bytes: 5, content_hash: `h-${storage_path}`, ...over });
    const seedFiles = async (engine: BrainEngine, paths: readonly string[], over: (path: string) => Record<string, unknown> = () => ({})) => {
      for (const path of paths) await engine.upsertCliFileRow(file(path, over(path)), { storage: 'local' });
    };
    textOrderCase('listFileRowsForVerify orders by storage path', PATHS, async engine => {
      await seedFiles(engine, PATHS.enUS);
      return (await engine.listFileRowsForVerify()).map(row => String(row.storage_path));
    });
    textOrderCase('listReadableFilePaths orders by storage path', PATHS, async engine => {
      await seedFiles(engine, PATHS.enUS);
      return (await engine.listReadableFilePaths(undefined, false)).map(row => String(row.storage_path));
    });
    textOrderCase('listReadableFileRows orders the files of one page by filename', PATHS, async engine => {
      await engine.putPage('notes/open', note('Open'));
      await seedFiles(engine, PATHS.enUS, () => ({ page_slug: 'notes/open' }));
      return (await engine.listReadableFileRows('notes/open', false)).map(row => String(row.filename));
    });
    textOrderCase('listReadableFileRows orders the files of every page by page slug', SLUGS, async engine => {
      for (const slug of SLUGS.enUS) await engine.putPage(slug, note(slug));
      await seedFiles(engine, SLUGS.enUS, path => ({ page_slug: path, filename: 'same.txt', storage_path: `f/${path}` }));
      return (await engine.listReadableFileRows(undefined, false)).map(row => String(row.page_slug));
    });
  });
});
