/**
 * Engine parity for the recorded-origin census (persistence/file-claims.ts `findLiveFileClaimants`): which other live
 * pages of a source record a file, read through the typed members `readSourceMaxPageId` and `listFileClaimCandidates`
 * (engine-sql/file-claims.ts on the SQL engines, rust/crates/gbrain-store/src/file_claims.rs on Rust).
 *
 * Fail-first: on rust-engine/multiuser a94db7991a the member case fails on every arm (the members did not exist) and
 * the shared-origin delete stops on the Rust arm (the census was two `executeRaw` statements, which Rust refuses).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: (1) `readSourceMaxPageId` answers the source's highest page id, tombstones included, and 0 for a source
 *    with no page; (2) `listFileClaimCandidates` answers the live pages of that source only, in the id window
 *    (after < id <= max), never the asking page, whose recorded path names the file (edge spaces trimmed; on POSIX a
 *    backslash is a file-name character, on Windows a separator) or whose `file:` URI ends with one of the names, in id
 *    order, 100 at a time; (3) inside a transaction both read that transaction's own writes, and a rolled-back write is
 *    never seen; (4) a managed delete of a page whose file another live page records keeps the file, publishes
 *    database-only (`shared_origin`) and names the survivor; a survivor that changes before publication refuses
 *    `source_changed` and removes nothing.
 *  - Regression: the census was raw SQL, so on Rust every managed removal stopped at preparation (conflict row 61a).
 *  - Why existing coverage misses it: test/page-prepare-shared-origin-6517.test.ts and test/file-claims-win32-6659.test.ts
 *    run on PGLite and Postgres only.
 *  - Seams: the persistence fault point `consumer:prepared` disturbs the survivor between preparation and publication,
 *    as test/page-prepare-shared-origin-6517.test.ts does. Real engines, a real Git checkout.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { describe, expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from '../helpers/write-attribution.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { operations } from '../../src/core/operations.ts';
import { writerAdminState } from '../../src/core/persistence/admin-intent.ts';
import { runPersistenceAdministration } from '../../src/core/persistence/administration.ts';
import { withCoordinatedWrite } from '../../src/core/persistence/context.ts';
import { installFaultHook } from '../../src/core/persistence/fault-points.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';

const { parityTest } = parityArms(testBackends());

const note = (engine: BrainEngine, sourceId: string, slug: string, fields: { source_path?: string; source_uri?: string }) =>
  engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `The body of ${slug}.`, timeline: '', frontmatter: {}, ...fields }, { sourceId });

describe('the recorded-origin census', () => {
  parityTest('the members: the id ceiling, the window, the name and URI predicates, the page size and a transaction view', {
    methods: ['readSourceMaxPageId', 'listFileClaimCandidates', 'putPage', 'softDeletePage', 'transaction'],
    timeout: 120_000,
  }, async (engine, backend) => {
    for (const id of ['census-a', 'census-b', 'census-empty', 'census-many']) await createSource(engine, backend, id, {}, `/srv/brains/${id}`);
    const self = await note(engine, 'census-a', 'notes/self', { source_path: 'notes/target.md' });
    const plain = await note(engine, 'census-a', 'notes/plain', { source_path: 'other/target.md' });
    await note(engine, 'census-a', 'notes/spaced', { source_path: ' spaced/target.md ' });
    await note(engine, 'census-a', 'notes/backslash', { source_path: 'win\\target.md' });
    await note(engine, 'census-a', 'notes/uri', { source_uri: 'file:///srv/brains/census-a/uri/target.md' });
    await note(engine, 'census-a', 'notes/other-name', { source_path: 'notes/other.md' });
    const gone = await note(engine, 'census-a', 'notes/gone', { source_path: 'gone/target.md' });
    await engine.softDeletePage('notes/gone', { sourceId: 'census-a' });
    await note(engine, 'census-b', 'notes/elsewhere', { source_path: 'b/target.md' });

    const maxA = await engine.readSourceMaxPageId('census-a');
    const window = { sourceId: 'census-a', pageId: Number(self.id), afterId: 0, maxId: maxA, fileName: 'target.md', uriNames: ['target.md'], win32: false };
    const slugs = async (read: typeof window, on: BrainEngine = engine) => (await on.listFileClaimCandidates(read)).map(row => row.slug);
    const rows = await engine.listFileClaimCandidates(window);
    const ids = rows.map(row => row.id);

    // 102 pages that name the file: the first page holds 100, the next starts after the last id it returned.
    for (let i = 0; i < 102; i++) await note(engine, 'census-many', `many/p${String(i).padStart(3, '0')}`, { source_path: `p${i}/target.md` });
    const manyMax = await engine.readSourceMaxPageId('census-many');
    const many = { ...window, sourceId: 'census-many', pageId: 0, maxId: manyMax };
    const first = await engine.listFileClaimCandidates(many);
    const rest = await slugs({ ...many, afterId: first[first.length - 1]!.id });

    // A transaction reads its own writes; a rolled-back one leaves the answer as it was.
    const inTx = await engine.transaction(async tx => {
      await note(tx, 'census-a', 'notes/in-tx', { source_path: 'tx/target.md' });
      const max = await tx.readSourceMaxPageId('census-a');
      return { ceilingMoved: max > maxA, slugs: await slugs({ ...window, maxId: max }, tx) };
    });
    const rolledBack = await engine.transaction(async tx => {
      await note(tx, 'census-a', 'notes/rolled-back', { source_path: 'rolled/target.md' });
      throw new Error('roll back');
    }).then(() => 'committed', (error: Error) => error.message);
    const afterTx = await slugs({ ...window, maxId: await engine.readSourceMaxPageId('census-a') });

    const out = {
      ceilingIsLastPageTombstoneIncluded: maxA === Number(gone.id),
      emptySource: await engine.readSourceMaxPageId('census-empty'),
      noSuchSource: await engine.readSourceMaxPageId('census-none'),
      posix: rows.map(row => ({ slug: row.slug, source_path: row.source_path, source_uri: row.source_uri })),
      idOrder: ids.every((id, i) => typeof id === 'number' && (i === 0 || id > ids[i - 1]!)),
      win32: await slugs({ ...window, win32: true }),
      backslashName: await slugs({ ...window, fileName: 'win\\target.md' }),
      inclusiveCeiling: await slugs({ ...window, maxId: Number(plain.id) }),
      afterId: await slugs({ ...window, afterId: Number(plain.id) }),
      otherName: await slugs({ ...window, fileName: 'other.md', uriNames: [] }),
      otherSource: await slugs({ ...window, sourceId: 'census-b', maxId: await engine.readSourceMaxPageId('census-b') }),
      manyFirst: { count: first.length, last: first[first.length - 1]!.slug },
      manyRest: rest,
      inTx, rolledBack, afterTx,
    };
    expect(out.posix.map(row => row.slug)).toEqual(['notes/plain', 'notes/spaced', 'notes/uri']);
    expect(out.win32).toEqual(['notes/plain', 'notes/spaced', 'notes/backslash', 'notes/uri']);
    expect(out.inTx.slugs).toContain('notes/in-tx');
    expect(out.afterTx).not.toContain('notes/rolled-back');
    expect(out.manyFirst.count).toBe(100);
    return out;
  });

  parityTest('a managed delete of a page whose file another live page records keeps the file and names the survivor; a survivor changed before publication refuses', {
    methods: ['readSourceMaxPageId', 'listFileClaimCandidates', 'putPage', 'softDeletePage', 'worktreeClaimStore'],
    requires: 'managed_persistence',
    timeout: 120_000,
  }, async (engine, backend) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-file-claims-')));
    try {
      return await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined }, async () => {
        const root = join(home, 'vault');
        mkdirSync(join(root, 'notes'), { recursive: true });
        execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main']);
        execFileSync('git', ['-C', root, 'config', 'user.name', 'Example']);
        execFileSync('git', ['-C', root, 'config', 'user.email', 'example@example.invalid']);
        const file = join(root, 'notes', 'alpha-example.md');
        const bytes = '---\ntitle: Alpha example\ntype: note\n---\nThe shared file.\n';
        writeFileSync(file, bytes);
        execFileSync('git', ['-C', root, 'add', '.']);
        execFileSync('git', ['-C', root, 'commit', '-qm', 'notes']);
        await createSource(engine, backend, 'vault', {}, root);
        // The page that owns the file by path, and two pages that record the same file by URI (a duplicate origin a
        // brain written before #6948 can hold; a URI twin needs no dropped index on any engine).
        await note(engine, 'vault', 'notes/alpha-example', { source_path: 'notes/alpha-example.md' });
        const uri = pathToFileURL(file).href;
        await note(engine, 'vault', 'notes/alpha-twin', { source_uri: uri });
        await note(engine, 'vault', 'notes/alpha-twin-b', { source_uri: uri });
        const reviewed = async (operation: string) => ({ admin_intent: operation, expected_state: await writerAdminState(engine) });
        await runPersistenceAdministration(engine, 'writer_claim', { source_id: 'vault', path: root, ...await reviewed('writer_claim') });
        const ctx = { engine, sourceId: 'vault', remote: false as const, writeWaitMs: 15_000,
          config: { engine: engine.kind, embedding_disabled: true }, dryRun: false, logger: { info() {}, warn() {}, error() {}, debug() {} } };
        const del = async (request_id = randomUUID()) => {
          const snapshot = await engine.readPageSnapshot('notes/alpha-example', { sourceId: 'vault' });
          try {
            return await operations.find(o => o.name === 'delete_page')!.handler(ctx as never,
              { slug: 'notes/alpha-example', source_id: 'vault', request_id, expected_revision: snapshot!.revision }) as Record<string, any>;
          } catch (error) {
            return { refused: (error as { code?: string }).code ?? String(error), message: String((error as Error).message) };
          }
        };
        const live = async (slug: string) => {
          const snapshot = await engine.readPageSnapshot(slug, { sourceId: 'vault', includeDeleted: true });
          return snapshot ? !snapshot.page.deleted_at : null;
        };
        try {
          // The survivor changes between preparation and publication: the second twin is deleted.
          const requestId = randomUUID();
          installFaultHook(async (point, detail) => {
            if (point !== 'consumer:prepared' || detail.requestId !== requestId) return;
            await engine.transaction(tx => withCoordinatedWrite(tx, ['vault'],
              () => tx.softDeletePage('notes/alpha-twin-b', { sourceId: 'vault' }), TEST_WRITE_ATTRIBUTION));
          });
          let refused: Record<string, any>;
          try { refused = await del(requestId); } finally { installFaultHook(undefined); }
          const afterRefusal = { code: refused.refused ?? 'committed', changed: String(refused.message ?? '').includes('pages recording the shared file changed'),
            pageLive: await live('notes/alpha-example'), fileKept: existsSync(file) && readFileSync(file, 'utf8') === bytes };
          expect(afterRefusal).toEqual({ code: 'source_changed', changed: true, pageLive: true, fileKept: true });
          // With nothing disturbed, the same delete commits database-only and names the surviving twin.
          const done = await del();
          const committed = { state: done.state ?? done.refused, status: done.status ?? null, written: done.write_through?.written ?? null,
            skipped: done.write_through?.skipped ?? null, namesSurvivor: String(done.write_through?.warning ?? '').includes('Another page of this source records the same file: notes/alpha-twin.'),
            pageLive: await live('notes/alpha-example'), survivorLive: await live('notes/alpha-twin'), fileKept: existsSync(file) && readFileSync(file, 'utf8') === bytes };
          expect(committed).toEqual({ state: 'committed', status: 'soft_deleted', written: false, skipped: 'shared_origin', namesSurvivor: true,
            pageLive: false, survivorLive: true, fileKept: true });
          return { afterRefusal, committed };
        } finally { await disposePersistenceConsumer(engine); }
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
