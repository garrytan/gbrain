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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { disposePersistenceConsumer, startPersistenceConsumer, stopPersistenceConsumer } from '../src/core/persistence/service.ts';
import { readLocalWriter, registerLocalWriter } from '../src/core/persistence/identity.ts';
import { cancelWriteRequest } from '../src/core/persistence/control.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { makeContext } from '../src/cli/main.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { maintenanceAttribution } from '../src/core/persistence/attribution.ts';
import { randomUUID } from 'node:crypto';
import { planPageEmbedding } from '../src/core/page-embedding-budget.ts';
import { allPagesExist, classifyPendingReceipt, computeStaleArchiveSlugs } from '../src/core/transcripts/archive-pending.ts';
import {
  ARCHIVE_TIMEZONE_KEY,
  archiveStatus,
  readArchiveLedger,
  runTranscriptArchive,
  setArchiveEnabled,
  type ArchiveChannel,
  type ArchiveReader,
} from '../src/core/transcripts/archive.ts';
import { ARCHIVE_MAINTENANCE_FLOOR_KEY, runArchiveMaintenance } from '../src/core/transcripts/archive-maintenance.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { redactPageForPublish } from '../src/core/repair/secret-spans.ts';
import { archiveMessageId } from '../src/core/transcripts/archive-message-id.ts';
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

const makeReader = (turns: Turn[], key = KEY, channel?: ArchiveChannel): ArchiveReader[] => [
  staticReader('codex', [conversation('codex', key, turns, channel)]),
];

