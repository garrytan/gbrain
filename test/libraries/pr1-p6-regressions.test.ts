import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { librariesDoctorCheck } from '../../src/commands/doctor/checks/libraries.ts';
import { finalizeCheckFixes } from '../../src/commands/doctor/check-fix.ts';
import { BUILTIN_LIBRARY_ADAPTERS } from '../../src/core/libraries/adapters/builtin.ts';
import { resolveLibraryCaller } from '../../src/core/libraries/grants.ts';
import { ReadOnlyLibraryStorage } from '../../src/core/libraries/storage-ro.ts';
import { LocalStorage } from '../../src/core/storage/local.ts';
import { wrapBuiltinAdapter } from '../../src/libraries/adapter-ipc.ts';
import { cacheStats, writeCachedSlice } from '../../src/libraries/cache.ts';
import { lookupPinByCitationId, openLibraryCatalog, readCatalogState, stagingDbPath } from '../../src/libraries/catalog.ts';
import { resolveLibraryDir } from '../../src/libraries/fs-guard.ts';
import { indexLibrary } from '../../src/libraries/indexer.ts';
import { reopenLibraryCitation } from '../../src/libraries/reopen.ts';
import {
  attachLibraryHost,
  disconnectLibraryHost,
  indexLibraryHost,
  searchLibrariesHost,
} from '../../src/libraries/runtime.ts';

let sharedEngine: PGLiteEngine;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeAll(async () => {
  const dbDir = makeTempDir('gbrain-pr1-p6-db-');
  sharedEngine = new PGLiteEngine();
  await sharedEngine.connect({ engine: 'pglite', database_path: dbDir });
  await sharedEngine.initSchema();
});

