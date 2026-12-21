/**
 * #13028: On a managed (coordinator) brain, an accepted conversation-archive write records a pending receipt in the
 * ledger. Previously, flushWrites omitted hash (erasing any prior confirmed hash/ids too) so a shrunk day on the next
 * run skipped the reset guard and silently overwrote published messages. Covers:
 *   (a) initial accepted/pending write followed by shrunk source (committed, in-flight, growth-while-in-flight,
 *       maintenance pass budget timeout, and remote=true MCP read verification),
 *   (b) previously confirmed day + later pending write + shrunk day (both committed and failed pending receipts),
 *   (c) failed/cancelled receipt never comparing lost against uncommitted failed ids or freezing future growth,
 *   (d) empty pending.requests never vacuously returning committed,
 *   (e) dryRun respecting the read-only guard ahead of dryRun planning without mutating the ledger,
 *   (f) releaseOpenDayHold on late-committed pending promotion inside the kept branch,
 *   (g) legacy pre-fix persisted ledger JSON with pending and no top-level hash,
 *   (h) multi-part partial commit safety (protects shrunk source, retries unshrunk source).
 *
 * Synthetic sessions only. Runs on PGLite in unit suite and real Postgres via test/e2e wrapper.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { disposePersistenceConsumer, startPersistenceConsumer, stopPersistenceConsumer } from '../src/core/persistence/service.ts';
import { readLocalWriter, registerLocalWriter } from '../src/core/persistence/identity.ts';
import { cancelWriteRequest } from '../src/core/persistence/control.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { makeContext } from '../src/cli/main.ts';
import {
  ARCHIVE_TIMEZONE_KEY,
  archiveStatus,
  readArchiveLedger,
  runTranscriptArchive,
  setArchiveEnabled,
  type ArchiveReader,
} from '../src/core/transcripts/archive.ts';
import { ARCHIVE_MAINTENANCE_FLOOR_KEY, runArchiveMaintenance } from '../src/core/transcripts/archive-maintenance.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { isolatedPersistencePostgres, persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { waitFor } from './helpers/wait-for.ts';
import { archivedPages, conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';

const DAY = '2026-11-10';
const OPEN_NOW = new Date('2026-11-10T09:00:00Z');
const CLOSED_NOW = new Date('2026-11-11T09:00:00Z');
const KEY = 'rollout-pending-shrink-13028';

const M1: Turn = ['user', '2026-11-10T08:00:00.000Z', 'canary-alpha-first-message-13028'];
const M2: Turn = ['assistant', '2026-11-10T08:05:00.000Z', 'canary-beta-second-message-13028'];
const M3: Turn = ['user', '2026-11-10T08:10:00.000Z', 'canary-gamma-third-message-13028'];
const M4: Turn = ['assistant', '2026-11-10T08:15:00.000Z', 'canary-delta-fourth-message-13028'];

const makeReader = (turns: Turn[], key = KEY): ArchiveReader[] => [
  staticReader('codex', [conversation('codex', key, turns)]),
];

for (const kind of testBackends()) {
  describe('conversation archive pending-receipt reset guard (#13028, ' + kind + ')', () => {
    let pgTemplate: Awaited<ReturnType<typeof persistencePostgresTemplate>> | null = null;
    let engine: BrainEngine;
    let closeEngine: (() => Promise<void>) | null = null;
    let pgUrl: string | undefined;
    let dir: string;

    const envFor = () => ({
      GBRAIN_HOME: dir,
      DATABASE_URL: kind === 'postgres' ? pgUrl : undefined,
      GBRAIN_DATABASE_URL: undefined,
      GBRAIN_WRITE_WAIT_MS: undefined,
    });

    const stallCoordinator = (): (() => void) => {
      const cfg = kind === 'postgres' ? { engine: 'postgres' as const, database_url: pgUrl } : { engine: 'pglite' as const };
      const consumer = startPersistenceConsumer(engine, cfg) as unknown as { doTick(): Promise<void>; wake(now: boolean): void };
      consumer.doTick = async () => {};
      return () => {
        delete (consumer as { doTick?: unknown }).doTick;
        consumer.wake(true);
      };
    };

    const runArchive = (turns: Turn[], opts: { now?: Date; deadlineAtMs?: number; dryRun?: boolean; key?: string } = {}) =>
      withEnv(envFor(), () => runTranscriptArchive(engine, {
        mode: 'run',
        now: opts.now ?? OPEN_NOW,
        readers: makeReader(turns, opts.key),
        dryRun: opts.dryRun,
        makeContext: source => makeContext(engine, { source, dry_run: false }),
        ...(opts.deadlineAtMs !== undefined ? { deadlineAtMs: opts.deadlineAtMs } : {}),
      }));

    const putPageRequests = () => engine.executeRaw<{ request_id: string; slug: string; state: string }>(
      "SELECT request_id::text AS request_id, slug, state FROM persistence_requests WHERE operation = 'put_page' ORDER BY created_at, slug");

    const waitAllPublished = () => waitFor(async () => {
      const rows = await engine.executeRaw<{ n: number }>(
        "SELECT count(*)::int AS n FROM persistence_requests WHERE operation = 'put_page' AND state NOT IN ('committed', 'failed', 'cancelled', 'conflict')");
      return rows[0]!.n === 0;
    }, { timeoutMs: 30_000, label: 'accepted archive writes settle' });

    const conversationDayPage = async () => {
      const pages = await archivedPages(engine);
      return pages.find(p => p.slug.startsWith('conversations/codex/' + DAY + '/'));
    };

    const ledgerEntry = async () => {
      const entries = await readArchiveLedger(engine, 'conversations');
      return entries.find(e => e.harness === 'codex' && e.day === DAY);
    };

    const dayBudget = () => engine.executeRaw<{ state: string; reason: string | null }>(
      `SELECT b.state, b.reason FROM page_embedding_budget b JOIN pages p ON p.id = b.page_id
        WHERE p.source_id = 'conversations' AND p.slug LIKE 'conversations/codex/2026-11-10/%'`);

    const remoteGetPage = async (slug: string): Promise<string> => {
      const minted = await mintLegacyToken(engine, { name: 'tok-archive-13028', scopes: ['read'], takesHolders: ['world'], sourceGrant: ['conversations'] });
      const provider = new GBrainOAuthProvider({
        sql: sqlQueryForEngine(engine),
        transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))),
      });
      const auth = await provider.verifyAccessToken(minted.token) as unknown as AuthInfo;
      const out = await dispatchToolCall(engine, 'get_page', { slug }, {
        remote: true,
        transport: 'http',
        auth,
        sourceId: 'conversations',
        takesHoldersAllowList: auth.takesHoldersAllowList ?? ['world'],
      });
      return out.content.map(c => c.text ?? '').join('\n');
    };

    beforeAll(async () => {
      if (kind === 'postgres') {
        pgTemplate = await persistencePostgresTemplate(process.env.DATABASE_URL!);
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
      }
    }, 180_000);

    afterAll(async () => {
      if (kind === 'postgres') {
        await pgTemplate?.dispose();
      } else {
        await disposePersistenceConsumer(engine);
        await engine.disconnect();
      }
    });

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), 'gb-archive-pending-13028-'));
      if (kind === 'postgres') {
        const cloned = await pgTemplate!.clone();
        engine = cloned.engine;
        closeEngine = cloned.close;
        const dbName = (await engine.executeRaw<{ db: string }>('SELECT current_database() AS db'))[0]!.db;
        const u = new URL(process.env.DATABASE_URL!);
        u.pathname = '/' + dbName;
        pgUrl = u.toString();
      } else {
        await stopPersistenceConsumer(engine);
        await disposePersistenceConsumer(engine);
        await resetPgliteState(engine as PGLiteEngine);
      }
      await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
      await engine.setConfig(ARCHIVE_MAINTENANCE_FLOOR_KEY, '0');
      await setArchiveEnabled(engine, true);
      await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
      await withEnv(envFor(), () => registerLocalWriter(engine, 'cli'));
      return async () => {
        await stopPersistenceConsumer(engine).catch(() => {});
        await disposePersistenceConsumer(engine).catch(() => {});
        if (closeEngine) {
          const fn = closeEngine;
          closeEngine = null;
          await fn();
        }
        rmSync(dir, { recursive: true, force: true });
      };
    }, 120_000);

    test('(a1) initial accepted/pending write commits late then source shrinks: kept, promotes ledger, preserves message (incl. remote=true)', async () => {
      const restore = stallCoordinator();
      let first;
      try {
        first = await runArchive([M1, M2], { deadlineAtMs: Date.now() + 1_500 });
      } finally {
        restore();
      }
      expect(first.errors).toEqual([]);
      expect(first.accepted).toBeGreaterThanOrEqual(1);
      await waitAllPublished();

      const published = await conversationDayPage();
      expect(published?.body).toContain(M1[2]);
      expect(published?.body).toContain(M2[2]);
      const revBefore = published!.revision;

      // Harness drops M1 (reset/compaction) before next run
      const second = await runArchive([M2]);
      expect(second.errors).toEqual([]);
      expect(second.written).toBe(0);
      expect(second.days.map(d => [d.day, d.status])).toEqual([[DAY, 'kept']]);

      const after = await conversationDayPage();
      expect(after!.revision).toBe(revBefore);
      expect(after!.body).toContain(M1[2]);
      expect(after!.body).toContain(M2[2]);

      const entry = await ledgerEntry();
      expect(entry?.hash).toBeTruthy();
      expect(entry?.pending).toBeUndefined();

      const status = await archiveStatus(engine, { readers: makeReader([M2]) });
      expect(status.archived_days).toBe(1);
      expect(status.archived_entries).toBe(1);

      const remoteText = await remoteGetPage(after!.slug);
      expect(remoteText).toContain(M1[2]);
      expect(remoteText).toContain(M2[2]);
    }, 180_000);

    test('(a2) maintenance pass budget timeout -> late publish -> shrunk source keeps published message', async () => {
      const restore = stallCoordinator();
      let pass1;
      try {
        pass1 = await withEnv(envFor(), () => runArchiveMaintenance(engine, {
          runner: 'test',
          now: OPEN_NOW,
          readers: makeReader([M1, M2]),
          budgetMs: 1_500,
        }));
      } finally {
        restore();
      }
      expect(pass1.status).toBe('ran');
      expect(pass1.record?.accepted).toBeGreaterThanOrEqual(1);
      await waitAllPublished();

      const published = await conversationDayPage();
      expect(published?.body).toContain(M1[2]);
      const revBefore = published!.revision;

      const pass2 = await withEnv(envFor(), () => runArchiveMaintenance(engine, {
        runner: 'test',
        now: new Date(OPEN_NOW.getTime() + 60_000),
        readers: makeReader([M2]),
      }));
      expect(pass2.status).toBe('ran');
      expect(pass2.record?.written).toBe(0);
      expect(pass2.record?.errors).toEqual([]);

      const after = await conversationDayPage();
      expect(after!.revision).toBe(revBefore);
      expect(after!.body).toContain(M1[2]);
      expect(after!.body).toContain(M2[2]);
    }, 180_000);

    test('(a3) in-flight pending write: shrunk run keeps pending intact; growth while in-flight does not clobber pending with a conflict', async () => {
      const restore = stallCoordinator();
      try {
        const first = await runArchive([M1, M2], { deadlineAtMs: Date.now() + 1_500 });
        expect(first.accepted).toBeGreaterThanOrEqual(1);
        const pendingBefore = (await ledgerEntry())?.pending;
        expect(pendingBefore?.requests.length).toBeGreaterThanOrEqual(1);

        // Source shrinks while first write is still queued
        const shrunkWhileQueued = await runArchive([M2], { deadlineAtMs: Date.now() + 1_500 });
        expect(shrunkWhileQueued.errors).toEqual([]);
        expect(shrunkWhileQueued.days.map(d => [d.day, d.status])).toEqual([[DAY, 'kept']]);
        expect((await ledgerEntry())?.pending?.requests).toEqual(pendingBefore!.requests);

        // Source grows while first write is still queued: must wait (accepted), not clobber pending with a doomed conflict write
        const grownWhileQueued = await runArchive([M1, M2, M3], { deadlineAtMs: Date.now() + 1_500 });
        expect(grownWhileQueued.errors).toEqual([]);
        expect(grownWhileQueued.days.map(d => [d.day, d.status])).toEqual([[DAY, 'accepted']]);
        expect((await ledgerEntry())?.pending?.requests).toEqual(pendingBefore!.requests);
      } finally {
        restore();
      }
      await waitAllPublished();
      // Zero conflict rows created
      expect((await putPageRequests()).some(r => r.state === 'conflict')).toBe(false);

      // Now harness resets to [M2] after req1 committed [M1, M2]: must promote req1 and keep M1!
      const afterReset = await runArchive([M2]);
      expect(afterReset.errors).toEqual([]);
      expect(afterReset.days.map(d => [d.day, d.status])).toEqual([[DAY, 'kept']]);
      const page = await conversationDayPage();
      expect(page!.body).toContain(M1[2]);
      expect(page!.body).toContain(M2[2]);
      expect((await ledgerEntry())?.hash).toBeTruthy();
      expect((await ledgerEntry())?.pending).toBeUndefined();
    }, 180_000);

    test('(b) previously confirmed day + later pending write preserves confirmed state beside pending and guards shrink under both commit and failure', async () => {
      // Confirm [M1, M2]
      const seed = await runArchive([M1, M2]);
      expect(seed.errors).toEqual([]);
      expect(seed.written).toBe(1);
      const confirmed = await ledgerEntry();
      expect(confirmed?.hash).toBeTruthy();
      expect(confirmed?.ids?.length).toBe(2);

      // Grow to [M1, M2, M3] and stall coordinator -> accepted
      const restore = stallCoordinator();
      try {
        const grow = await runArchive([M1, M2, M3], { deadlineAtMs: Date.now() + 1_500 });
        expect(grow.accepted).toBeGreaterThanOrEqual(1);
        const withPending = await ledgerEntry();
        // Prior confirmed hash & ids preserved beside pending!
        expect(withPending?.hash).toBe(confirmed!.hash);
        expect(withPending?.ids).toEqual(confirmed!.ids);
        expect(withPending?.pending?.requests.length).toBeGreaterThanOrEqual(1);
        // archiveStatus still counts the previously confirmed day accurately while update is pending
        const st = await archiveStatus(engine, { readers: makeReader([M1, M2, M3]) });
        expect(st.archived_days).toBe(1);
        expect(st.archived_entries).toBe(1);
      } finally {
        restore();
      }
      await waitAllPublished();

      // Now M3 committed; harness drops M3 -> kept and preserves M3!
      const shrunkToTwo = await runArchive([M1, M2]);
      expect(shrunkToTwo.errors).toEqual([]);
      expect(shrunkToTwo.days.map(d => [d.day, d.status])).toEqual([[DAY, 'kept']]);
      expect((await conversationDayPage())!.body).toContain(M3[2]);
      expect((await ledgerEntry())?.pending).toBeUndefined();
      expect((await ledgerEntry())?.ids?.length).toBe(3);

      // Now queue a 4th message, cancel it (receipt === failed), then shrink to [M2]: confirmed [M1,M2,M3] must STILL be kept!
      const restore2 = stallCoordinator();
      try {
        const grow4 = await runArchive([M1, M2, M3, M4], { deadlineAtMs: Date.now() + 1_500 });
        expect(grow4.accepted).toBeGreaterThanOrEqual(1);
        const cli = await withEnv(envFor(), () => readLocalWriter(engine, 'cli'));
        const reqs = (await ledgerEntry())!.pending!.requests;
        for (const id of reqs) await cancelWriteRequest(engine, { kind: 'local_cli', id: cli.id }, id);
      } finally {
        restore2();
      }
      const shrunkAfterFail = await runArchive([M2]);
      expect(shrunkAfterFail.errors).toEqual([]);
      expect(shrunkAfterFail.days.map(d => [d.day, d.status])).toEqual([[DAY, 'kept']]);
      expect((await conversationDayPage())!.body).toContain(M1[2]);
      expect((await conversationDayPage())!.body).toContain(M3[2]);
      expect((await ledgerEntry())?.pending).toBeUndefined();
    }, 180_000);

    test('(c) failed/cancelled pending receipt does not compare lost against uncommitted failed ids or freeze future growth', async () => {
      // Subcase 1: initial pending write [M1, M2] cancelled -> source becomes [M2, M3] -> must write cleanly!
      const restore = stallCoordinator();
      try {
        const first = await runArchive([M1, M2], { deadlineAtMs: Date.now() + 1_500 });
        expect(first.accepted).toBeGreaterThanOrEqual(1);
        const cli = await withEnv(envFor(), () => readLocalWriter(engine, 'cli'));
        const reqs = (await ledgerEntry())!.pending!.requests;
        for (const id of reqs) await cancelWriteRequest(engine, { kind: 'local_cli', id: cli.id }, id);
      } finally {
        restore();
      }
      expect(await conversationDayPage()).toBeUndefined();

      const next1 = await runArchive([M2, M3]);
      expect(next1.errors).toEqual([]);
      expect(next1.written).toBe(1);
      expect(next1.days.map(d => [d.day, d.status])).toEqual([[DAY, 'written']]);
      const page1 = await conversationDayPage();
      expect(page1!.body).toContain(M2[2]);
      expect(page1!.body).toContain(M3[2]);

      // Subcase 2: previously confirmed [M2, M3], pending write [M2, M3, M1] fails, source becomes [M2, M3, M4] -> must write cleanly!
      const restore2 = stallCoordinator();
      try {
        const grow = await runArchive([M2, M3, M1], { deadlineAtMs: Date.now() + 1_500 });
        expect(grow.accepted).toBeGreaterThanOrEqual(1);
        const cli = await withEnv(envFor(), () => readLocalWriter(engine, 'cli'));
        const reqs = (await ledgerEntry())!.pending!.requests;
        for (const id of reqs) await cancelWriteRequest(engine, { kind: 'local_cli', id: cli.id }, id);
      } finally {
        restore2();
      }

      const next2 = await runArchive([M2, M3, M4]);
      expect(next2.errors).toEqual([]);
      expect(next2.written).toBe(1);
      expect(next2.days.map(d => [d.day, d.status])).toEqual([[DAY, 'written']]);
      const page2 = await conversationDayPage();
      expect(page2!.body).toContain(M2[2]);
      expect(page2!.body).toContain(M3[2]);
      expect(page2!.body).toContain(M4[2]);
      expect((await ledgerEntry())?.pending).toBeUndefined();
    }, 180_000);

    test('(d) empty pending.requests never vacuously commits or treats missing page as unchanged', async () => {
      // Capture exact content hash via a stalled+cancelled initial write (no page ever created), then set pending.requests = []
      const restore = stallCoordinator();
      try {
        expect((await runArchive([M1, M2], { deadlineAtMs: Date.now() + 1_500 })).accepted).toBeGreaterThanOrEqual(1);
        const cli = await withEnv(envFor(), () => readLocalWriter(engine, 'cli'));
        const reqs = (await ledgerEntry())!.pending!.requests;
        for (const id of reqs) await cancelWriteRequest(engine, { kind: 'local_cli', id: cli.id }, id);
      } finally {
        restore();
      }
      expect(await conversationDayPage()).toBeUndefined();

      const entry = (await ledgerEntry())!;
      const p = entry.pending!;
      const key = 'transcripts.archive.ledger.conversations.codex.' + entry.conversation_key_hash + '.' + DAY;
      await engine.setConfig(key, JSON.stringify({
        pending: {
          requests: [],
          hash: p.hash,
          complete: false,
          slug: p.slug ?? entry.slug,
          parts: p.parts ?? entry.parts,
          messages: p.messages ?? entry.messages,
          ids: p.ids ?? entry.ids,
          source: p.source ?? entry.source,
          redaction: p.redaction ?? entry.redaction,
        },
      }));

      const rerun = await runArchive([M1, M2]);
      expect(rerun.errors).toEqual([]);
      expect(rerun.written).toBe(1);
      expect(rerun.days.map(d => [d.day, d.status])).toEqual([[DAY, 'written']]);
      expect((await conversationDayPage())?.body).toContain(M1[2]);
    }, 180_000);

    test('(e) dryRun respects the read-only pending shrink guard ahead of dryRun planning without mutating the ledger', async () => {
      // Committed pending + shrunk source -> dryRun reports kept and does not mutate ledger
      const restore = stallCoordinator();
      try {
        expect((await runArchive([M1, M2], { deadlineAtMs: Date.now() + 1_500 })).accepted).toBeGreaterThanOrEqual(1);
        // While still in-flight: dryRun with shrunk source must also report kept!
        const dryInFlight = await runArchive([M2], { dryRun: true });
        expect(dryInFlight.days.map(d => [d.day, d.status])).toEqual([[DAY, 'kept']]);
      } finally {
        restore();
      }
      await waitAllPublished();

      const beforeLedger = await ledgerEntry();
      expect(beforeLedger?.hash).toBeUndefined();
      expect(beforeLedger?.pending).toBeDefined();

      const dryCommitted = await runArchive([M2], { dryRun: true });
      expect(dryCommitted.errors).toEqual([]);
      expect(dryCommitted.days.map(d => [d.day, d.status])).toEqual([[DAY, 'kept']]);

      // dryRun must NOT mutate the ledger
      const afterLedger = await ledgerEntry();
      expect(afterLedger?.hash).toBeUndefined();
      expect(afterLedger?.pending).toEqual(beforeLedger?.pending);
    }, 180_000);

    test('(f) releaseOpenDayHold runs when promoting a late-committed pending receipt inside the kept branch', async () => {
      // Day written while open -> held with archive_open_day
      const openRun = await runArchive([M1, M2], { now: OPEN_NOW });
      expect(openRun.errors).toEqual([]);
      expect(openRun.written).toBe(1);
      expect(await dayBudget()).toEqual([{ state: 'held', reason: 'archive_open_day' }]);

      // Day closes: closing write returns accepted, then publishes while budget stays held
      const restore = stallCoordinator();
      try {
        const closing = await runArchive([M1, M2], { now: CLOSED_NOW, deadlineAtMs: Date.now() + 1_500 });
        expect(closing.accepted).toBeGreaterThanOrEqual(1);
      } finally {
        restore();
      }
      await waitAllPublished();
      expect(await dayBudget()).toEqual([{ state: 'held', reason: 'archive_open_day' }]);

      // Harness shrinks before next run: confirm run promotes pending in the kept branch AND opens archive_open_day hold
      const confirm = await runArchive([M2], { now: CLOSED_NOW });
      expect(confirm.errors).toEqual([]);
      expect(confirm.days.map(d => [d.day, d.status])).toEqual([[DAY, 'kept']]);
      expect((await conversationDayPage())!.body).toContain(M1[2]);
      expect((await ledgerEntry())?.pending).toBeUndefined();
      expect((await ledgerEntry())?.complete).toBe(true);
      expect(await dayBudget()).toEqual([{ state: 'open', reason: null }]);
    }, 180_000);

    test('(g) legacy pre-fix persisted ledger JSON with pending and no top-level hash stays protected and unfreezes on failure', async () => {
      // Queue a genuine in-flight request, rewrite ledger to exact pre-fix JSON shape (no hash, no pending.ids/slug)
      const restore = stallCoordinator();
      let current!: NonNullable<Awaited<ReturnType<typeof ledgerEntry>>>;
      let p!: NonNullable<typeof current.pending>;
      let snapIds!: string[];
      try {
        expect((await runArchive([M1, M2], { deadlineAtMs: Date.now() + 1_500 })).accepted).toBeGreaterThanOrEqual(1);
        current = (await ledgerEntry())!;
        p = current.pending!;
        const snapSlug = p.slug ?? current.slug!;
        snapIds = p.ids ?? current.ids!;
        const key = 'transcripts.archive.ledger.conversations.codex.' + current.conversation_key_hash + '.' + DAY;
        await engine.setConfig(key, JSON.stringify({
          slug: snapSlug,
          parts: p.parts ?? current.parts,
          messages: p.messages ?? current.messages,
          ids: snapIds,
          source: p.source ?? current.source,
          redaction: p.redaction ?? current.redaction,
          pending: { requests: p.requests, hash: p.hash, complete: p.complete },
        }));

        // In-flight legacy entry + shrunk source -> kept without clobbering pending
        const inFlightKept = await runArchive([M2], { deadlineAtMs: Date.now() + 1_500 });
        expect(inFlightKept.errors).toEqual([]);
        expect(inFlightKept.days.map(d => [d.day, d.status])).toEqual([[DAY, 'kept']]);
        expect((await ledgerEntry())?.pending?.requests).toEqual(p.requests);
      } finally {
        restore();
      }
      await waitAllPublished();

      // Committed legacy entry + shrunk source -> kept + promoted cleanly!
      const keptRun = await runArchive([M2]);
      expect(keptRun.errors).toEqual([]);
      expect(keptRun.days.map(d => [d.day, d.status])).toEqual([[DAY, 'kept']]);
      expect((await conversationDayPage())!.body).toContain(M1[2]);
      const promoted = await ledgerEntry();
      expect(promoted?.hash).toBe(p.hash);
      expect(promoted?.ids).toEqual(snapIds);
      expect(promoted?.pending).toBeUndefined();

      // Failed legacy entry (cancelled request, no page created) -> must NOT freeze future growth on [M2, M3]
      const failKey = KEY + '-legacy-fail';
      const restoreFail = stallCoordinator();
      try {
        expect((await runArchive([M1, M2], { key: failKey, deadlineAtMs: Date.now() + 1_500 })).accepted).toBeGreaterThanOrEqual(1);
        const failEntry = (await readArchiveLedger(engine, 'conversations')).find(e => e.harness === 'codex' && e.day === DAY && e.conversation_key_hash !== current.conversation_key_hash)!;
        const fp = failEntry.pending!;
        const cli = await withEnv(envFor(), () => readLocalWriter(engine, 'cli'));
        for (const id of fp.requests) await cancelWriteRequest(engine, { kind: 'local_cli', id: cli.id }, id);
        const failConfigKey = 'transcripts.archive.ledger.conversations.codex.' + failEntry.conversation_key_hash + '.' + DAY;
        await engine.setConfig(failConfigKey, JSON.stringify({
          slug: fp.slug ?? failEntry.slug,
          parts: fp.parts ?? failEntry.parts,
          messages: fp.messages ?? failEntry.messages,
          ids: fp.ids ?? failEntry.ids,
          source: fp.source ?? failEntry.source,
          redaction: fp.redaction ?? failEntry.redaction,
          pending: { requests: fp.requests, hash: fp.hash, complete: fp.complete },
        }));
      } finally {
        restoreFail();
      }

      const recovered = await runArchive([M2, M3], { key: failKey });
      expect(recovered.errors).toEqual([]);
      expect(recovered.written).toBe(1);
      expect(recovered.days.map(d => [d.day, d.status])).toEqual([[DAY, 'written']]);
      const failPages = await archivedPages(engine);
      expect(failPages.some(pg => pg.body.includes(M3[2]))).toBe(true);
    }, 180_000);

    test('(h) multi-part partial commit protects shrunk source and re-writes unshrunk source', async () => {
      // Publish [M1, M2] so we have a real committed request id
      const restore = stallCoordinator();
      try {
        expect((await runArchive([M1, M2], { deadlineAtMs: Date.now() + 1_500 })).accepted).toBeGreaterThanOrEqual(1);
      } finally {
        restore();
      }
      await waitAllPublished();

      const entry = (await ledgerEntry())!;
      const committedReqId = entry.pending!.requests[0]!;
      const missingFailedReqId = '00000000-0000-4000-8000-000000000099';
      const key = 'transcripts.archive.ledger.conversations.codex.' + entry.conversation_key_hash + '.' + DAY;
      // Simulate 2-part write where part 1 committed and part 2 failed (not committed)
      await engine.setConfig(key, JSON.stringify({
        pending: {
          ...entry.pending!,
          slug: entry.pending!.slug ?? entry.slug,
          parts: entry.pending!.parts ?? entry.parts,
          messages: entry.pending!.messages ?? entry.messages,
          ids: entry.pending!.ids ?? entry.ids,
          source: entry.pending!.source ?? entry.source,
          redaction: entry.pending!.redaction ?? entry.redaction,
          requests: [committedReqId, missingFailedReqId],
        },
      }));

      // Shrunk source -> must protect already-committed part 1!
      const shrunk = await runArchive([M2]);
      expect(shrunk.errors).toEqual([]);
      expect(shrunk.days.map(d => [d.day, d.status])).toEqual([[DAY, 'kept']]);
      expect((await conversationDayPage())!.body).toContain(M1[2]);

      // Inline part-1 commit + failed part-2 request (partial_commit: true) -> still protects shrunk source!
      await engine.setConfig(key, JSON.stringify({
        pending: {
          ...entry.pending!,
          slug: entry.pending!.slug ?? entry.slug,
          parts: entry.pending!.parts ?? entry.parts,
          messages: entry.pending!.messages ?? entry.messages,
          ids: entry.pending!.ids ?? entry.ids,
          source: entry.pending!.source ?? entry.source,
          redaction: entry.pending!.redaction ?? entry.redaction,
          requests: [missingFailedReqId],
          partial_commit: true,
        },
      }));
      const shrunkInline = await runArchive([M2]);
      expect(shrunkInline.errors).toEqual([]);
      expect(shrunkInline.days.map(d => [d.day, d.status])).toEqual([[DAY, 'kept']]);
      expect((await conversationDayPage())!.body).toContain(M1[2]);

      // Unshrunk source -> must NOT report unchanged; must re-write to finish publishing cleanly!
      const retry = await runArchive([M1, M2]);
      expect(retry.errors).toEqual([]);
      expect(retry.days.map(d => [d.day, d.status])).toEqual([[DAY, 'written']]);
      expect((await ledgerEntry())?.hash).toBeTruthy();
      expect((await ledgerEntry())?.pending).toBeUndefined();
    }, 180_000);
  });
}