const withFiltered = (conv: ReturnType<typeof conversation>, filteredMessageIds: string[]) => ({ ...conv, session: { ...conv.session, filteredMessageIds } });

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
      const cfg = kind === 'postgres'
        ? { engine: 'postgres' as const, database_url: pgUrl, embedding_disabled: true }
        : { engine: 'pglite' as const, embedding_disabled: true };
      const consumer = startPersistenceConsumer(engine, cfg) as unknown as { doTick(): Promise<void>; wake(now: boolean): void };
      consumer.doTick = async () => {};
      return () => {
        delete (consumer as { doTick?: unknown }).doTick;
        consumer.wake(true);
      };
    };

    const putManagedPage = async (slug: string, title: string, body: string) => withEnv(envFor(), async () => {
      const ctx = await makeContext(engine, { source: 'conversations', dry_run: false });
      const res = await submitPageMutation(ctx, {
        operation: 'put_page',
        params: { slug, source_id: 'conversations', request_id: randomUUID(), content: `---\ntitle: ${title}\ntype: conversation\n---\n\n${body}\n` },
      });
      if (res.state !== 'committed') throw new Error('expected committed put_page for ' + slug + ', got ' + res.state);
    });

    const runArchive = (turns: Turn[], opts: { now?: Date; deadlineAtMs?: number; dryRun?: boolean; key?: string; channel?: ArchiveChannel; filtered?: string[] } = {}) =>
      withEnv(envFor(), () => runTranscriptArchive(engine, {
        mode: 'run',
        now: opts.now ?? OPEN_NOW,
        readers: opts.filtered ? [staticReader('codex', [withFiltered(conversation('codex', opts.key ?? KEY, turns, opts.channel), opts.filtered)])] : makeReader(turns, opts.key, opts.channel),
        dryRun: opts.dryRun,
        makeContext: source => makeContext(engine, { source, dry_run: false }),
        ...(opts.deadlineAtMs !== undefined ? { deadlineAtMs: opts.deadlineAtMs } : {}),
      }));

    const putPageRequests = () => engine.executeRaw<{ request_id: string; slug: string; state: string }>(
      "SELECT request_id::text AS request_id, slug, state FROM persistence_requests WHERE operation = 'put_page' ORDER BY created_at, slug");

    const waitAllPublished = () => waitFor(async () => {
      const rows = await engine.executeRaw<{ n: number }>(
        "SELECT count(*)::int AS n FROM persistence_requests WHERE state NOT IN ('committed', 'failed', 'cancelled', 'conflict')");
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
      await engine.setConfig('embedding_disabled', 'true');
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

        // Source shrinks while first write is still queued: report accepted (not kept) so backfill stays open & receipts stay accurate
        const shrunkWhileQueued = await runArchive([M2], { deadlineAtMs: Date.now() + 1_500 });
        expect(shrunkWhileQueued.errors).toEqual([]);
        expect(shrunkWhileQueued.accepted).toBe(1);
        expect(shrunkWhileQueued.days.map(d => [d.day, d.status])).toEqual([[DAY, 'accepted']]);
        expect((await ledgerEntry())?.pending?.requests).toEqual(pendingBefore!.requests);
        // dryRun on shrunk in-flight day still reports kept (never plans a shrink)
        const shrunkDry = await runArchive([M2], { dryRun: true });
        expect(shrunkDry.days.map(d => [d.day, d.status])).toEqual([[DAY, 'kept']]);
        // Maintenance backfill must NOT seal backfill_state.done=true while an older day is shrunk + in_flight
        const maintWhileQueued = await withEnv(envFor(), () => runArchiveMaintenance(engine, {
          runner: 'test',
          now: new Date('2026-11-15T09:00:00Z'),
          budgetMs: 2_500,
          readers: makeReader([M2]),
        }));
        expect(maintWhileQueued.record?.accepted).toBeGreaterThanOrEqual(1);
        expect(await engine.getConfig('transcripts.archive.backfill_state')).toBeNull();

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

        // In-flight legacy entry + shrunk source -> accepted (keeps pending intact and leaves backfill open)
        const inFlightKept = await runArchive([M2], { deadlineAtMs: Date.now() + 1_500 });
        expect(inFlightKept.errors).toEqual([]);
        expect(inFlightKept.accepted).toBe(1);
        expect(inFlightKept.days.map(d => [d.day, d.status])).toEqual([[DAY, 'accepted']]);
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

    test('(i) flushWrites persists partial-commit ledger on item-scoped stale-delete error and prior-day ledger on mid-batch run error', async () => {
      // Part 1: item-scoped stale-delete failure after part 1 commits inline must persist partial_commit ledger
      const seed = await runArchive([M1]);
      expect(seed.errors).toEqual([]);
      const baseSlug = (await conversationDayPage())!.slug;
      const staleSlug = baseSlug + '-p2';
      await putManagedPage(staleSlug, 'Stale Part 2', 'stale part 2 body');
      const seededEntry = (await ledgerEntry())!;
      const cfgKey = 'transcripts.archive.ledger.conversations.codex.' + seededEntry.conversation_key_hash + '.' + DAY;
      // Record seeded ledger with parts: 2 so the next archive run computes staleSlugs = [staleSlug]
      await engine.setConfig(cfgKey, JSON.stringify({
        hash: seededEntry.hash,
        complete: seededEntry.complete,
        slug: baseSlug,
        parts: 2,
        messages: seededEntry.messages,
        ids: seededEntry.ids,
        source: seededEntry.source,
        redaction: seededEntry.redaction,
      }));
      // Inject a real revision conflict on staleSlug only: return a stale revision once to deleteStaleTranscriptPart
      // so the coordinator delete_page returns 'conflict' after part 1 has already committed inline.
      const origReadSnap = engine.readPageSnapshot;
      let bumped = false;
      engine.readPageSnapshot = (async function (this: BrainEngine, slugArg: string, optsArg?: Parameters<BrainEngine['readPageSnapshot']>[1]) {
        const snap = await origReadSnap.call(this, slugArg, optsArg);
        if (!bumped && slugArg === staleSlug && snap && (new Error().stack ?? '').includes('deleteStaleTranscriptPart')) {
          bumped = true;
          return { ...snap, revision: randomUUID() };
        }
        return snap;
      }) as typeof engine.readPageSnapshot;
      try {
        const partialErr = await withEnv(envFor(), () => runTranscriptArchive(engine, {
          mode: 'run',
          now: OPEN_NOW,
          readers: makeReader([M1, M2]),
          makeContext: async source => ({ ...(await makeContext(engine, { source, dry_run: false })), writeWaitMs: 500 }),
        }));
        expect(partialErr.days.map(d => [d.day, d.status])).toEqual([[DAY, 'error']]);
      } finally {
        engine.readPageSnapshot = origReadSnap;
      }
      // Part 1 committed M1+M2 and flushWrites persisted partial_commit pending snapshot even though status === 'error'
      const afterPartial = await ledgerEntry();
      expect(afterPartial?.pending?.partial_commit).toBe(true);
      expect(afterPartial?.pending?.ids?.length).toBe(2);
      expect((await conversationDayPage())!.body).toContain(M2[2]);

      // Harness compacts to only [M1] -> shrink guard must protect M2 via partial_commit pending snapshot!
      const keptAfterErr = await runArchive([M1]);
      expect(keptAfterErr.errors).toEqual([]);
      expect(keptAfterErr.days.map(d => [d.day, d.status])).toEqual([[DAY, 'kept']]);
      expect((await conversationDayPage())!.body).toContain(M2[2]);

      // Unshrunk rerun [M1, M2] retries, deletes staleSlug, and clears pending cleanly
      const recovered = await runArchive([M1, M2]);
      expect(recovered.errors).toEqual([]);
      expect(recovered.days.map(d => [d.day, d.status])).toEqual([[DAY, 'written']]);
      expect((await ledgerEntry())?.pending).toBeUndefined();

      // Part 2: mid-batch run-scoped error (archive_audience_changed on the 2nd day in the batch) must persist the 1st day's ledger
      // (runTranscriptArchive processes days newest-first, so day2 writes first and DAY triggers the 2nd recheck)
      const day2 = '2026-11-11';
      const batchKey = KEY + '-midbatch';
      const D1_A: Turn = ['user', '2026-11-10T08:00:00.000Z', 'midbatch-older-day-gamma-13028'];
      const D2_A: Turn = ['user', '2026-11-11T08:00:00.000Z', 'midbatch-newest-day-alpha-13028'];
      const D2_B: Turn = ['assistant', '2026-11-11T08:05:00.000Z', 'midbatch-newest-day-beta-13028'];
      const origExecRaw = engine.executeRaw;
      let recheckCalls = 0;
      engine.executeRaw = (async function <T = Record<string, unknown>>(this: BrainEngine, sql: string, params?: unknown[]): Promise<T[]> {
        const stack = new Error().stack ?? '';
        if (sql.includes('FROM access_members m') && stack.includes('listMembers') && stack.includes('assertAudienceUnchanged') && !stack.includes('classifyBrainAudience')) {
          recheckCalls++;
          if (recheckCalls >= 2) {
            return [
              { id: 'alice-example', display_name: 'Alice', email: null, kind: 'person', labelled_only: false, disabled_at: null, tombstoned_at: null, created_at: '2026-01-01T00:00:00Z', groups: [] },
              { id: 'bob-example', display_name: 'Bob', email: null, kind: 'person', labelled_only: false, disabled_at: null, tombstoned_at: null, created_at: '2026-01-01T00:00:00Z', groups: [] },
            ] as T[];
          }
        }
        return origExecRaw.call(this, sql, params) as Promise<T[]>;
      }) as typeof engine.executeRaw;
      let batchThrew: unknown = null;
      try {
        await withEnv(envFor(), () => runTranscriptArchive(engine, {
          mode: 'run',
          now: new Date(day2 + 'T09:00:00Z'),
          readers: makeReader([D1_A, D2_A, D2_B], batchKey),
          recheckAudienceEachDay: true,
          makeContext: source => makeContext(engine, { source, dry_run: false }),
        }));
      } catch (err) {
        batchThrew = err;
      } finally {
        engine.executeRaw = origExecRaw;
      }
      expect((batchThrew as { code?: string } | null)?.code).toBe('archive_audience_changed');
      // Confirm day2 (1st in batch) actually published before DAY (2nd in batch) threw, and its ledger persisted
      expect((await archivedPages(engine)).some(pg => pg.body.includes(D2_A[2]))).toBe(true);
      expect((await archivedPages(engine)).some(pg => pg.body.includes(D1_A[2]))).toBe(false);
      const afterMidBatch = await runArchive([D2_B], { key: batchKey, now: new Date(day2 + 'T09:00:00Z') });
      expect(afterMidBatch.errors).toEqual([]);
      expect(afterMidBatch.days.map(d => [d.day, d.status])).toEqual([[day2, 'kept']]);
      const pages = await archivedPages(engine);
      expect(pages.some(pg => pg.body.includes(D2_A[2]))).toBe(true);
    }, 180_000);

    test('(j) accepted-then-committed open-day first write releases hold without prior budget row and disables CI embeddings', async () => {
      const restore = stallCoordinator();
      try {
        const first = await runArchive([M1, M2], { now: OPEN_NOW, deadlineAtMs: Date.now() + 1_500 });
        expect(first.errors).toEqual([]);
        expect(first.accepted).toBeGreaterThanOrEqual(1);
      } finally {
        restore();
      }
      await waitAllPublished();

      // Wait for any queued embedding effects and verify none called live providers (settled as embedding_disabled)
      await waitFor(async () => {
        const rows = await engine.executeRaw<{ n: number }>(
          "SELECT count(*)::int AS n FROM persistence_effects WHERE kind = 'embedding' AND state NOT IN ('committed', 'failed')");
        return rows[0]!.n === 0;
      }, { timeoutMs: 30_000, label: 'embedding effects settle under embedding_disabled' });
      const embedEffects = await engine.executeRaw<{ slug: string; state: string; reason: string | null }>(
        "SELECT r.slug, e.state, e.outcome->>'reason' AS reason FROM persistence_effects e JOIN persistence_requests r ON r.id = e.request_id WHERE e.kind = 'embedding'");
      expect(embedEffects.length).toBeGreaterThan(0);
      for (const eff of embedEffects) {
        expect(eff.state).toBe('committed');
        if (eff.slug.startsWith('conversations/days/')) {
          expect(eff.reason).toBe('embedding_disabled');
        } else {
          expect(['embedding_disabled', 'budget_held']).toContain(eff.reason ?? '');
        }
      }

      // Remove any materialized budget row to simulate an accepted-then-committed open-day page whose
      // page_embedding_budget row has not yet been materialized (only frontmatter embedding_hold='archive_open_day').
      await engine.executeRaw('DELETE FROM page_embedding_budget');
      expect(await dayBudget()).toEqual([]);
      const pg = (await conversationDayPage())!;
      expect((pg.frontmatter.transcript_archive as { embedding_hold?: string } | undefined)?.embedding_hold).toBe('archive_open_day');

      // Day closes and source shrinks -> kept branch promotes ledger AND inserts open budget row so marker cannot latch hold
      const confirm = await runArchive([M2], { now: CLOSED_NOW });
      expect(confirm.errors).toEqual([]);
      expect(confirm.days.map(d => [d.day, d.status])).toEqual([[DAY, 'kept']]);
      expect(await dayBudget()).toEqual([{ state: 'open', reason: null }]);

      const fullPage = (await engine.getPage(pg.slug, { sourceId: 'conversations' }))!;
      const decision = await planPageEmbedding(engine, fullPage, [{ chunk_index: 0, chunk_text: 'synthetic chunk' }]);
      expect(decision).toEqual({ kind: 'unmetered' });
    }, 180_000);

    test('(k) classifyPendingReceipt scopes by source_id, groups multi-principal rows per request_id, and ignores non-UUIDs', async () => {
      const r1 = randomUUID();
      const r2 = randomUUID();
      const r3 = randomUUID();
      const inc = randomUUID();
      const insertReq = (principalId: string, reqId: string, sourceId: string, state: string) => engine.executeRaw(
        "INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state) VALUES ('local_cli', $1, $2::uuid, 'put_page', $3, $4::uuid, 'conversations/codex/2026-11-10/synthetic', 'd', '{}'::jsonb, 0, 0, $5)",
        [principalId, reqId, sourceId, inc, state],
      );
      // Principal A failed + Principal B committed for r1 -> committed (not misclassified as partial_commit)
      await insertReq('principal-a', r1, 'conversations', 'failed');
      await insertReq('principal-b', r1, 'conversations', 'committed');
      expect(await classifyPendingReceipt(engine, 'conversations', { requests: [r1], hash: 'h', complete: false })).toBe('committed');

      // Two committed rows for r1 (principal-b + principal-c) + missing r2 -> partial_commit (never falsely committed!)
      await insertReq('principal-c', r1, 'conversations', 'committed');
      expect(await classifyPendingReceipt(engine, 'conversations', { requests: [r1, r2], hash: 'h', complete: false })).toBe('partial_commit');

      // Row in another source_id must not satisfy 'conversations'
      await insertReq('principal-a', r3, 'other-source', 'committed');
      expect(await classifyPendingReceipt(engine, 'conversations', { requests: [r3], hash: 'h', complete: false })).toBe('failed');

      // Non-UUID strings in requests must not throw a Postgres uuid cast error
      expect(await classifyPendingReceipt(engine, 'conversations', { requests: ['not-a-valid-uuid'], hash: 'h', complete: false })).toBe('failed');
      expect(await classifyPendingReceipt(engine, 'conversations', { requests: ['not-a-valid-uuid'], hash: 'h', complete: false, partial_commit: true })).toBe('partial_commit');
    }, 180_000);

    test('(l) legacy pre-fix failed 1-part update and multi-part part-2-only partial commit stay protected against shrink', async () => {
      // Case 1: legacy pre-fix 1-part failed update (!before.hash, slug set, parts: 1, live page exists)
      expect((await runArchive([M1, M2])).written).toBe(1);
      const entry = (await ledgerEntry())!;
      const baseSlug = entry.slug!;
      const missingReq = randomUUID();
      const cfgKey = 'transcripts.archive.ledger.conversations.codex.' + entry.conversation_key_hash + '.' + DAY;
      await engine.setConfig(cfgKey, JSON.stringify({
        slug: baseSlug,
        parts: 1,
        messages: entry.messages,
        ids: entry.ids,
        source: entry.source,
        redaction: entry.redaction,
        pending: { requests: [missingReq], hash: 'legacy-failed-update-hash', complete: false },
      }));
      const keptOnePart = await runArchive([M2]);
      expect(keptOnePart.errors).toEqual([]);
      expect(keptOnePart.days.map(d => [d.day, d.status])).toEqual([[DAY, 'kept']]);
      expect((await conversationDayPage())!.body).toContain(M1[2]);
      // Unshrunk rerun recovers and clears pending
      const retryOnePart = await runArchive([M1, M2]);
      expect(retryOnePart.errors).toEqual([]);
      expect(retryOnePart.days.map(d => [d.day, d.status])).toEqual([[DAY, 'written']]);
      expect((await ledgerEntry())?.pending).toBeUndefined();

      // Case 2: legacy pre-fix multi-part partial commit where only part 2 exists on disk and part 1 failed
      const multiKey = KEY + '-legacy-part2';
      const baseMultiSlug = 'conversations/codex/' + DAY + '/codex-legacy-part2-stub';
      const part2Slug = baseMultiSlug + '-p2';
      await putManagedPage(part2Slug, 'Legacy Part 2', M1[2]);
      // Seed [M1, M2] briefly to grab real message ids & conversation_key_hash
      const seedMulti = await runArchive([M1, M2], { key: multiKey });
      expect(seedMulti.errors).toEqual([]);
      const multiEntry = (await readArchiveLedger(engine, 'conversations')).find(e => e.harness === 'codex' && e.day === DAY && e.conversation_key_hash !== entry.conversation_key_hash)!;
      const multiCfgKey = 'transcripts.archive.ledger.conversations.codex.' + multiEntry.conversation_key_hash + '.' + DAY;
      await engine.setConfig(multiCfgKey, JSON.stringify({
        slug: baseMultiSlug,
        parts: 2,
        messages: multiEntry.messages,
        ids: multiEntry.ids,
        source: multiEntry.source,
        redaction: multiEntry.redaction,
        pending: { requests: [randomUUID()], hash: 'legacy-part2-hash', complete: false },
      }));
      const keptPart2 = await runArchive([M2], { key: multiKey });
      expect(keptPart2.errors).toEqual([]);
      expect(keptPart2.days.map(d => [d.day, d.status])).toEqual([[DAY, 'kept']]);
    }, 180_000);

    test('(m) backfill mode promotes completed days with unsettled pending receipts and computeStaleArchiveSlugs covers partial_commit parts', async () => {
      // Create confirmed + committed pending receipt on completed DAY (< CLOSED_NOW)
      const restore = stallCoordinator();
      try {
        expect((await runArchive([M1, M2], { now: CLOSED_NOW, deadlineAtMs: Date.now() + 1_500 })).accepted).toBeGreaterThanOrEqual(1);
      } finally {
        restore();
      }
      await waitAllPublished();
      const before = (await ledgerEntry())!;
      expect(before.pending).toBeTruthy();

      // Backfill with matching source signature must NOT skip the day; it must promote & clear pending
      const bf = await withEnv(envFor(), () => runTranscriptArchive(engine, {
        mode: 'backfill',
        from: DAY,
        to: DAY,
        now: CLOSED_NOW,
        readers: makeReader([M1, M2]),
        makeContext: source => makeContext(engine, { source, dry_run: false }),
      }));
      expect(bf.errors).toEqual([]);
      const after = await ledgerEntry();
      expect(after?.hash).toBeTruthy();
      expect(after?.pending).toBeUndefined();

      // computeStaleArchiveSlugs includes extra parts from pendingSnap when pendingState === 'partial_commit'
      const stale = computeStaleArchiveSlugs(
        [{ slug: 'conversations/codex/2026-11-10/a' }],
        undefined,
        'partial_commit',
        { hash: 'h', complete: false, slug: 'conversations/codex/2026-11-10/a', parts: 3 },
      );
      expect(stale).toEqual(['conversations/codex/2026-11-10/a-p2', 'conversations/codex/2026-11-10/a-p3']);
    }, 180_000);

    test('(n) mid-day failure after an accepted part marks pending.incomplete so committed subset stays partial_commit and retries', async () => {
      // Seed [M1] and a stale -p2 page, with ledger parts: 2 so [M1, M2] writes Part 1 and then deletes -p2
      expect((await runArchive([M1])).errors).toEqual([]);
      const baseSlug = (await conversationDayPage())!.slug;
      const staleSlug = baseSlug + '-p2';
      await putManagedPage(staleSlug, 'Stale Part 2', 'stale part 2 body');
      const seeded = (await ledgerEntry())!;
      const cfgKey = 'transcripts.archive.ledger.conversations.codex.' + seeded.conversation_key_hash + '.' + DAY;
      await engine.setConfig(cfgKey, JSON.stringify({
        hash: seeded.hash,
        complete: seeded.complete,
        slug: baseSlug,
        parts: 2,
        messages: seeded.messages,
        ids: seeded.ids,
        source: seeded.source,
        redaction: seeded.redaction,
      }));

      // Stall coordinator so Part 1 returns write_pending (accepted=[req1]), and make deleteStaleTranscriptPart throw an item error
      const restore = stallCoordinator();
      const origReadSnap = engine.readPageSnapshot;
      let threwStale = false;
      engine.readPageSnapshot = (async function (this: BrainEngine, slugArg: string, optsArg?: Parameters<BrainEngine['readPageSnapshot']>[1]) {
        if (!threwStale && slugArg === staleSlug && (new Error().stack ?? '').includes('deleteStaleTranscriptPart')) {
          threwStale = true;
          throw new Error('stale part ' + staleSlug + ' was not deleted: simulated owner_unavailable');
        }
        return origReadSnap.call(this, slugArg, optsArg);
      }) as typeof engine.readPageSnapshot;
      try {
        const failedMidDay = await runArchive([M1, M2], { deadlineAtMs: Date.now() + 800 });
        expect(failedMidDay.days.map(d => [d.day, d.status])).toEqual([[DAY, 'error']]);
      } finally {
        engine.readPageSnapshot = origReadSnap;
        restore();
      }
      expect(threwStale).toBe(true);

      // Persisted pending entry must carry accepted req1 AND incomplete: true
      const afterErr = (await ledgerEntry())!;
      expect(afterErr.pending?.requests.length).toBe(1);
      expect(afterErr.pending?.incomplete).toBe(true);

      // Let req1 commit asynchronously
      await waitAllPublished();

      // Even though req1 committed, pending.incomplete prevents classifying as fully committed!
      expect(await classifyPendingReceipt(engine, 'conversations', afterErr.pending!)).toBe('partial_commit');
      expect((await conversationDayPage())!.body).toContain(M2[2]);

      // Shrunk source [M1] -> kept (protects M2)
      const kept = await runArchive([M1]);
      expect(kept.errors).toEqual([]);
      expect(kept.days.map(d => [d.day, d.status])).toEqual([[DAY, 'kept']]);
      expect((await conversationDayPage())!.body).toContain(M2[2]);

      // Unshrunk source [M1, M2] -> must NOT report unchanged; must re-write, delete staleSlug, and clear pending!
      const retry = await runArchive([M1, M2]);
      expect(retry.errors).toEqual([]);
      expect(retry.days.map(d => [d.day, d.status])).toEqual([[DAY, 'written']]);
      expect((await ledgerEntry())?.pending).toBeUndefined();
      expect((await archivedPages(engine)).some(pg => pg.slug === staleSlug)).toBe(false);

      // Defense in depth: allPagesExist returns false if any part is absent
      const existsFn = async (_e: BrainEngine, _s: string, slug: string) => slug === baseSlug;
      expect(await allPagesExist(engine, 'conversations', [{ slug: baseSlug }, { slug: staleSlug }], existsFn)).toBe(false);
      expect(await allPagesExist(engine, 'conversations', [{ slug: baseSlug }], existsFn)).toBe(true);
    }, 180_000);

    test('(o) late-committed pending update rebuilds day index on unchanged and kept promotion when slug or message count changed', async () => {
      const indexSlug = 'conversations/days/' + DAY;
      const dayIndex = async () => (await archivedPages(engine)).find(p => p.slug === indexSlug);
      const groupChannel: ArchiveChannel = { chatType: 'group', verified: true };

      // Part 1: unchanged branch promotion (slug rename + message count 1 -> 2)
      expect((await runArchive([M1])).errors).toEqual([]);
      const oldSlug = (await conversationDayPage())!.slug;
      expect((await dayIndex())?.body).toContain('[[' + oldSlug + ']] (codex, 1 message)');

      const restore1 = stallCoordinator();
      try {
        const upd = await runArchive([M1, M2], { channel: groupChannel, deadlineAtMs: Date.now() + 800 });
        expect(upd.errors).toEqual([]);
        expect(upd.days.map(d => [d.day, d.status])).toEqual([[DAY, 'accepted']]);
      } finally {
        restore1();
      }
      await waitAllPublished();

      const newSlug = (await conversationDayPage())!.slug;
      expect(newSlug).not.toBe(oldSlug);
      expect((await archivedPages(engine)).some(p => p.slug === oldSlug)).toBe(false);
      expect((await dayIndex())?.body).toContain('[[' + oldSlug + ']] (codex, 1 message)');

      const promotedUnchanged = await runArchive([M1, M2], { channel: groupChannel });
      expect(promotedUnchanged.errors).toEqual([]);
      expect(promotedUnchanged.days.map(d => [d.day, d.status])).toEqual([[DAY, 'unchanged']]);
      expect(promotedUnchanged.index_pages).toContain(indexSlug);
      const idxAfterUnchanged = (await dayIndex())!.body;
      expect(idxAfterUnchanged).toContain('[[' + newSlug + ']] (codex, 2 messages)');
      expect(idxAfterUnchanged).not.toContain('[[' + oldSlug + ']]');
      expect(await engine.getConfig('transcripts.archive.index_pending.conversations')).toBe('[]');

      // Part 2: kept branch promotion (message count 2 -> 3 returns accepted, commits late, then source shrinks to [M1])
      const restore2 = stallCoordinator();
      try {
        const upd2 = await runArchive([M1, M2, M3], { channel: groupChannel, deadlineAtMs: Date.now() + 800 });
        expect(upd2.errors).toEqual([]);
        expect(upd2.days.map(d => [d.day, d.status])).toEqual([[DAY, 'accepted']]);
      } finally {
        restore2();
      }
      await waitAllPublished();
      expect((await dayIndex())!.body).toContain('[[' + newSlug + ']] (codex, 2 messages)');

      const promotedKept = await runArchive([M1], { channel: groupChannel });
      expect(promotedKept.errors).toEqual([]);
      expect(promotedKept.days.map(d => [d.day, d.status])).toEqual([[DAY, 'kept']]);
      expect(promotedKept.index_pages).toContain(indexSlug);
      const idxAfterKept = (await dayIndex())!.body;
      expect(idxAfterKept).toContain('[[' + newSlug + ']] (codex, 3 messages)');
      expect(await engine.getConfig('transcripts.archive.index_pending.conversations')).toBe('[]');

      // Part 3: index-pending marker is retained if day-index rebuild fails after promotion, and reconciles on next run
      const restore3 = stallCoordinator();
      try {
        const upd3 = await runArchive([M1, M2, M3, M4], { channel: groupChannel, deadlineAtMs: Date.now() + 800 });
        expect(upd3.errors).toEqual([]);
        expect(upd3.days.map(d => [d.day, d.status])).toEqual([[DAY, 'accepted']]);
      } finally {
        restore3();
      }
      await waitAllPublished();

      const origReadSnap = engine.readPageSnapshot;
      let failedIndexOnce = false;
      engine.readPageSnapshot = (async function (this: BrainEngine, slugArg: string, optsArg?: Parameters<BrainEngine['readPageSnapshot']>[1]) {
        if (!failedIndexOnce && slugArg === indexSlug) {
          failedIndexOnce = true;
          throw new Error('simulated transient day-index write failure');
        }
        return origReadSnap.call(this, slugArg, optsArg);
      }) as typeof engine.readPageSnapshot;
      try {
        const promotedIdxFail = await runArchive([M1, M2, M3, M4], { channel: groupChannel });
        expect(promotedIdxFail.days.map(d => [d.day, d.status])).toEqual([[DAY, 'unchanged']]);
        expect(promotedIdxFail.errors.some(e => e.harness === 'index')).toBe(true);
      } finally {
        engine.readPageSnapshot = origReadSnap;
      }
      expect(failedIndexOnce).toBe(true);
      expect((await ledgerEntry())?.pending).toBeUndefined();
      expect((await ledgerEntry())?.messages).toBe(4);
      expect(await engine.getConfig('transcripts.archive.index_pending.conversations')).toBe(JSON.stringify([DAY]));

      const reconciled = await runArchive([M1, M2, M3, M4], { channel: groupChannel });
      expect(reconciled.errors).toEqual([]);
      expect(reconciled.days.map(d => [d.day, d.status])).toEqual([[DAY, 'unchanged']]);
      expect(reconciled.index_pages).toContain(indexSlug);
      expect((await dayIndex())!.body).toContain('[[' + newSlug + ']] (codex, 4 messages)');
      expect(await engine.getConfig('transcripts.archive.index_pending.conversations')).toBe('[]');
    }, 180_000);

    test('(p) failed stale-slug delete after partial commit + rename preserves stale_slugs in pending and deletes old slug on retry', async () => {
      // Seed a live page at slug A with a partial_commit pending ledger row and NO top-level confirmed hash
      // (same state produced by a first write whose part 1 committed and part 2 failed, or a pre-fix legacy row)
      expect((await runArchive([M1])).errors).toEqual([]);
      const slugA = (await conversationDayPage())!.slug;
      const seeded = (await ledgerEntry())!;
      const cfgKey = 'transcripts.archive.ledger.conversations.codex.' + seeded.conversation_key_hash + '.' + DAY;
      await engine.setConfig(cfgKey, JSON.stringify({
        pending: {
          requests: [randomUUID()],
          hash: seeded.hash,
          complete: false,
          slug: slugA,
          parts: 2,
          messages: seeded.messages,
          ids: seeded.ids,
          source: seeded.source,
          redaction: seeded.redaction,
          partial_commit: true,
        },
      }));

      // Channel metadata changes so the next run renders slug B; B commits, then deleteStaleTranscriptPart(slugA) fails
      const groupChannel: ArchiveChannel = { chatType: 'group', verified: true };
      const origReadSnap = engine.readPageSnapshot;
      let failedDeleteA = false;
      engine.readPageSnapshot = (async function (this: BrainEngine, slugArg: string, optsArg?: Parameters<BrainEngine['readPageSnapshot']>[1]) {
        if (!failedDeleteA && slugArg === slugA && (new Error().stack ?? '').includes('deleteStaleTranscriptPart')) {
          failedDeleteA = true;
          throw new Error('stale part ' + slugA + ' was not deleted: simulated revision_conflict');
        }
        return origReadSnap.call(this, slugArg, optsArg);
      }) as typeof engine.readPageSnapshot;
      try {
        const renameFail = await runArchive([M1, M2], { channel: groupChannel });
        expect(renameFail.days.map(d => [d.day, d.status])).toEqual([[DAY, 'error']]);
      } finally {
        engine.readPageSnapshot = origReadSnap;
      }
      expect(failedDeleteA).toBe(true);

      // Both slugA and slugB temporarily exist, and the persisted pending entry must carry stale_slugs: [slugA]
      const pagesMid = (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/codex/' + DAY + '/'));
      const slugB = pagesMid.find(p => p.slug !== slugA)?.slug;
      expect(slugB).toBeDefined();
      expect(pagesMid.map(p => p.slug).sort()).toEqual([slugA, slugB!].sort());
      const afterFail = (await ledgerEntry())!;
      expect(afterFail.pending?.incomplete).toBe(true);
      expect(afterFail.pending?.stale_slugs).toContain(slugA);

      // Retry must delete slugA, confirm slugB with no pending, and leave zero duplicate day pages
      const retry = await runArchive([M1, M2], { channel: groupChannel });
      expect(retry.errors).toEqual([]);
      expect(retry.days.map(d => [d.day, d.status])).toEqual([[DAY, 'written']]);
      expect((await ledgerEntry())?.pending).toBeUndefined();
      const pagesFinal = (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/codex/' + DAY + '/'));
      expect(pagesFinal.map(p => p.slug)).toEqual([slugB!]);
    }, 180_000);

    test('(q) what an accepted or half-finished write hid stays hidden when the day grows, and the messages added since are saved as given', async () => {
      const key = (tail: string) => ['AKIA', tail].join('');
      const [hidden, given] = [key('ABCDEFGHIJKLMNOP'), key('QRSTUVWXYZABCDEF')];
      const first: Turn[] = [['user', M1[1], `deploy with ${hidden}`], M2];
      const added = (minute: number): Turn => ['user', `2026-11-10T08:${minute}:00.000Z`, `minute ${minute} uses ${given}`];
      const pages = async () => (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/codex/' + DAY + '/'));
      const grow = async (turns: Turn[], channel?: ArchiveChannel) => {
        const result = await runArchive(turns, { channel });
        expect(result.errors).toEqual([]);
        expect(result.days.map(d => d.status)).toEqual(['written']);
        const [page, ...more] = await pages();
        expect(more).toEqual([]);
        expect(page!.body).toContain('deploy with <REDACTED:aws_access_key>');
        expect(page!.body).not.toContain(hidden);
        for (const [, , text] of turns.slice(2)) expect(page!.body).toContain(text);
        return { slug: page!.slug, entry: (await ledgerEntry())! };
      };
      const setLedger = (hash: string, value: object) => engine.setConfig('transcripts.archive.ledger.conversations.codex.' + hash + '.' + DAY, JSON.stringify(value));
      const partial = ({ hash, complete, slug, parts, messages, ids, source, redaction }: Awaited<ReturnType<typeof grow>>['entry']) =>
        ({ pending: { requests: [], partial_commit: true, hash, complete, slug, parts, messages, ids, source, redaction } });

      const config = join(dir, '.gbrain', 'config.json');
      const before = existsSync(config) ? readFileSync(config, 'utf8') : null;
      mkdirSync(join(dir, '.gbrain'), { recursive: true });
      writeFileSync(config, JSON.stringify({ ...JSON.parse(before ?? '{}'), secrets: { on_write: 'redact' } }));
      const restore = stallCoordinator();
      try {
        expect((await runArchive(first, { deadlineAtMs: Date.now() + 1_500 })).accepted).toBeGreaterThanOrEqual(1);
      } finally {
        restore();
        if (before === null) rmSync(config);
        else writeFileSync(config, before);
      }
      await waitAllPublished();
      expect((await ledgerEntry())!.hash).toBeUndefined();
      const turns = [...first, added(20)];
      const settled = await grow(turns);

      await setLedger(settled.entry.conversation_key_hash, partial(settled.entry));
      turns.push(added(25));
      const finished = await grow(turns);

      const group: ArchiveChannel = { chatType: 'group', verified: true };
      turns.push(added(30));
      const renamed = await grow(turns, group);
      expect(renamed.slug).not.toBe(finished.slug);
      const { source_id: _s, harness: _h, conversation_key_hash, day: _d, ...confirmed } = finished.entry;
      await setLedger(conversation_key_hash, { ...confirmed, ...partial(renamed.entry) });
      turns.push(added(35));
      expect((await grow(turns, group)).slug).toBe(renamed.slug);
    }, 180_000);

    describe('what a stored page hides keeps its secret-store id', () => {
      const key = (tail: string) => ['AKIA', tail].join('');
      const [first, second, given] = [key('ABCDEFGHIJKLMNOP'), key('QRSTUVWXYZABCDEF'), key('GHIJKLMNOPQRSTUV')];
      const group: ArchiveChannel = { chatType: 'group', verified: true };
      const at = (time: string, text: string): Turn => ['user', `2026-11-10T08:${time}.000Z`, text];
      const pages = async () => (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/codex/' + DAY + '/'));
      const setLedger = (hash: string, value: object) => engine.setConfig('transcripts.archive.ledger.conversations.codex.' + hash + '.' + DAY, JSON.stringify(value));
      const confirmed = async () => {
        const { source_id: _s, harness: _h, conversation_key_hash, day: _d, ...entry } = (await ledgerEntry())!;
        return { hash: conversation_key_hash, entry };
      };
      const hide = async (slug: string) => {
        expect(await withEnv(envFor(), () => redactPageForPublish(engine, 'conversations', slug))).toBe('redacted');
        return [...(await pages()).find(p => p.slug === slug)!.body.matchAll(/<REDACTED:aws_access_key:ss_[0-9a-f]{12}>/g)].map(m => m[0]);
      };
      const change = (sql: string, params: string[]) => engine.transaction(async tx => withCoordinatedWrite(tx, ['conversations'], () => tx.executeRaw(sql, params), await maintenanceAttribution(tx)));
      const only = async () => {
        const [page, ...more] = await pages();
        expect(more).toEqual([]);
        return page!;
      };

      test('(r) while a failed delete leaves the renamed day on two pages', async () => {
        const turns = [at('00:00', `deploy with ${first}`), M2];
        expect((await runArchive(turns)).errors).toEqual([]);
        const old = (await only()).slug;
        const [one] = await hide(old);

        const read = engine.readPageSnapshot;
        engine.readPageSnapshot = (async function (this: BrainEngine, slug: string, opts?: Parameters<BrainEngine['readPageSnapshot']>[1]) {
          if (slug === old && (new Error().stack ?? '').includes('deleteStaleTranscriptPart')) throw new Error('simulated revision_conflict');
          return read.call(this, slug, opts);
        }) as typeof engine.readPageSnapshot;
        turns.push(at('20:00', `then use ${second}`));
        try {
          expect((await runArchive(turns, { channel: group })).days.map(d => d.status)).toEqual(['error']);
        } finally {
          engine.readPageSnapshot = read;
        }
        const renamed = (await pages()).find(p => p.slug !== old)!.slug;
        expect((await pages()).map(p => p.slug).sort()).toEqual([old, renamed].sort());
        const [two] = (await hide(renamed)).filter(marker => marker !== one);
        expect(two).toBeDefined();

        turns.push(at('20:30', `then use ${given}`));
        expect((await runArchive(turns, { channel: group })).errors).toEqual([]);
        const page = await only();
        expect(page.slug).toBe(renamed);
        for (const text of [`deploy with ${one}`, `then use ${two}`, `then use ${given}`]) expect(page.body.split(text)).toHaveLength(2);
      }, 180_000);

      for (const known of [true, false]) test(`(s) while only the second page of the old name is left${known ? '' : ' and only the unfinished write names it'}`, async () => {
        const turns = [at('00:00', `deploy with ${first}`), M2];
        expect((await runArchive(turns)).errors).toEqual([]);
        const old = (await only()).slug;
        const [one] = await hide(old);
        await change('UPDATE pages SET slug = $1 WHERE slug = $2', [old + '-p2', old]);
        const { hash, entry } = await confirmed();
        await setLedger(hash, { ...(known ? { ...entry, parts: 2 } : {}), pending: { ...entry, slug: old + '-renamed', requests: [], partial_commit: true, incomplete: true, stale_slugs: [old + '-p2'] } });

        expect((await runArchive([...turns, at('20:00', `then use ${given}`)], { channel: group })).errors).toEqual([]);
        const page = await only();
        for (const text of [`deploy with ${one}`, `then use ${given}`]) expect(page.body).toContain(text);
      }, 180_000);

      for (const renamed of ['', '-renamed']) test(`(t) when a new message of an unfinished write reads like the hidden one${renamed && ', on a page that never came'}`, async () => {
        const old = at('00:30', `deploy with ${first}`);
        expect((await runArchive([old, M2])).errors).toEqual([]);
        const { slug } = await only();
        const [one] = await hide(slug);
        // As versions that hid while saving left it: a marker without an id.
        await change('UPDATE pages SET compiled_truth = replace(compiled_truth, $1, $2) WHERE slug = $3', [one, '<REDACTED:aws_access_key>', slug]);
        const added = at('00:10', `deploy with ${given}`);
        const { hash, entry } = await confirmed();
        const ids = [added, old, M2].map(([role, timestamp, text]) => archiveMessageId({ role, timestamp, text }));
        expect(ids).toEqual([ids[0]!, ...entry.ids!]);
        await setLedger(hash, { ...entry, pending: { ...entry, slug: slug + renamed, ids, messages: 3, requests: [], partial_commit: true, incomplete: true } });
        expect((await runArchive([added, old, M2])).errors).toEqual([]);
        const { body } = await only();
        expect(body).toContain('deploy with <REDACTED:aws_access_key>');
        expect(body).toContain(added[2]);
        expect(body).not.toContain(first);
      }, 180_000);

      test('(u) when the reader now reads the message without its wrapper and names its old id as filtered', async () => {
        const wrapped = at('00:00', `[note] deploy with ${first}`);
        expect((await runArchive([wrapped, M2])).errors).toEqual([]);
        const [one] = await hide((await only()).slug);
        const [role, timestamp, text] = wrapped;
        const filtered = [archiveMessageId({ role, timestamp, text })];
        expect((await runArchive([at('00:00', `deploy with ${first}`), M2, M3], { filtered })).errors).toEqual([]);
        const { body } = await only();
        for (const kept of [`deploy with ${one}`, M3[2]]) expect(body).toContain(kept);
        expect(body).not.toContain('[note]');
      }, 180_000);

      test('(v) when a message found later reads like the hidden one and another stored message is gone as a copy', async () => {
        const [hidden, copy] = [at('00:30', `deploy with ${first}`), at('00:50', 'restart it')];
        expect((await runArchive([hidden, copy, M2])).errors).toEqual([]);
        const { slug } = await only();
        const [one] = await hide(slug);
        await change('UPDATE pages SET compiled_truth = replace(compiled_truth, $1, $2) WHERE slug = $3', [one!, '<REDACTED:aws_access_key>', slug]);
        const [role, timestamp, text] = copy;
        const found = at('00:10', `deploy with ${given}`);
        expect((await runArchive([found, hidden, at('00:40', copy[2]), M2], { filtered: [archiveMessageId({ role, timestamp, text })] })).errors).toEqual([]);
        const { body } = await only();
        for (const kept of ['deploy with <REDACTED:aws_access_key>', found[2]]) expect(body).toContain(kept);
        expect(body).not.toContain(first);
      }, 180_000);
    });
  });
}
