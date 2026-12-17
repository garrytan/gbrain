import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  enableEpisodes,
  episodeStatus,
  purgeEpisodes,
  queryEpisodes,
  stopEpisodes,
} from '../src/core/episodes/service.ts';
import { syncEpisodes } from '../src/core/episodes/sync.ts';
import type { EpisodeEvent, EpisodeInput, EpisodePolicy, EpisodeQuery } from '../src/core/episodes/types.ts';
import type { EpisodeCompactItem, EpisodeItem } from '../src/core/episodes/projection-types.ts';
import {
  PERSISTENCE_IPC_READ_EXTENSIONS,
  isPersistenceIpcOperation,
  persistenceSocketPathForConfig,
  requestPersistenceCapabilities,
  startPersistenceIpcServer,
  type PersistenceIpcBinding,
} from '../src/core/persistence/ipc.ts';
import { createPersistenceIpcProvider } from '../src/core/persistence/provider.ts';
import { maybeDelegateLocalOperation } from '../src/core/persistence/local-client.ts';
import { heldLockFor } from '../src/core/pglite-lock.ts';
import { isCliSocketRequest, type CliSocketRequest } from '../src/core/cli-socket/protocol.ts';
import { executeCliSocketRequest } from '../src/core/cli-socket/execute.ts';
import { cliSocketIdentity } from '../src/core/cli-socket/identity.ts';
import { withEnv } from './helpers/with-env.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

interface QueryPayload {
  contract_version: number;
  untrusted: true;
  format: 'compact' | 'full';
  eligibility: 'all' | 'eligible';
  items: Array<EpisodeItem & Partial<EpisodeCompactItem>>;
  disputes: Array<EpisodeItem & Partial<EpisodeCompactItem>>;
  excluded_counts: Record<string, number>;
  cursor: string | null;
  total: number;
  partial: boolean;
  gaps: Record<string, number>;
  coverage: { version: number; observed: number; expires_at: string | null; synthetic_as_of: string | null; mode: string; retained_events_limit?: number; retained_events_reached?: boolean; complete?: boolean };
}

const dirs: string[] = [];
const bindings: PersistenceIpcBinding[] = [];
let sharedHome: string;
let sharedDbPath: string;
let sharedEngine: PGLiteEngine;

function tempDir(prefix = 'gb-ep-loop-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

beforeAll(async () => {
  sharedHome = mkdtempSync(join(tmpdir(), 'gb-ep-loop-db-'));
  sharedDbPath = join(sharedHome, '.gbrain', 'brain.pglite');
  sharedEngine = new PGLiteEngine();
  await sharedEngine.connect({ database_path: sharedDbPath });
  await sharedEngine.initSchema();
});

beforeEach(async () => {
  await resetPgliteState(sharedEngine);
});

afterEach(async () => {
  for (const b of bindings.splice(0)) {
    try { await b.close(); } catch { /* ignore */ }
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { force: true, recursive: true });
  }
});

afterAll(async () => {
  await sharedEngine.disconnect();
  rmSync(sharedHome, { force: true, recursive: true });
});

const SCOPE = { source_id: 'build', tenant: 'lab', project: 'demo', room: 'dev' } as const;
const FUTURE_EXPIRY = '2030-06-01T00:00:00Z';
const PAST_EXPIRY = '2024-01-01T00:00:00Z';
const SHA_1 = '1'.repeat(40);
const SHA_2 = '2'.repeat(40);
const SHA_3 = '3'.repeat(40);
const SHA_4 = '4'.repeat(40);

const LOOP_DICTIONARY = [
  'queue',
  'routing',
  'cache',
  'temp-queue-drain',
  'region-failover-route',
  'retry-loop',
  'batch-backoff',
  'ttl-sweep',
  'queue-runner',
  'ci-runner',
  'router',
  'drain-timeout',
  'drain-bypass',
  'cond-pglite-and-pg',
  'ce-empty-batch',
  'queue-drain-test',
  'backoff-test-2',
  'reason-prod-latency-spike',
  'reason-memory-pressure',
  'metric-regression',
  'job-row',
];

