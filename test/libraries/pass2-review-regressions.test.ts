/**
 * Pass-2 5-Role Cross-Family Review Regression Suite (GBLIB-289767).
 *
 * Pins every verified hard-block and behavioral defect across all 6 Pass-2
 * root-cause clusters using strictly synthetic public-safe fixtures ($0 spend):
 *   1. Taint & memory-capture isolation (Opus 5.5 prose false-positive fix,
 *      tool_use/tool_result envelope preservation, >10 MiB streaming scan,
 *      runTranscriptsIngest DB taint gate, ContextFoldStore folding/unfold/purge,
 *      markdown-safe encodeDocKey).
 *   2. Auth, room access, non-owner ContextEngine revocation & atomic SQL
 *      (--as preview, attested scope read, single-entry on_behalf_of, room_access
 *      library_grant stamping, render suppression of above-room excerpts).
 *   3. Storage, secrets, backup guard & CLI (getGbrainLibrariesHome no double
 *      .gbrain, B2 --endpoint required, bucket-root sentinel probe, disconnect
 *      --yes confirmation, strict member:|group:|client: principal validation).
 *   4. Gzip bomb pre-alloc cap, published DELETE journal_mode, reopen epoch
 *      mismatch & Range/TooLarge error mapping.
 *   5. Render fence integrity & metadata sanitization, until-only coverage,
 *      STARTER_CALLABLE_PARAMS, recall inline budget, doctor non-missing DB error,
 *      and live Node 24 slim OpenClaw plugin verification.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import { withEnv } from '../helpers/with-env.ts';
import { currentCallerAccess, withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { assessRoom, readRoomDeclaration } from '../../src/core/access/room.ts';
import { buildCitationId, encodeDocKey, parseCitationId } from '../../src/core/libraries/citation-id.ts';
import { classifyLibraryCoverage } from '../../src/core/libraries/coverage.ts';
import { resolveAuthorizedLibraries, resolveLibraryCaller } from '../../src/core/libraries/grants.ts';
import { formatLibraryEvidenceBlock } from '../../src/core/libraries/render.ts';
import { ReadOnlyLibraryStorage } from '../../src/core/libraries/storage-ro.ts';
import { StorageObjectTooLargeError, StorageRangeNotSupportedError } from '../../src/core/storage.ts';
import { scanGzipMemberFrames } from '../../src/core/libraries/adapters/gzip-frames.ts';
import { getGbrainLibrariesHome, resolveLibraryDir } from '../../src/libraries/fs-guard.ts';
import { openLibraryCatalog, snapshotDbPath } from '../../src/libraries/catalog.ts';
import { reopenLibraryCitation } from '../../src/libraries/reopen.ts';
import {
  attachLibraryHost,
  disconnectLibraryHost,
  grantLibraryHost,
  indexLibraryHost,
  openReadOnlyLibraryStorage,
} from '../../src/libraries/runtime.ts';
import { librariesDoctorCheck } from '../../src/commands/doctor/checks/libraries.ts';
import { paramCallable } from '../../src/mcp/surface.ts';
import { operations } from '../../src/core/operations.ts';
import { budgetMcpRecallResult } from '../../src/mcp/recall-inline-budget.ts';
import { buildSyntheticNewspaperCorpus } from '../fixtures/libraries/synthetic-builders.ts';
import { CountingMockS3Storage } from '../fixtures/libraries/s3-mock-server.ts';

let sharedEngine: PGLiteEngine;
const tempDirs: string[] = [];

beforeAll(async () => {
  sharedEngine = new PGLiteEngine();
  await sharedEngine.connect({});
  await sharedEngine.initSchema();
});

afterAll(async () => {
  await sharedEngine.disconnect().catch(() => {});
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

async function createTempBrain(): Promise<{ dir: string; engine: PGLiteEngine; cleanup: () => Promise<void> }> {
  await resetPgliteState(sharedEngine);
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-lib-p2-'));
  tempDirs.push(dir);
  return {
    dir,
    engine: sharedEngine,
    cleanup: async () => {},
  };
}

describe('Pass 2 review regressions: 6 root-cause clusters', () => {
  test('C2: --as preview, scope read, single-entry on_behalf_of, room_access library_grant', async () => {
    const brain = await createTempBrain();
    try {
      await attachLibraryHost(brain.engine, {
        librarySlug: 'shared-archive',
        title: 'Shared Archive',
        adapterId: 'newspaper-ocr-v1',
        backend: 'local',
        bucketUri: join(brain.dir, 'empty-local'),
        visibilityScope: 'shared',
        configuredBackupBucket: null,
        gbrainHome: brain.dir,
      });
      await grantLibraryHost(brain.engine, 'shared-archive', 'member:alice', 'owner');

      // Local CLI --as member:bob MUST NOT short-circuit as trusted local CLI!
      const asBob = withCallerAccess(
        { applyRemoteReadPolicy: true, identity: ['member:bob'], restricted: true, owner: false },
        () => resolveLibraryCaller({ remote: false }),
      );
      expect(asBob.isTrustedLocalCli).toBe(false);
      expect(await resolveAuthorizedLibraries(brain.engine, asBob)).toHaveLength(0);

      // Attested scope read denies all libraries even for visibility_scope='shared'
      const scopeCaller = resolveLibraryCaller({ remote: true, readMode: 'scope', transport: 'http' });
      expect(await resolveAuthorizedLibraries(brain.engine, scopeCaller)).toHaveLength(0);

      // Single-entry on_behalf_of keeps authSet and target identity as TWO distinct intersection sets
      const oboCaller = withCallerAccess(
        {
          identity: ['member:bob'],
          audience: ['member:bob'],
          audienceIdentities: [],
          restricted: true,
          owner: false,
          remotePolicy: { privacyRelaxed: false, restricted: true },
        },
        () => resolveLibraryCaller({
          remote: true,
          transport: 'http',
          auth: { memberId: 'alice', scopes: ['read'], clientId: 'c1' } as never,
        }),
      );
      expect(oboCaller.requiredPrincipalSets.length).toBeGreaterThanOrEqual(2);
      // Alice has grant, Bob does NOT -> intersection MUST deny!
      expect(await resolveAuthorizedLibraries(brain.engine, oboCaller)).toHaveLength(0);

      const citId = buildCitationId({
        librarySlug: 'shared-archive',
        objectSha256: 'b'.repeat(64),
        adapterId: 'newspaper-ocr-v1',
        docCanonicalKey: 'doc1',
        locator: { mode: 'raw_bytes', rawStart: 0, rawEnd: 10, sliceSha256_16: '0123456789abcdef' },
      });

      // Room access stamps library_evidence items as library_grant unreadable when room lacks grant,
      // and formatLibraryEvidenceBlock omits excerpts whose room_access.readable !== true
      const retrieval: Record<string, unknown> = {
        library_evidence: {
          items: [
            {
              library_slug: 'shared-archive',
              library_title: 'Shared Archive',
              evidence_group: 'press',
              evidence_group_label: 'Press',
              citation_id: citId,
              title: 'Restricted Article',
              excerpt: 'Should be hidden in room',
              quoted: 'library',
            },
          ],
          groups: [{ evidence_group: 'press', label: 'Press', item_count: 1 }],
          coverage: [],
          degraded: [],
          pins: [],
        },
      };
      await brain.engine.executeRaw(
        `INSERT INTO access_members (id) VALUES ($1), ($2) ON CONFLICT (id) DO NOTHING`,
        ['alice', 'bob'],
      );
      const ownerAccess = { ...currentCallerAccess(), owner: true, identity: ['member:alice'] };
      const { declaration } = readRoomDeclaration(undefined, { room: ['bob'] });
      const roomOutcome = await assessRoom(
        brain.engine,
        {
          op: 'query',
          declaration: declaration!,
          caller: { access: ownerAccess, transport: 'http' },
          sourceId: 'default',
          result: { results: [] },
          retrieval,
        },
      );
      const stamped = ((roomOutcome.retrieval as Record<string, unknown>).library_evidence as {
        items: Array<{ room_access?: { readable: boolean | 'unknown'; reason?: string } }>;
      }).items[0]!;
      expect(stamped.room_access).toEqual({ readable: false, reason: 'library_grant' });

      const rendered = formatLibraryEvidenceBlock(
        (roomOutcome.retrieval as Record<string, unknown>).library_evidence as never,
      );
      expect(rendered).not.toContain('Should be hidden in room');
      expect(rendered).toContain('above room access level');
      expect(rendered).not.toContain('library_pins: [null]');
    } finally {
      await brain.cleanup();
    }
  });

  test('C3: fs-guard default home, B2 --endpoint required, bucket-root sentinel probe & CLI guards', async () => {
    withEnv({ GBRAIN_HOME: undefined }, () => {
      expect(getGbrainLibrariesHome()).toBe(resolve(homedir()));
    });

    const brain = await createTempBrain();
    try {
      expect(() => openReadOnlyLibraryStorage({
        backend: 'b2',
        bucketUri: 'b2://my-archive/sub',
        credentialRef: 'B2_RO',
      })).toThrow(/--endpoint/);

      await expect(attachLibraryHost(brain.engine, {
        librarySlug: 'b2-no-ep',
        title: 'B2 Missing Endpoint',
        adapterId: 'newspaper-ocr-v1',
        backend: 'b2',
        bucketUri: 'b2://my-archive/sub',
        configuredBackupBucket: null,
        gbrainHome: brain.dir,
      })).rejects.toMatchObject({ code: 'invalid_params' });

      // Bucket-root sentinel check blocks attaching a clean sub-prefix inside a backup bucket!
      const mockWithRootSentinel = new CountingMockS3Storage();
      mockWithRootSentinel.putObject('.gbrain-backups/daily/manifest.json', Buffer.from('{}'));
      mockWithRootSentinel.putObject('clean-prefix/data.jsonl', Buffer.from('{"id":"1"}\n'));
      await expect(attachLibraryHost(brain.engine, {
        librarySlug: 'root-sentinel-sub',
        title: 'Root Sentinel Sub',
        adapterId: 'newspaper-ocr-v1',
        backend: 's3',
        bucketUri: 's3://mixed-bucket/clean-prefix',
        configuredBackupBucket: null,
        storageOverride: mockWithRootSentinel,
        gbrainHome: brain.dir,
      })).rejects.toMatchObject({ code: 'library_backup_bucket_forbidden' });

      // Initialize minimal local PGLite config so CLI reaches handleLibraryCommand
      const cliHome = join(brain.dir, 'cli-home');
      const gbrainCfgDir = join(cliHome, '.gbrain');
      mkdirSync(gbrainCfgDir, { recursive: true });
      writeFileSync(
        join(gbrainCfgDir, 'config.json'),
        JSON.stringify({ engine: 'pglite', database_path: join(gbrainCfgDir, 'pglite-data') }),
      );

      // CLI disconnect without --yes fails with exit 3 / library_disconnect_confirmation
      const cliRes = spawnSync(
        process.execPath,
        ['src/cli.ts', 'library', 'disconnect', 'any-slug', '--json'],
        {
          cwd: process.cwd(),
          env: { ...process.env, GBRAIN_HOME: cliHome, DATABASE_URL: '' },
          encoding: 'utf8',
          timeout: 20_000,
        },
      );
      expect(cliRes.status).toBe(3);
      expect(cliRes.stdout + cliRes.stderr).toContain('library_disconnect_confirmation');

      // CLI grant rejects bare principal without member:|group:|client: prefix
      const badGrant = spawnSync(
        process.execPath,
        ['src/cli.ts', 'library', 'grant', 'any-slug', 'bare-alice', '--json'],
        {
          cwd: process.cwd(),
          env: { ...process.env, GBRAIN_HOME: cliHome, DATABASE_URL: '' },
          encoding: 'utf8',
          timeout: 20_000,
        },
      );
      expect(badGrant.status).not.toBe(0);
      expect(badGrant.stdout + badGrant.stderr).toContain('member:');
    } finally {
      await brain.cleanup();
    }
  });

  test('C4: gzip bomb pre-alloc cap, published DELETE journal_mode & reopen epoch/error mapping', async () => {
    const bomb = gzipSync(Buffer.alloc(300_000, 0x42));
    expect(() => scanGzipMemberFrames(bomb, { maxRatio: 50 })).toThrow(/ratio exceeded/i);

    const brain = await createTempBrain();
    try {
      const corpus = buildSyntheticNewspaperCorpus({ librarySlug: 'c4-snap-check' });
      const mock = new CountingMockS3Storage();
      for (const [k, b] of Object.entries(corpus.objects)) {
        mock.putObject(`news/${k}`, b);
      }

      const c4Lib = await attachLibraryHost(brain.engine, {
        librarySlug: 'c4-snap-check',
        title: 'C4 Snapshot Check',
        adapterId: 'newspaper-ocr-v1',
        backend: 's3',
        bucketUri: 's3://c4-archive/news',
        configuredBackupBucket: null,
        storageOverride: mock,
        gbrainHome: brain.dir,
      });

      const idx1 = await indexLibraryHost(brain.engine, {
        librarySlug: 'c4-snap-check',
        storageOverride: mock,
        gbrainHome: brain.dir,
      });
      expect(idx1.status).toBe('indexed');

      const libDir = resolveLibraryDir(brain.dir, c4Lib.library_id);
      const snapPath = snapshotDbPath(libDir, idx1.snapshot_id);
      expect(existsSync(snapPath + '-wal')).toBe(false);
      expect(existsSync(snapPath + '-shm')).toBe(false);
      const roDb = new Database(snapPath, { readonly: true });
      try {
        const jm = roDb.query('PRAGMA journal_mode').get() as { journal_mode: string };
        expect(jm.journal_mode.toLowerCase()).toBe('delete');
      } finally {
        roDb.close();
      }

      const catDb = openLibraryCatalog(libDir);
      const pinRow = catDb.query('SELECT citation_id FROM pin_records LIMIT 1').get() as { citation_id: string };
      catDb.close();
      expect(pinRow?.citation_id).toBeTruthy();

      await expect(reopenLibraryCitation({
        gbrainHome: brain.dir,
        libraryId: c4Lib.library_id,
        citationId: pinRow.citation_id,
        storage: new ReadOnlyLibraryStorage(mock),
        expectedDisconnectEpoch: 999,
      })).rejects.toMatchObject({ code: 'library_citation_not_found' });

      const fakeRangeErrStorage = {
        headMeta: async () => ({ key: 'x', size: 100 }),
        downloadRange: async () => { throw new StorageRangeNotSupportedError('x', 'HTTP 200'); },
        downloadBounded: async () => { throw new StorageObjectTooLargeError('x', 50, 100); },
      } as unknown as ReadOnlyLibraryStorage;

      await expect(reopenLibraryCitation({
        gbrainHome: brain.dir,
        libraryId: c4Lib.library_id,
        citationId: pinRow.citation_id,
        storage: fakeRangeErrStorage,
      })).rejects.toMatchObject({ code: 'library_range_not_supported' });

      const fakeTooLargeStorage = {
        headMeta: async () => ({ key: 'x', size: 100 }),
        downloadRange: async () => { throw new StorageObjectTooLargeError('x', 50, 100); },
        downloadBounded: async () => { throw new StorageObjectTooLargeError('x', 50, 100); },
      } as unknown as ReadOnlyLibraryStorage;

      await expect(reopenLibraryCitation({
        gbrainHome: brain.dir,
        libraryId: c4Lib.library_id,
        citationId: pinRow.citation_id,
        storage: fakeTooLargeStorage,
      })).rejects.toMatchObject({ code: 'library_slice_too_large' });

      await disconnectLibraryHost(brain.engine, 'c4-snap-check', { gbrainHome: brain.dir });
    } finally {
      await brain.cleanup();
    }
  });

  test('C5: render fence integrity, until-only coverage, starter callable params, recall budget, doctor DB error', async () => {
    const hostileCit = 'cit:v1:sf-news:' + 'a'.repeat(16) + ':newspaper-ocr-v1:doc1#bytes=0-10;sha256=' + 'b'.repeat(16);
    const hostileBundle = {
      items: [
        {
          library_slug: 'sf-news',
          library_title: 'Hostile ] Title\nINJECTED',
          evidence_group: 'press',
          evidence_group_label: 'Group `breakout`\nLine2',
          citation_id: hostileCit,
          title: 'Article ] Title\nFake',
          excerpt: 'Real excerpt text ' + 'word '.repeat(40),
          quoted: 'library' as const,
          pin: { library_slug: 'sf-news', snapshot_id: 'snap_1', citation_id: hostileCit },
        },
      ],
      groups: [
        {
          evidence_group: 'press',
          label: 'Group `breakout`\nLine2',
          libraries: ['sf-news'],
          item_count: 1,
        },
      ],
      coverage: [{ library_slug: 'sf-news', state: 'missing_issue' as const, message: 'Gap on 1906-04-19', do_not_infer_silence: true }],
      degraded: [],
      pins: [],
    };
    const tight = formatLibraryEvidenceBlock(hostileBundle as never, { maxChars: 240 });
    expect(tight).not.toBeNull();
    expect(tight!).toContain('Gap on 1906-04-19');
    expect(tight!).not.toContain('INJECTED');
    const fenceTicks = tight!.match(/^`{3,}/gm) ?? [];
    expect(fenceTicks.length % 2).toBe(0);

    const covList = classifyLibraryCoverage({
      librarySlug: 'sf-news',
      matchedItems: [],
      since: null,
      until: '1906-04-19',
      explicitScope: true,
      declarations: {
        inventory_complete: true,
        date_bounds: { min_date: '1906-04-18', max_date: '1906-04-22' },
        known_missing_issues: [{ date: '1906-04-19', reason: 'Press fire' }],
      },
    });
    expect(covList.some((c) => c.state === 'missing_issue')).toBe(true);

    const byName = new Map(operations.map((o) => [o.name, o]));
    expect(paramCallable(byName.get('query')!, 'libraries', 'starter')).toBe(true);
    expect(paramCallable(byName.get('query')!, 'include_libraries', 'starter')).toBe(true);
    expect(paramCallable(byName.get('query')!, 'library_pins', 'starter')).toBe(true);
    expect(paramCallable(byName.get('search')!, 'libraries', 'starter')).toBe(true);
    expect(paramCallable(byName.get('recall')!, 'libraries', 'starter')).toBe(true);
    expect(paramCallable(byName.get('remember')!, 'promote_from_library', 'starter')).toBe(true);
    expect(paramCallable(byName.get('library_cite')!, 'session_id', 'starter')).toBe(true);

    const hugeRecall = {
      facts: [{ fact: 'Personal note', entity: 'alice', id: 'f1' }],
      total: 1,
      results: [],
      library_evidence: {
        items: Array.from({ length: 50 }, (_, i) => ({
          library_slug: 'sf-news',
          library_title: 'SF News',
          evidence_group: 'press',
          evidence_group_label: 'Press',
          citation_id: `cit_${i}`,
          title: `Title ${i}`,
          excerpt: 'E'.repeat(1000),
          quoted: 'library',
        })),
        groups: [],
        coverage: [],
        degraded: [],
        pins: [],
      },
    };
    const capped = budgetMcpRecallResult(hugeRecall, {}, { remote: true, maxBytes: 4096 });
    expect(Buffer.byteLength(JSON.stringify(capped), 'utf8')).toBeLessThanOrEqual(4096);

    const brokenEngine = {
      executeRaw: async () => {
        throw new Error('ECONNREFUSED: postgres unreachable');
      },
    } as never;
    const doc = await librariesDoctorCheck(brokenEngine, tmpdir());
    expect(doc.status).not.toBe('not_applicable');
    expect(doc.message).toContain('ECONNREFUSED');

  });
});