afterAll(async () => {
  try { await sharedEngine.disconnect(); } catch {}
  for (const d of tempDirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

async function resetLibraryTables(): Promise<void> {
  await sharedEngine.executeRaw('DELETE FROM library_grants', []);
  await sharedEngine.executeRaw('DELETE FROM library_session_taint', []);
  await sharedEngine.executeRaw('DELETE FROM libraries', []);
}

describe('PR 1 P6-B1, P6-B2 & Opus #2 regressions', () => {
  test('P6-B1 & P6-B2: disconnect+reattach on secondary host bypasses unchanged no-op, purges prior-epoch cache/snapshots/pins/staging, and blocks revoked pre-disconnect citations', async () => {
    await resetLibraryTables();
    const home = makeTempDir('gbrain-p6-home-');
    const corpusV1 = makeTempDir('gbrain-p6-corpus-v1-');
    const corpusV2 = makeTempDir('gbrain-p6-corpus-v2-');

    writeFileSync(
      join(corpusV1, 'issue.jsonl'),
      JSON.stringify({
        publication: 'Old Chronicle',
        issue_date: '1906-04-18',
        page: 1,
        headline: 'Revoked Pre-Disconnect Secret',
        text: 'Confidential pre-disconnect archive slice alpha.',
      }) + '\n',
    );
    writeFileSync(
      join(corpusV2, 'issue.jsonl'),
      JSON.stringify({
        publication: 'New Gazette',
        issue_date: '1906-04-20',
        page: 2,
        headline: 'Fresh Reattached Edition',
        text: 'Clean post-reattach archive slice beta.',
      }) + '\n',
    );

    // 1. Attach + index v1 on Brain Host A (epoch 0)
    const epochLib = await attachLibraryHost(sharedEngine, {
      librarySlug: 'epoch-reattach-lib',
      title: 'Epoch Reattach Lib',
      adapterId: 'newspaper-ocr-v1',
      backend: 'local',
      bucketUri: corpusV1,
      configuredBackupBucket: null,
      gbrainHome: home,
    });
    const idx1 = await indexLibraryHost(sharedEngine, {
      librarySlug: 'epoch-reattach-lib',
      gbrainHome: home,
    });
    expect(idx1.status).toBe('indexed');
    const caller = resolveLibraryCaller({ remote: false });
    const search1 = await searchLibrariesHost(sharedEngine, {
      query: 'Confidential pre-disconnect',
      caller,
      explicitScope: true,
      gbrainHome: home,
    });
    expect(search1.items.length).toBe(1);
    const oldCitId = search1.items[0]!.citation_id;
    const oldSnapId = idx1.snapshot_id;

    // Seed local slice cache AND a stale staging file under epoch 0
    const libDir = resolveLibraryDir(home, epochLib.library_id);
    const catBefore = openLibraryCatalog(libDir);
    writeCachedSlice(libDir, catBefore, oldCitId, Buffer.from('Confidential pre-disconnect archive slice alpha.'), 1024 * 1024);
    expect(cacheStats(catBefore).entries).toBe(1);
    expect(lookupPinByCitationId(catBefore, oldCitId)).not.toBeNull();
    catBefore.close();
    const staleStaging = stagingDbPath(libDir, 'stale_prior_epoch');
    mkdirSync(join(libDir, 'snapshots'), { recursive: true });
    writeFileSync(staleStaging, 'stale-staging-bytes');

    // 2. Simulate disconnect + reattach from a DIFFERENT Brain Host (DB disconnect_epoch increments
    //    and active_snapshot_id resets to NULL, while this host's local catalog.sqlite stays at epoch 0!)
    const otherHostHome = makeTempDir('gbrain-p6-other-host-');
    await disconnectLibraryHost(sharedEngine, 'epoch-reattach-lib', { gbrainHome: otherHostHome });
    await attachLibraryHost(sharedEngine, {
      librarySlug: 'epoch-reattach-lib',
      title: 'Epoch Reattach Lib v1 Same Corpus',
      adapterId: 'newspaper-ocr-v1',
      backend: 'local',
      bucketUri: corpusV1,
      configuredBackupBucket: null,
      gbrainHome: otherHostHome,
    });

    // P6-B1: Re-indexing SAME corpus on Brain Host A MUST NOT return 'up_to_date' no-op!
    const reindexSame = await indexLibraryHost(sharedEngine, {
      librarySlug: 'epoch-reattach-lib',
      gbrainHome: home,
    });
    expect(reindexSame.status).toBe('indexed');
    const catMid = openLibraryCatalog(libDir, { readonly: true });
    expect(readCatalogState(catMid).observed_disconnect_epoch).toBe(1);
    expect(cacheStats(catMid).entries).toBe(0);
    catMid.close();
    expect(existsSync(staleStaging)).toBe(false);

    // 3. Now simulate disconnect + reattach to a NEW corpus (v2) from another host (epoch 2)
    await disconnectLibraryHost(sharedEngine, 'epoch-reattach-lib', { gbrainHome: otherHostHome });
    await attachLibraryHost(sharedEngine, {
      librarySlug: 'epoch-reattach-lib',
      title: 'Epoch Reattach Lib v2',
      adapterId: 'newspaper-ocr-v1',
      backend: 'local',
      bucketUri: corpusV2,
      configuredBackupBucket: null,
      gbrainHome: otherHostHome,
    });

    // Seed cache again before re-indexing v2
    const catPreV2 = openLibraryCatalog(libDir);
    writeCachedSlice(libDir, catPreV2, oldCitId, Buffer.from('Leaked prior epoch slice'), 1024 * 1024);
    catPreV2.close();

    // P6-B2: Re-index for v2 advances observed_disconnect_epoch to 2 AND purges prior-epoch pins, snapshots & cache
    const idx2 = await indexLibraryHost(sharedEngine, {
      librarySlug: 'epoch-reattach-lib',
      gbrainHome: home,
    });
    expect(idx2.status).toBe('indexed');
    expect(idx2.snapshot_id).not.toBe(oldSnapId);

    const catAfter = openLibraryCatalog(libDir, { readonly: true });
    try {
      expect(readCatalogState(catAfter).observed_disconnect_epoch).toBe(2);
      expect(cacheStats(catAfter).entries).toBe(0);
      expect(lookupPinByCitationId(catAfter, oldCitId)).toBeNull();
    } finally {
      catAfter.close();
    }

    // Old snapshot SQLite file from epoch 0/1 MUST be purged from disk
    const snapFiles = readdirSync(join(libDir, 'snapshots'));
    expect(snapFiles.some((f) => f.includes(oldSnapId))).toBe(false);
    expect(snapFiles.some((f) => f === `${idx2.snapshot_id}.sqlite`)).toBe(true);

    // Pre-disconnect citation MUST fail closed (never served via stale pin or cache!)
    await expect(
      reopenLibraryCitation({
        gbrainHome: home,
        libraryId: epochLib.library_id,
        citationId: oldCitId,
        storage: new ReadOnlyLibraryStorage(new LocalStorage(corpusV2)),
      }),
    ).rejects.toMatchObject({ code: 'library_citation_not_found' });

    // P6-B1 (transient onPublished failure): when DB active_snapshot_id is NULL but local catalog has snapshot,
    // indexLibrary MUST bypass checkUnchangedRerun so DB active_snapshot_id recovers cleanly!
    await sharedEngine.executeRaw(
      'UPDATE libraries SET active_snapshot_id = NULL WHERE library_slug = $1',
      ['epoch-reattach-lib'],
    );
    const recoverRes = await indexLibraryHost(sharedEngine, {
      librarySlug: 'epoch-reattach-lib',
      gbrainHome: home,
    });
    expect(recoverRes.status).toBe('indexed');
    const dbRow = await sharedEngine.executeRaw<{ active_snapshot_id: string | null }>(
      'SELECT active_snapshot_id FROM libraries WHERE library_slug = $1',
      ['epoch-reattach-lib'],
    );
    expect(dbRow[0]?.active_snapshot_id).toBe(idx2.snapshot_id);

    // P6-B1 (--drop-history): checkUnchangedRerun never skips when dropHistory=true
    const adapter = wrapBuiltinAdapter(BUILTIN_LIBRARY_ADAPTERS.find((a) => a.id === 'newspaper-ocr-v1')!);
    const rowLive = (await sharedEngine.executeRaw<Record<string, unknown>>(
      'SELECT * FROM libraries WHERE library_slug = $1',
      ['epoch-reattach-lib'],
    ))[0]!;
    const dropRes = await indexLibrary({
      gbrainHome: home,
      library: {
        ...(rowLive as Record<string, unknown>),
        disconnect_epoch: Number(rowLive.disconnect_epoch),
        access_epoch: Number(rowLive.access_epoch),
      } as never,
      storage: new ReadOnlyLibraryStorage(new LocalStorage(corpusV2)),
      adapter,
      dropHistory: true,
    });
    expect(dropRes.status).toBe('indexed');
  });

  test('Opus #2: librariesDoctorCheck requires user consent (ask_user) before running spend-bearing library index, and reports not_applicable on zero-library brains', async () => {
    await resetLibraryTables();
    const home = makeTempDir('gbrain-p6-doctor-');

    // Zero-library brain: not_applicable with zero side effects
    const emptyCheck = await librariesDoctorCheck(sharedEngine, home);
    expect(emptyCheck.status).toBe('ok');
    expect(emptyCheck.readiness_state).toBe('not_applicable');

    // Attached unindexed library: doctor fix MUST require consent (next: 'ask_user'), NEVER unconsented auto-pull!
    const corpus = makeTempDir('gbrain-p6-doctor-corpus-');
    writeFileSync(
      join(corpus, 'issue.jsonl'),
      JSON.stringify({ publication: 'Chronicle', issue_date: '1906-04-18', page: 1, headline: 'H', text: 'Body' }) + '\n',
    );
    await attachLibraryHost(sharedEngine, {
      librarySlug: 'doctor-consent-lib',
      title: 'Doctor Consent Lib',
      adapterId: 'newspaper-ocr-v1',
      backend: 'local',
      bucketUri: corpus,
      configuredBackupBucket: null,
      gbrainHome: home,
    });

    const rawCheck = await librariesDoctorCheck(sharedEngine, home);
    expect(rawCheck.status).toBe('warn');
    expect(rawCheck.fix).toBeDefined();
    expect((rawCheck.fix as { consent?: string[] }).consent).toContain('paid');

    const [rendered] = finalizeCheckFixes([rawCheck]);
    expect((rendered!.fix as { next?: string } | undefined)?.next).toBe('ask_user');
  });
});