function liveTs(offsetSec: number): string {
  return new Date(Date.now() + offsetSec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

async function openFreshBrain(): Promise<{
  home: string;
  dbPath: string;
  engine: PGLiteEngine;
  authorFile: string;
  verifierFile: string;
  verifier2File: string;
  policy: EpisodePolicy;
}> {
  const home = tempDir();
  const dbPath = sharedDbPath;
  const engine = sharedEngine;
  await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('build', 'build') ON CONFLICT (id) DO NOTHING");
  await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('build-other', 'build-other') ON CONFLICT (id) DO NOTHING");

  const authorFile = join(home, 'author.jsonl');
  const verifierFile = join(home, 'verifier.jsonl');
  const verifier2File = join(home, 'verifier2.jsonl');
  writeFileSync(authorFile, '', { mode: 0o600 });
  writeFileSync(verifierFile, '', { mode: 0o600 });
  writeFileSync(verifier2File, '', { mode: 0o600 });

  const inputs: EpisodeInput[] = [
    { id: 'author', origin: 'portable', producer: 'ship-worker', principal: 'p1', path: authorFile },
    { id: 'verifier', origin: 'portable', producer: 'ci-verifier', principal: 'p2', verifier: true, path: verifierFile },
    { id: 'verifier2', origin: 'portable', producer: 'ops-verifier', principal: 'p3', verifier: true, path: verifier2File },
  ];
  const policy: EpisodePolicy = {
    ...SCOPE,
    dictionary: LOOP_DICTIONARY,
    readers: [],
    inputs,
  };
  return { home, dbPath, engine, authorFile, verifierFile, verifier2File, policy };
}

function makeEvent(
  overrides: Partial<EpisodeEvent> & Pick<EpisodeEvent, 'event_id' | 'kind'>,
): EpisodeEvent {
  return {
    schema_version: 'engineering-event/v1',
    ...SCOPE,
    producer_stream: 'author',
    seq: 1,
    occurred_at: liveTs(5),
    status: 'passed',
    provenance: 'observed',
    run_id: 'r1',
    worker_id: 'w1',
    cited_event_ids: [],
    unknown_fields: [],
    ...overrides,
  };
}

function appendEvents(file: string, events: EpisodeEvent[]): void {
  appendFileSync(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });
}

async function enrollAndFence(engine: PGLiteEngine, policy: EpisodePolicy): Promise<void> {
  await enableEpisodes(engine, policy);
  // First sync per input establishes live fence on each empty stream
  for (let i = 0; i < policy.inputs.length; i++) {
    await syncEpisodes(engine, policy.source_id, policy.project);
  }
}

async function drainAll(engine: PGLiteEngine, sourceId: string, project: string, inputCount = 3): Promise<{ inserted: number; duplicate: number }> {
  let inserted = 0;
  let duplicate = 0;
  for (let i = 0; i < inputCount; i++) {
    const res = await syncEpisodes(engine, sourceId, project);
    inserted += (res as { inserted?: number }).inserted ?? 0;
    duplicate += (res as { duplicate?: number }).duplicate ?? 0;
  }
  return { inserted, duplicate };
}

describe('Engineering episodes Option 1 contract, post-ship revert, abstention, retention, historical cutoff, and dual-socket parity', () => {
  test('positive verified ship capture-once idempotency + compact <=1000-token pre-/autoplan retrieval + full drill-down', async () => {
    const { home, engine, authorFile, verifierFile, policy } = await openFreshBrain();
    await withEnv({ GBRAIN_HOME: home }, async () => {
      await enrollAndFence(engine, policy);

      const failEv = makeEvent({
        event_id: 'e1',
        kind: 'tool_call',
        seq: 1,
        occurred_at: liveTs(10),
        status: 'failed',
        tool: 'queue-runner',
        domain: 'queue',
        subject: 'temp-queue-drain',
        error_code: 'drain-timeout',
        args: { count: 500, timeout_ms: 1000 },
        result: { exit_code: 1, ok: false },
      });
      const fixEv = makeEvent({
        event_id: 'e2',
        kind: 'correction',
        seq: 2,
        occurred_at: liveTs(20),
        status: 'passed',
        tool: 'queue-runner',
        domain: 'queue',
        subject: 'temp-queue-drain',
        target_id: 'e1',
        before_commit: SHA_1,
        after_commit: SHA_2,
        test_id: 'queue-drain-test',
        pr_number: 42,
        task_verified_ok: true,
        applicability: 'cond-pglite-and-pg',
        valid_until: FUTURE_EXPIRY,
        counterexample: 'ce-empty-batch',
        cited_event_ids: ['e1'],
        args: { count: 64, timeout_ms: 5000, retries: 2 },
        result: { ok: true, passed: 64 },
      });
      const verifEv = makeEvent({
        event_id: 'e3',
        kind: 'verification',
        producer_stream: 'verifier',
        seq: 1,
        occurred_at: liveTs(30),
        status: 'passed',
        tool: 'ci-runner',
        domain: 'queue',
        subject: 'temp-queue-drain',
        target_id: 'e2',
        verdict: 'supports',
        test_id: 'queue-drain-test',
        worker_id: 'w2',
        cited_event_ids: ['e2'],
      });

      appendEvents(authorFile, [failEv, fixEv]);
      appendEvents(verifierFile, [verifEv]);

      const first = await drainAll(engine, 'build', 'demo');
      expect(first.inserted).toBe(3);
      expect(first.duplicate).toBe(0);

      // Re-append exact same events (simulating duplicate hook/retry) -> idempotent capture-once!
      appendEvents(authorFile, [failEv, fixEv]);
      appendEvents(verifierFile, [verifEv]);
      const second = await drainAll(engine, 'build', 'demo');
      expect(second.inserted).toBe(0);
      expect(second.duplicate).toBe(3);

      // Pre-/autoplan compact retrieval with --eligibility eligible + multi-word tokenized --term + --domain
      const eligible = await queryEpisodes(engine, {
        view: 'search',
        source_id: 'build',
        project: 'demo',
        domain: 'queue',
        term: 'temp queue drain',
        eligibility: 'eligible',
      }) as unknown as QueryPayload;

      expect(eligible.format).toBe('compact');
      expect(eligible.eligibility).toBe('eligible');
      expect(eligible.untrusted).toBe(true);
      expect(eligible.coverage.mode).toBe('enabled');
      expect(eligible.disputes).toEqual([]);
      expect(eligible.items.map((i) => i.event_id)).toEqual(['e2']);

      const row = eligible.items[0]!;
      expect(row).toMatchObject({
        event_id: 'e2',
        kind: 'correction',
        status: 'passed',
        domain: 'queue',
        subject: 'temp-queue-drain',
        tool: 'queue-runner',
        verification_state: 'verified_independent',
        evidence_eligibility: 'eligible',
        applicability: 'cond-pglite-and-pg',
        applicability_status: 'applicable',
        counterexample: 'ce-empty-batch',
        after_commit: SHA_2,
        test_id: 'queue-drain-test',
        pr_number: 42,
        disputed: false,
        dispute_citations: [],
        cited_event_ids: ['e1'],
      });
      // Compact rows strip verbose payload fields like args/result
      expect((row as unknown as Record<string, unknown>).args).toBeUndefined();
      expect((row as unknown as Record<string, unknown>).result).toBeUndefined();

      // Tokenized multi-word search also matches args/result keys and numeric/bool values
      const argSearch = await queryEpisodes(engine, {
        view: 'search',
        source_id: 'build',
        project: 'demo',
        term: 'timeout ms 5000',
      }) as unknown as QueryPayload;
      expect(argSearch.items.map((i) => i.event_id)).toEqual(['e2']);

      // Mid-word non-token substring must still abstain
      const midWord = await queryEpisodes(engine, {
        view: 'search',
        source_id: 'build',
        project: 'demo',
        term: 'rai',
      }) as unknown as QueryPayload;
      expect(midWord.items).toEqual([]);

      // Full drill-down on view=event returns full payload by default
      const drillDown = await queryEpisodes(engine, {
        view: 'event',
        source_id: 'build',
        project: 'demo',
        event: 'e2',
      }) as unknown as QueryPayload;
      expect(drillDown.format).toBe('full');
      expect(drillDown.items[0]!.args).toEqual({ count: 64, timeout_ms: 5000, retries: 2 });
      expect(drillDown.items[0]!.result).toEqual({ ok: true, passed: 64 });
      expect(drillDown.items[0]!.verified_by).toMatchObject([{ event_id: 'e3', independent: true, principal: 'p2', worker_id: 'w2', verdict: 'supports' }]);
    });
  });

  test('compact 8-row default page stays <= 1,000 tokens (~<= 4,000 bytes) with format=full opt-in', async () => {
    const { home, engine, authorFile, policy } = await openFreshBrain();
    await withEnv({ GBRAIN_HOME: home }, async () => {
      await enrollAndFence(engine, policy);

      const batch: EpisodeEvent[] = [];
      for (let i = 1; i <= 12; i++) {
        batch.push(
          makeEvent({
            event_id: `e${i}`,
            kind: 'correction',
            seq: i,
            occurred_at: liveTs(10 + i),
            status: 'passed',
            tool: 'queue-runner',
            domain: 'queue',
            subject: 'job-row',
            args: { count: i, retries: 2, timeout_ms: 5000, parallel: true, limit: 64 },
            result: { ok: true, passed: i * 10, exit_code: 0, assertions: 12 },
          }),
        );
      }
      appendEvents(authorFile, batch);
      await drainAll(engine, 'build', 'demo');

      const page = await queryEpisodes(engine, {
        view: 'timeline',
        source_id: 'build',
        project: 'demo',
      }) as unknown as QueryPayload;
      expect(page.format).toBe('compact');
      expect(page.items).toHaveLength(8);
      expect(page.total).toBe(12);
      expect(page.cursor).toBeTruthy();

      const compactBytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
      // 8-row compact payload must stay well under 4,000 bytes (~1,000 tokens)
      expect(compactBytes).toBeLessThanOrEqual(4000);

      const fullPage = await queryEpisodes(engine, {
        view: 'timeline',
        source_id: 'build',
        project: 'demo',
        format: 'full',
      }) as unknown as QueryPayload;
      expect(fullPage.format).toBe('full');
      expect(fullPage.items).toHaveLength(8);
      expect(fullPage.items[0]!.args).toBeDefined();
      expect(Buffer.byteLength(JSON.stringify(fullPage), 'utf8')).toBeGreaterThan(compactBytes);
    });
  });

  test('failed, discarded, task_verified_ok=false, self-reported, and expired fixes cannot be promoted to eligible', async () => {
    const { home, engine, authorFile, verifierFile, policy } = await openFreshBrain();
    await withEnv({ GBRAIN_HOME: home }, async () => {
      await enrollAndFence(engine, policy);

      appendEvents(authorFile, [
        makeEvent({ event_id: 'e1', kind: 'correction', seq: 1, occurred_at: liveTs(10), status: 'failed', domain: 'queue', subject: 'retry-loop', after_commit: SHA_1 }),
        makeEvent({ event_id: 'e2', kind: 'correction', seq: 2, occurred_at: liveTs(12), status: 'discarded', domain: 'queue', subject: 'retry-loop', after_commit: SHA_1 }),
        makeEvent({ event_id: 'e3', kind: 'correction', seq: 3, occurred_at: liveTs(14), status: 'passed', task_verified_ok: false, domain: 'queue', subject: 'retry-loop', after_commit: SHA_1 }),
        makeEvent({ event_id: 'e4', kind: 'correction', seq: 4, occurred_at: liveTs(16), status: 'passed', domain: 'queue', subject: 'retry-loop', after_commit: SHA_1 }),
        // Self-verification emitted by author stream (not verifier: true, same principal/worker)
        makeEvent({ event_id: 'e5', kind: 'verification', seq: 5, occurred_at: liveTs(17), status: 'passed', target_id: 'e4', verdict: 'supports', domain: 'queue', subject: 'retry-loop', after_commit: SHA_1 }),
        makeEvent({ event_id: 'e6', kind: 'correction', seq: 6, occurred_at: liveTs(18), status: 'passed', domain: 'queue', subject: 'retry-loop', after_commit: SHA_2, valid_until: PAST_EXPIRY }),
      ]);
      // Even with an independent verifier emitting artifact-bound supports for failed/discarded/task_verified_ok=false, they MUST NOT promote!
      appendEvents(verifierFile, [
        makeEvent({ event_id: 'v1', kind: 'verification', producer_stream: 'verifier', seq: 1, occurred_at: liveTs(11), status: 'passed', target_id: 'e1', verdict: 'supports', worker_id: 'w2', domain: 'queue', subject: 'retry-loop', after_commit: SHA_1 }),
        makeEvent({ event_id: 'v2', kind: 'verification', producer_stream: 'verifier', seq: 2, occurred_at: liveTs(13), status: 'passed', target_id: 'e2', verdict: 'supports', worker_id: 'w2', domain: 'queue', subject: 'retry-loop', after_commit: SHA_1 }),
        makeEvent({ event_id: 'v3', kind: 'verification', producer_stream: 'verifier', seq: 3, occurred_at: liveTs(15), status: 'passed', target_id: 'e3', verdict: 'supports', worker_id: 'w2', domain: 'queue', subject: 'retry-loop', after_commit: SHA_1 }),
        makeEvent({ event_id: 'v6', kind: 'verification', producer_stream: 'verifier', seq: 4, occurred_at: liveTs(19), status: 'passed', target_id: 'e6', verdict: 'supports', worker_id: 'w2', domain: 'queue', subject: 'retry-loop', after_commit: SHA_2 }),
      ]);
      await drainAll(engine, 'build', 'demo');

      const eligible = await queryEpisodes(engine, {
        view: 'search',
        source_id: 'build',
        project: 'demo',
        domain: 'queue',
        term: 'retry-loop',
        eligibility: 'eligible',
      }) as unknown as QueryPayload;
      expect(eligible.items).toEqual([]);
      expect(eligible.disputes).toEqual([]);
      expect(eligible.excluded_counts.failed).toBe(3);
      expect(eligible.excluded_counts.unverified).toBeGreaterThanOrEqual(1);
      expect(eligible.excluded_counts.expired).toBe(1);

      for (const id of ['e1', 'e2', 'e3']) {
        const ev = await queryEpisodes(engine, { view: 'event', source_id: 'build', project: 'demo', event: id }) as unknown as QueryPayload;
        expect(ev.items[0]!.verification_state).not.toBe('verified_independent');
        expect(ev.items[0]!.evidence_eligibility).toBe('failed');
      }

      const selfEv = await queryEpisodes(engine, { view: 'event', source_id: 'build', project: 'demo', event: 'e4' }) as unknown as QueryPayload;
      expect(selfEv.items[0]!.verification_state).toBe('reported');
      expect(selfEv.items[0]!.evidence_eligibility).toBe('unverified');

      const expEv = await queryEpisodes(engine, { view: 'event', source_id: 'build', project: 'demo', event: 'e6' }) as unknown as QueryPayload;
      expect(expEv.items[0]!.verification_state).toBe('verified_independent');
      expect(expEv.items[0]!.applicability_status).toBe('expired');
      expect(expEv.items[0]!.evidence_eligibility).toBe('expired');
    });
  });

  test('post-ship revert lifecycle removes previously verified fix from active eligible plans while preserving historical audit & reversal reason', async () => {
    const { home, engine, authorFile, verifierFile, verifier2File, policy } = await openFreshBrain();
    await withEnv({ GBRAIN_HOME: home }, async () => {
      await enrollAndFence(engine, policy);

      // Phase 1: Ship and independently verify two fixes
      appendEvents(authorFile, [
        makeEvent({
          event_id: 'e1',
          kind: 'correction',
          seq: 1,
          occurred_at: liveTs(10),
          status: 'passed',
          domain: 'queue',
          subject: 'temp-queue-drain',
          after_commit: SHA_1,
          test_id: 'queue-drain-test',
          valid_until: FUTURE_EXPIRY,
        }),
        makeEvent({
          event_id: 'e2',
          kind: 'correction',
          seq: 2,
          occurred_at: liveTs(12),
          status: 'passed',
          domain: 'queue',
          subject: 'batch-backoff',
          after_commit: SHA_2,
          test_id: 'backoff-test-2',
          valid_until: FUTURE_EXPIRY,
        }),
      ]);
      appendEvents(verifierFile, [
        makeEvent({
          event_id: 'v1',
          kind: 'verification',
          producer_stream: 'verifier',
          seq: 1,
          occurred_at: liveTs(11),
          status: 'passed',
          domain: 'queue',
          subject: 'temp-queue-drain',
          target_id: 'e1',
          verdict: 'supports',
          after_commit: SHA_1,
          test_id: 'queue-drain-test',
          worker_id: 'w2',
        }),
        makeEvent({
          event_id: 'v2',
          kind: 'verification',
          producer_stream: 'verifier',
          seq: 2,
          occurred_at: liveTs(13),
          status: 'passed',
          domain: 'queue',
          subject: 'batch-backoff',
          target_id: 'e2',
          verdict: 'supports',
          after_commit: SHA_2,
          test_id: 'backoff-test-2',
          worker_id: 'w2',
        }),
      ]);
      await drainAll(engine, 'build', 'demo');

      // Confirm BOTH are actively eligible pre-revert
      const beforeRevert = await queryEpisodes(engine, {
        view: 'search',
        source_id: 'build',
        project: 'demo',
        domain: 'queue',
        eligibility: 'eligible',
      }) as unknown as QueryPayload;
      expect(beforeRevert.items.map((i) => i.event_id).sort()).toEqual(['e1', 'e2']);

      // Phase 2: Post-ship reverts land
      // Way 1: independent verification verdict=contradicts + status=reverted
      appendEvents(verifier2File, [
        makeEvent({
          event_id: 'rv1',
          kind: 'verification',
          producer_stream: 'verifier2',
          seq: 1,
          occurred_at: liveTs(20),
          status: 'reverted',
          domain: 'queue',
          subject: 'temp-queue-drain',
          target_id: 'e1',
          verdict: 'contradicts',
          reason: 'reason-prod-latency-spike',
          after_commit: SHA_3,
          cited_event_ids: ['e1'],
          worker_id: 'w3',
        }),
      ]);
      // Way 2: correction status=reverted targeting e2
      appendEvents(authorFile, [
        makeEvent({
          event_id: 'rv2',
          kind: 'correction',
          seq: 3,
          occurred_at: liveTs(22),
          status: 'reverted',
          domain: 'queue',
          subject: 'batch-backoff',
          target_id: 'e2',
          reason: 'reason-memory-pressure',
          after_commit: SHA_4,
          cited_event_ids: ['e2'],
        }),
      ]);
      await drainAll(engine, 'build', 'demo');

      // Active pre-/autoplan query MUST now abstain (neither reverted ship influences future plans as an established success)
      const afterRevert = await queryEpisodes(engine, {
        view: 'search',
        source_id: 'build',
        project: 'demo',
        domain: 'queue',
        eligibility: 'eligible',
      }) as unknown as QueryPayload;
      expect(afterRevert.items).toEqual([]);
      expect(afterRevert.disputes).toEqual([]);
      expect(afterRevert.excluded_counts.reverted).toBeGreaterThanOrEqual(2);

      // Historical audit / dispute lookup preserves original observations AND reversal provenance/reasons intact!
      const hist1 = await queryEpisodes(engine, { view: 'event', source_id: 'build', project: 'demo', event: 'e1' }) as unknown as QueryPayload;
      expect(hist1.items[0]).toMatchObject({
        event_id: 'e1',
        status: 'passed',
        reverted: true,
        reverted_by_event_ids: ['rv1'],
        reversal_reasons: ['reason-prod-latency-spike'],
        evidence_eligibility: 'reverted',
        disputed: true,
      });
      expect(hist1.items[0]!.dispute_citations).toEqual(expect.arrayContaining(['e1', 'v1', 'rv1']));
      expect(hist1.items[0]!.verification_state).not.toBe('verified_independent');

      const hist2 = await queryEpisodes(engine, { view: 'event', source_id: 'build', project: 'demo', event: 'e2' }) as unknown as QueryPayload;
      expect(hist2.items[0]).toMatchObject({
        event_id: 'e2',
        status: 'passed',
        reverted: true,
        reverted_by_event_ids: ['rv2'],
        reversal_reasons: ['reason-memory-pressure'],
        evidence_eligibility: 'reverted',
      });
    });
  });

  test('deleted-subject abstention: deleted temp-queue-drain abstains without leaking unrelated region-failover-route distractor', async () => {
    const { home, engine, authorFile, verifierFile, policy } = await openFreshBrain();
    await withEnv({ GBRAIN_HOME: home }, async () => {
      await enrollAndFence(engine, policy);

      // Seed ONLY the unrelated routing distractor that shares lexical token "drain"
      appendEvents(authorFile, [
        makeEvent({
          event_id: 'e1',
          kind: 'correction',
          seq: 1,
          occurred_at: liveTs(10),
          status: 'passed',
          tool: 'router',
          domain: 'routing',
          subject: 'region-failover-route',
          reason: 'drain-bypass',
          after_commit: SHA_1,
          valid_until: FUTURE_EXPIRY,
        }),
      ]);
      appendEvents(verifierFile, [
        makeEvent({
          event_id: 'v1',
          kind: 'verification',
          producer_stream: 'verifier',
          seq: 1,
          occurred_at: liveTs(12),
          status: 'passed',
          tool: 'ci-runner',
          domain: 'routing',
          subject: 'region-failover-route',
          target_id: 'e1',
          verdict: 'supports',
          after_commit: SHA_1,
          worker_id: 'w2',
        }),
      ]);
      await drainAll(engine, 'build', 'demo');

      const targetedQueries: EpisodeQuery[] = [
        { view: 'search', source_id: 'build', project: 'demo', term: 'temp-queue-drain', eligibility: 'eligible' },
        { view: 'search', source_id: 'build', project: 'demo', term: 'queue drain', eligibility: 'eligible' },
        { view: 'search', source_id: 'build', project: 'demo', domain: 'queue', term: 'drain', eligibility: 'eligible' },
        { view: 'search', source_id: 'build', project: 'demo', subject: 'temp-queue-drain', eligibility: 'eligible' },
      ];
      for (const q of targetedQueries) {
        const res = await queryEpisodes(engine, q) as unknown as QueryPayload;
        expect(res.items).toEqual([]);
        expect(res.disputes).toEqual([]);
      }

      // Broad unconstrained --term drain returns region-failover-route with explicit inline domain/subject/tool
      const broad = await queryEpisodes(engine, {
        view: 'search',
        source_id: 'build',
        project: 'demo',
        term: 'drain',
        eligibility: 'eligible',
      }) as unknown as QueryPayload;
      expect(broad.items).toHaveLength(1);
      expect(broad.items[0]).toMatchObject({
        event_id: 'e1',
        domain: 'routing',
        subject: 'region-failover-route',
        tool: 'router',
      });
    });
  });

  test('negative controls: conflicting evidence surfaces in disputes, revoked/purged/wrong-scope/irrelevant/disabled fail closed', async () => {
    const { home, engine, authorFile, verifierFile, verifier2File, policy } = await openFreshBrain();
    await withEnv({ GBRAIN_HOME: home }, async () => {
      // 1. Default-off (absent): status=absent, sync and query fail closed
      expect(await episodeStatus(engine, { source_id: 'build', project: 'demo' })).toMatchObject({ mode: 'absent' });
      await expect(syncEpisodes(engine, 'build', 'demo')).rejects.toMatchObject({ code: 'episodes_unavailable' });
      await expect(queryEpisodes(engine, { view: 'timeline', source_id: 'build', project: 'demo' })).rejects.toMatchObject({ code: 'episodes_unavailable' });

      // Enroll two distinct partitions to prove cross-scope isolation
      await enrollAndFence(engine, policy);
      const otherFile = join(home, 'other.jsonl');
      writeFileSync(otherFile, '', { mode: 0o600 });
      await enrollAndFence(engine, {
        source_id: 'build-other',
        tenant: 'lab',
        project: 'other',
        room: 'dev',
        dictionary: LOOP_DICTIONARY,
        readers: [],
        inputs: [{ id: 'other-in', origin: 'portable', producer: 'ship', principal: 'p9', path: otherFile }],
      });

      // 2. Conflicting non-revert verification excludes from eligible items AND surfaces in disputes
      appendEvents(authorFile, [
        makeEvent({
          event_id: 'e1',
          kind: 'correction',
          seq: 1,
          occurred_at: liveTs(10),
          status: 'passed',
          domain: 'cache',
          subject: 'ttl-sweep',
          after_commit: SHA_1,
          valid_until: FUTURE_EXPIRY,
        }),
      ]);
      appendEvents(verifierFile, [
        makeEvent({
          event_id: 'v1',
          kind: 'verification',
          producer_stream: 'verifier',
          seq: 1,
          occurred_at: liveTs(12),
          status: 'passed',
          domain: 'cache',
          subject: 'ttl-sweep',
          target_id: 'e1',
          verdict: 'supports',
          after_commit: SHA_1,
          worker_id: 'w2',
        }),
      ]);
      appendEvents(verifier2File, [
        makeEvent({
          event_id: 'v2',
          kind: 'verification',
          producer_stream: 'verifier2',
          seq: 1,
          occurred_at: liveTs(14),
          status: 'failed',
          domain: 'cache',
          subject: 'ttl-sweep',
          target_id: 'e1',
          verdict: 'contradicts',
          reason: 'metric-regression',
          after_commit: SHA_1,
          worker_id: 'w3',
        }),
      ]);
      await drainAll(engine, 'build', 'demo');

      const disputedRes = await queryEpisodes(engine, {
        view: 'search',
        source_id: 'build',
        project: 'demo',
        domain: 'cache',
        term: 'ttl-sweep',
        eligibility: 'eligible',
      }) as unknown as QueryPayload;
      expect(disputedRes.items).toEqual([]);
      const disputedFix = disputedRes.disputes.find((d) => d.event_id === 'e1');
      expect(disputedFix).toMatchObject({
        event_id: 'e1',
        disputed: true,
        evidence_eligibility: 'disputed',
      });
      expect(disputedFix!.dispute_citations).toEqual(expect.arrayContaining(['e1', 'v1', 'v2']));
      expect(disputedRes.excluded_counts.disputed).toBeGreaterThanOrEqual(1);

      // 3. Wrong scope: other enrolled partition sees zero rows; mismatched project fails closed
      const wrongScope = await queryEpisodes(engine, {
        view: 'search',
        source_id: 'build-other',
        project: 'other',
        term: 'ttl-sweep',
        eligibility: 'all',
      }) as unknown as QueryPayload;
      expect(wrongScope.items).toEqual([]);
      await expect(
        queryEpisodes(engine, { view: 'timeline', source_id: 'build', project: 'wrong-project' }),
      ).rejects.toMatchObject({ code: 'episodes_unavailable' });

      // 4. Irrelevant topic returns empty cleanly
      const irrelevant = await queryEpisodes(engine, {
        view: 'search',
        source_id: 'build',
        project: 'demo',
        term: 'nonexistent-topic',
        eligibility: 'eligible',
      }) as unknown as QueryPayload;
      expect(irrelevant.items).toEqual([]);
      expect(irrelevant.disputes).toEqual([]);

      // 5. Disabled partition stops sync (episodes_disabled) and surfaces coverage.mode="disabled" on read
      await stopEpisodes(engine, { source_id: 'build', project: 'demo' }, 'disabled');
      await expect(syncEpisodes(engine, 'build', 'demo')).rejects.toMatchObject({ code: 'episodes_disabled' });
      const disabledQuery = await queryEpisodes(engine, {
        view: 'timeline',
        source_id: 'build',
        project: 'demo',
      }) as unknown as QueryPayload;
      expect(disabledQuery.coverage.mode).toBe('disabled');

      // 6. Revoked partition fails closed on query (episodes_unavailable)
      await stopEpisodes(engine, { source_id: 'build', project: 'demo' }, 'revoked');
      await expect(
        queryEpisodes(engine, { view: 'timeline', source_id: 'build', project: 'demo' }),
      ).rejects.toMatchObject({ code: 'episodes_unavailable' });

      // 7. Purged partition fails closed and returns status mode="absent"
      const preview = await purgeEpisodes(engine, { source_id: 'build', project: 'demo' }, 'preview');
      const purged = await purgeEpisodes(engine, { source_id: 'build', project: 'demo' }, preview.token!);
      expect(purged.purged).toBe(true);
      expect(await episodeStatus(engine, { source_id: 'build', project: 'demo' })).toMatchObject({ mode: 'absent' });
      await expect(
        queryEpisodes(engine, { view: 'timeline', source_id: 'build', project: 'demo' }),
      ).rejects.toMatchObject({ code: 'episodes_unavailable' });
    });
  });

  test('warm dual-socket parity: PGLite persistence IPC and Postgres cli-socket execute episode_query cleanly', async () => {
    const { home, dbPath, engine, authorFile, verifierFile, policy } = await openFreshBrain();
    await withEnv({ GBRAIN_HOME: home }, async () => {
      await enrollAndFence(engine, policy);
      appendEvents(authorFile, [
        makeEvent({
          event_id: 'e1',
          kind: 'correction',
          seq: 1,
          occurred_at: liveTs(10),
          status: 'passed',
          domain: 'queue',
          subject: 'temp-queue-drain',
          after_commit: SHA_1,
          valid_until: FUTURE_EXPIRY,
        }),
      ]);
      appendEvents(verifierFile, [
        makeEvent({
          event_id: 'v1',
          kind: 'verification',
          producer_stream: 'verifier',
          seq: 1,
          occurred_at: liveTs(12),
          status: 'passed',
          domain: 'queue',
          subject: 'temp-queue-drain',
          target_id: 'e1',
          verdict: 'supports',
          after_commit: SHA_1,
          worker_id: 'w2',
        }),
      ]);
      await drainAll(engine, 'build', 'demo');

      const queryParams = {
        source_id: 'build',
        project: 'demo',
        view: 'search',
        domain: 'queue',
        term: 'temp-queue-drain',
        eligibility: 'eligible',
      };
      const direct = await queryEpisodes(engine, {
        view: 'search',
        source_id: 'build',
        project: 'demo',
        domain: 'queue',
        term: 'temp-queue-drain',
        eligibility: 'eligible',
      }) as unknown as QueryPayload;
      expect(direct.items.map((i) => i.event_id)).toEqual(['e1']);

      // A. PGLite persistence IPC: capability gating + PRE_G8 preservation + warm round-trip parity
      expect(PERSISTENCE_IPC_READ_EXTENSIONS).toContain('episode_query');
      expect(isPersistenceIpcOperation('episode_query')).toBe(true);

      const cfg = { engine: 'pglite' as const, database_path: dbPath };
      const sockPath = persistenceSocketPathForConfig(cfg);
      expect(sockPath).toBeTruthy();

      const provider = await createPersistenceIpcProvider(engine, cfg);
      const binding = await startPersistenceIpcServer(sockPath!, provider);
      expect(binding).not.toBeNull();
      bindings.push(binding!);

      const caps = await requestPersistenceCapabilities(sockPath!);
      expect(caps.read_extensions).toContain('episode_query');
      expect(caps.operations).not.toContain('episode_query');

      // Mark this resident engine's lock holder as 'serve' so maybeDelegateLocalOperation routes over the warm socket
      const lockPath = heldLockFor(dbPath)!.lockPath!;
      writeFileSync(lockPath, JSON.stringify({ ...JSON.parse(readFileSync(lockPath, 'utf8')), subcommand: 'serve' }));

      const samples: number[] = [];
      let lastResult: QueryPayload | undefined;
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        const delegated = await maybeDelegateLocalOperation('episode_query', queryParams, cfg, { brain: 'host', cwd: home });
        samples.push(performance.now() - t0);
        expect(delegated.handled).toBe(true);
        if (delegated.handled) lastResult = delegated.result as QueryPayload;
      }
      expect(lastResult!.items).toEqual(direct.items);
      expect(lastResult!.disputes).toEqual(direct.disputes);
      expect(lastResult!.format).toBe('compact');
      samples.sort((a, b) => a - b);
      // Warm PGLite IPC p50 well within interactive budget
      expect(samples[Math.floor(samples.length / 2)]!).toBeLessThan(200);

      // B. Postgres cli-socket protocol & execute path: accepts episode_query and runs with remote=false
      const identity = cliSocketIdentity({
        config: { engine: 'postgres', database_url: 'postgresql://example.invalid/demo' },
        brainId: 'host',
        configDir: join(home, '.gbrain'),
        configFile: join(home, '.gbrain', 'config.json'),
        version: '0.0.0-test',
        env: {},
      });
      const sockReq: CliSocketRequest = {
        v: 1,
        identity,
        command: 'episodes',
        routing: { cwd: home, source_env: null },
        cli: { quiet: false, timeout_ms: 10_000 },
        kind: 'op',
        op: 'episode_query',
        params: queryParams,
      };
      expect(isCliSocketRequest(sockReq)).toBe(true);

      const { frame, settled } = await executeCliSocketRequest(engine, sockReq);
      await settled;
      expect(frame.kind).toBe('result');
      if (frame.kind === 'result') {
        const sockResult = frame.result as QueryPayload;
        expect(sockResult.items).toEqual(direct.items);
        expect(sockResult.disputes).toEqual(direct.disputes);
        expect(sockResult.format).toBe('compact');
      }
    });
  });

  test('retention vs completeness: exceeding retained_events surfaces explicit incompleteness signal and supports configurable >50k cap', async () => {
    const { home, engine, authorFile, policy } = await openFreshBrain();
    await withEnv({ GBRAIN_HOME: home }, async () => {
      // Configure a tight retained_events cap (3) to test boundary cleanly without slow 50k inserts
      const boundedPolicy: EpisodePolicy = { ...policy, retained_events: 3 };
      await enrollAndFence(engine, boundedPolicy);

      // Ingest 3 events (at cap, zero overflow): query must report complete=true, partial=false
      appendEvents(authorFile, [
        makeEvent({ event_id: 'e1', kind: 'correction', seq: 1, occurred_at: liveTs(5), status: 'passed', domain: 'queue', subject: 'job-row' }),
        makeEvent({ event_id: 'e2', kind: 'correction', seq: 2, occurred_at: liveTs(6), status: 'passed', domain: 'queue', subject: 'job-row' }),
        makeEvent({ event_id: 'e3', kind: 'correction', seq: 3, occurred_at: liveTs(7), status: 'passed', domain: 'queue', subject: 'job-row' }),
      ]);
      const atCap = await drainAll(engine, 'build', 'demo');
      expect(atCap.inserted).toBe(3);

      const qBeforeOverflow = await queryEpisodes(engine, {
        view: 'timeline',
        source_id: 'build',
        project: 'demo',
      }) as unknown as QueryPayload;
      expect(qBeforeOverflow.total).toBe(3);
      expect(qBeforeOverflow.partial).toBe(false);
      expect(qBeforeOverflow.gaps.retained_events_limit).toBeUndefined();
      expect(qBeforeOverflow.coverage.retained_events_limit).toBe(3);
      expect(qBeforeOverflow.coverage.retained_events_reached).toBe(true);
      expect(qBeforeOverflow.coverage.complete).toBe(true);

      // Append a 4th event exceeding retained_events=3: sync refuses with episodes_limit (no silent drop!)
      appendEvents(authorFile, [
        makeEvent({ event_id: 'e4', kind: 'correction', seq: 4, occurred_at: liveTs(8), status: 'passed', domain: 'queue', subject: 'job-row' }),
      ]);
      const overflowSync = await syncEpisodes(engine, 'build', 'demo');
      expect((overflowSync as { code?: string }).code).toBe('episodes_limit');

      // Querying after overflow CANNOT silently appear complete: must surface partial=true, gaps.retained_events_limit, coverage.complete=false!
      const qAfterOverflow = await queryEpisodes(engine, {
        view: 'timeline',
        source_id: 'build',
        project: 'demo',
      }) as unknown as QueryPayload;
      expect(qAfterOverflow.total).toBe(3);
      expect(qAfterOverflow.partial).toBe(true);
      expect(qAfterOverflow.gaps.retained_events_limit).toBeGreaterThanOrEqual(1);
      expect(qAfterOverflow.coverage.retained_events_limit).toBe(3);
      expect(qAfterOverflow.coverage.retained_events_reached).toBe(true);
      expect(qAfterOverflow.coverage.complete).toBe(false);

      // Also verify configurable >50k partition cap (e.g. 100,000 for single-partition 100k runs) is accepted and stored
      const otherFile = join(home, 'large-cap.jsonl');
      writeFileSync(otherFile, '', { mode: 0o600 });
      await enrollAndFence(engine, {
        source_id: 'build-other',
        tenant: 'lab',
        project: 'large',
        room: 'dev',
        dictionary: LOOP_DICTIONARY,
        readers: [],
        retained_events: 100000,
        inputs: [{ id: 'large-in', origin: 'portable', producer: 'ship', principal: 'p9', path: otherFile }],
      });
      const qLarge = await queryEpisodes(engine, {
        view: 'timeline',
        source_id: 'build-other',
        project: 'large',
      }) as unknown as QueryPayload;
      expect(qLarge.coverage.retained_events_limit).toBe(100000);
      expect(qLarge.coverage.retained_events_reached).toBe(false);
      expect(qLarge.coverage.complete).toBe(true);
    });
  });

  test('historical correctness: before/after reversal invariance at until=T1 across valid_until boundaries and present-day reversal', async () => {
    const { home, engine, authorFile, verifierFile, verifier2File, policy } = await openFreshBrain();
    await withEnv({ GBRAIN_HOME: home }, async () => {
      await enrollAndFence(engine, policy);

      // Timeline (all post-enrollment so live fence accepts them cleanly; use explicit fixed-offset UTC instants):
      // T0 (+2s): verified fix e1 with valid_until = T_exp (+60s)
      // T1_valid (+10s): historical cutoff while valid (T0 < T1_valid <= T_exp)
      // T_exp (+60s): valid_until expiration boundary
      // T1_expired (+90s): historical cutoff after valid_until expiry, before reversal (T_exp < T1_expired < T2)
      // T2 (+120s): post-ship reversal rv1
      // Present-day query (no until, or synthetic as-of >= T2)
      const baseMs = Date.now();
      const isoAt = (sec: number) => new Date(baseMs + sec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const T0 = isoAt(2);
      const T0v = isoAt(3);
      const T1_valid = isoAt(10);
      const T_exp = isoAt(60);
      const T1_expired = isoAt(90);
      const T2 = isoAt(120);

      appendEvents(authorFile, [
        makeEvent({
          event_id: 'e1',
          kind: 'correction',
          seq: 1,
          occurred_at: T0,
          status: 'passed',
          domain: 'queue',
          subject: 'temp-queue-drain',
          after_commit: SHA_1,
          test_id: 'queue-drain-test',
          valid_until: T_exp,
        }),
      ]);
      appendEvents(verifierFile, [
        makeEvent({
          event_id: 'v1',
          kind: 'verification',
          producer_stream: 'verifier',
          seq: 1,
          occurred_at: T0v,
          status: 'passed',
          domain: 'queue',
          subject: 'temp-queue-drain',
          target_id: 'e1',
          verdict: 'supports',
          after_commit: SHA_1,
          test_id: 'queue-drain-test',
          worker_id: 'w2',
        }),
      ]);
      await drainAll(engine, 'build', 'demo');

      const qValidParams: EpisodeQuery = {
        view: 'search',
        source_id: 'build',
        project: 'demo',
        domain: 'queue',
        term: 'temp-queue-drain',
        until: T1_valid,
        eligibility: 'eligible',
      };
      const qEventValidParams: EpisodeQuery = {
        view: 'event',
        source_id: 'build',
        project: 'demo',
        event: 'e1',
        until: T1_valid,
      };
      const qExpiredParams: EpisodeQuery = {
        view: 'event',
        source_id: 'build',
        project: 'demo',
        event: 'e1',
        until: T1_expired,
      };
      const qExpiredEligibleParams: EpisodeQuery = {
        view: 'search',
        source_id: 'build',
        project: 'demo',
        domain: 'queue',
        term: 'temp-queue-drain',
        until: T1_expired,
        eligibility: 'eligible',
      };

      // Capture exact historical snapshots BEFORE inserting the T2 reversal
      const beforeSearchValid = await queryEpisodes(engine, qValidParams) as unknown as QueryPayload;
      const beforeEventValid = await queryEpisodes(engine, qEventValidParams) as unknown as QueryPayload;
      const beforeEventExpired = await queryEpisodes(engine, qExpiredParams) as unknown as QueryPayload;
      const beforeSearchExpired = await queryEpisodes(engine, qExpiredEligibleParams) as unknown as QueryPayload;

      expect(beforeSearchValid.items.map((i) => i.event_id)).toEqual(['e1']);
      expect(beforeEventValid.items[0]).toMatchObject({
        event_id: 'e1',
        applicability_status: 'applicable',
        verification_state: 'verified_independent',
        evidence_eligibility: 'eligible',
        reverted: false,
      });
      // At T1_expired > T_exp (still before T2 reversal), valid_until has expired!
      expect(beforeEventExpired.items[0]).toMatchObject({
        event_id: 'e1',
        applicability_status: 'expired',
        verification_state: 'verified_independent',
        evidence_eligibility: 'expired',
        reverted: false,
      });
      expect(beforeSearchExpired.items).toEqual([]);
      expect(beforeSearchExpired.excluded_counts.expired).toBe(1);

      // Now insert the later post-ship reversal at T2 > T1_expired > T1_valid
      appendEvents(verifier2File, [
        makeEvent({
          event_id: 'rv1',
          kind: 'verification',
          producer_stream: 'verifier2',
          seq: 1,
          occurred_at: T2,
          status: 'reverted',
          domain: 'queue',
          subject: 'temp-queue-drain',
          target_id: 'e1',
          verdict: 'contradicts',
          reason: 'reason-prod-latency-spike',
          after_commit: SHA_3,
          cited_event_ids: ['e1'],
          worker_id: 'w3',
        }),
      ]);
      await drainAll(engine, 'build', 'demo');

      // Re-run the EXACT SAME historical queries AFTER T2 reversal: MUST BE IDENTICAL!
      const afterSearchValid = await queryEpisodes(engine, qValidParams) as unknown as QueryPayload;
      const afterEventValid = await queryEpisodes(engine, qEventValidParams) as unknown as QueryPayload;
      const afterEventExpired = await queryEpisodes(engine, qExpiredParams) as unknown as QueryPayload;
      const afterSearchExpired = await queryEpisodes(engine, qExpiredEligibleParams) as unknown as QueryPayload;

      expect({
        items: afterSearchValid.items,
        disputes: afterSearchValid.disputes,
        excluded_counts: afterSearchValid.excluded_counts,
        partial: afterSearchValid.partial,
        gaps: afterSearchValid.gaps,
      }).toEqual({
        items: beforeSearchValid.items,
        disputes: beforeSearchValid.disputes,
        excluded_counts: beforeSearchValid.excluded_counts,
        partial: beforeSearchValid.partial,
        gaps: beforeSearchValid.gaps,
      });
      expect(afterEventValid.items).toEqual(beforeEventValid.items);
      expect(afterEventExpired.items).toEqual(beforeEventExpired.items);
      expect(afterSearchExpired.items).toEqual(beforeSearchExpired.items);
      expect(afterSearchExpired.excluded_counts).toEqual(beforeSearchExpired.excluded_counts);

      // Present-day query (no until cutoff) MUST reflect the T2 reversal!
      const presentEligible = await queryEpisodes(engine, {
        view: 'search',
        source_id: 'build',
        project: 'demo',
        domain: 'queue',
        term: 'temp-queue-drain',
        eligibility: 'eligible',
      }) as unknown as QueryPayload;
      expect(presentEligible.items).toEqual([]);
      expect(presentEligible.excluded_counts.reverted).toBeGreaterThanOrEqual(1);

      const presentAudit = await queryEpisodes(engine, {
        view: 'event',
        source_id: 'build',
        project: 'demo',
        event: 'e1',
      }) as unknown as QueryPayload;
      expect(presentAudit.items[0]).toMatchObject({
        event_id: 'e1',
        status: 'passed',
        reverted: true,
        reverted_by_event_ids: ['rv1'],
        reversal_reasons: ['reason-prod-latency-spike'],
        evidence_eligibility: 'reverted',
      });
    });
  });
});
