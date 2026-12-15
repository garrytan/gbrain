/**
 * #11880: coordinator must not hold the global persistence_counters['brain'] row lock
 * across long database-only apply phases (such as managed_maintenance_conversation_facts).
 *
 * 1. Protects: concurrent write admissions (admitWrite / put_page) and cancelWriteRequest
 *    never block on persistence_counters['brain'] while a deferred-counter DB-only
 *    publication runs apply; lock order stays brain -> worktrees -> sources -> counters ->
 *    requests -> effects with publication_row_lock_statements_max === 1; file-backed
 *    publications with recovery keep early counter locking before publication_started.
 * 2. Fails when: publishMutation locks persistence_counters['brain'] before prepared.apply
 *    for managed_maintenance_conversation_facts (blocking concurrent admissions with
 *    database_contention on Postgres), or violates lock order / double-locks requests.
 * 3. Backends: PGLite in-memory and isolated Postgres when DATABASE_URL is set
 *    (registered in test/postgres-unit-arms.txt).
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { publishMutation, type PreparedMutation } from '../src/core/persistence/coordinator.ts';
import { admitWrite, claimNextWrite, getWriteRequestById, LOCK_COUNTERS_SQL } from '../src/core/persistence/journal.ts';
import { cancelWriteRequest } from '../src/core/persistence/control.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { submissionAuthority } from '../src/core/persistence/authority.ts';
import { maintenancePreflight } from '../src/core/persistence/prepared-maintenance.ts';
import { getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import {
  buildConversationPage,
  CONVERSATION_FACTS_INTENT,
  conversationGeneration,
  prepareConversationFactsPublication,
} from '../src/core/facts/conversation-publication.ts';
const CONVERSATION_FACTS_ANCHOR = '.maintenance/conversation-facts';
import { currentConversationVersionToken } from '../src/commands/extract-conversation-facts.ts';
import { installLockOrderTrace, lockOrderReport } from '../scripts/persistence/lock-order.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const CONV_SLUG = 'meetings/2026-10-01-lock-contention';
const CONV_BODY = [
  '---',
  'title: Lock Contention Sync',
  'type: conversation',
  'date: 2026-10-01',
  '---',
  '**Alice Example:** Please ship the quarterly budget by Friday.',
  '**Owner Example:** Confirmed, sending the budget summary on Friday morning.',
  '',
].join('\n');

async function seedConversationPage(brain: ManagedBrain): Promise<void> {
  await submitPageMutation(brain.ctx, {
    operation: 'put_page',
    params: { slug: CONV_SLUG, request_id: randomUUID(), content: CONV_BODY },
  });
  await disposePersistenceConsumer(brain.engine);
}

async function admitConversationFactsRequest(brain: ManagedBrain, factText: string) {
  const { engine, ctx } = brain;
  const page = (await engine.getPage(CONV_SLUG, { sourceId: 'default' }))!;
  const versionToken = await currentConversationVersionToken(engine, page);
  const maintAuth = (await maintenancePreflight(engine, 'default'))!;
  const generation = await conversationGeneration(engine, maintAuth, {
    slug: CONV_SLUG, page, versionToken, since: null, segmentLimit: 50,
  });
  const entry = await buildConversationPage(
    engine,
    ctx.config,
    { slug: CONV_SLUG, generation, attempt: 0, versionToken, since: null, segmentLimit: 50, scope: 'full' },
    [
      {
        fact: factText,
        kind: 'commitment',
        entity_slug: null,
        source: 'cli:extract-conversation-facts',
        source_session: ['cli', 'extract-conversation-facts', CONV_SLUG].join(':'),
        confidence: 0.9,
        notability: 'high',
        context: 'extracted in test',
        row_num: 1,
        source_markdown_slug: CONV_SLUG,
      },
      {
        fact: 'EXTRACTION_COMPLETE',
        kind: 'fact',
        entity_slug: null,
        source: 'cli:extract-conversation-facts:complete',
        source_session: ['cli', 'extract-conversation-facts', 'complete', CONV_SLUG, versionToken].join(':'),
        confidence: 1.0,
        notability: 'low',
        context: 'extracted in test',
        row_num: 2,
        source_markdown_slug: CONV_SLUG,
      },
    ],
    { newestEnd: null, visibility: 'private' },
  );
  const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', ['default']);
  const authority = await submissionAuthority(ctx, 'submit_job', 'default', source!.incarnation, CONVERSATION_FACTS_ANCHOR);
  const binding = await getWorktreeBinding(engine, 'default');
  const requestId = randomUUID();
  const intent = { kind: CONVERSATION_FACTS_INTENT, protocol: 1, pages: [entry] };
  const admitted = await admitWrite(engine, {
    principal: authority.principal,
    operation: 'submit_job',
    sourceId: 'default',
    sourceIncarnation: source!.incarnation,
    worktreeId: binding?.worktree_id ?? null,
    topologyGeneration: binding?.topology_generation,
    ownerEpoch: binding?.owner_epoch,
    slug: CONVERSATION_FACTS_ANCHOR,
    pageId: null,
    requestId,
    callerIntent: intent,
    intent,
    authority,
  });
  const claimed = await claimNextWrite(engine, localHostId());
  expect(claimed?.id).toBe(admitted.id);
  const prepared = await prepareConversationFactsPublication(engine, claimed!, ctx.config);
  return { claimed: claimed!, prepared, authority };
}

for (const backend of testBackends()) {
  describe(`#11880 coordinator deferred counter lock (${backend})`, () => {
    const openOpts = () => backend === 'postgres' ? { databaseUrl: requirePostgresTestDatabase() } : {};

    test('prepareConversationFactsPublication defers persistence_counters lock until after apply, with zero lock-order violations', () => managedBrain(async brain => {
      await seedConversationPage(brain);
      const { claimed, prepared } = await admitConversationFactsRequest(brain, 'Owner Example sends the budget summary Friday');

      const events: string[] = [];
      const origApply = prepared.apply;
      const instrumented: PreparedMutation = {
        ...prepared,
        apply: async (tx, preimage) => {
          events.push('apply:start');
          const out = await origApply(tx, preimage);
          events.push('apply:end');
          return out;
        },
      };

      const rawOrig = brain.engine.executeRaw.bind(brain.engine);
      const txOrig = brain.engine.transaction.bind(brain.engine);
      const traceEngine = new Proxy(brain.engine, {
        get(target, prop, receiver) {
          if (prop === 'transaction' || prop === 'transactionDirect') {
            return (fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) =>
              (prop === 'transaction' ? txOrig : target.transactionDirect.bind(target))(async tx => {
                const txRaw = tx.executeRaw.bind(tx);
                const txLockCounters = tx.lockPersistenceCounters.bind(tx);
                const txLockRequest = tx.lockWriteRequest.bind(tx);
                const txProxy = new Proxy(tx, {
                  get(t, p, r) {
                    if (p === 'lockPersistenceCounters') {
                      return (keys: string[]) => {
                        events.push('lock:counters');
                        return txLockCounters(keys);
                      };
                    }
                    if (p === 'lockWriteRequest') {
                      return (id: string) => {
                        events.push('lock:request');
                        return txLockRequest(id);
                      };
                    }
                    if (p === 'executeRaw') {
                      return (sql: string, params?: unknown[], o?: unknown) => {
                        if (sql.includes('FROM persistence_counters') && /FOR UPDATE/i.test(sql)) {
                          events.push('lock:counters');
                        }
                        if (sql.includes('persistence_requests') && (/FOR UPDATE/i.test(sql) || /publication_started=true/i.test(sql))) {
                          events.push('lock:request');
                        }
                        if (/INSERT INTO persistence_effects/i.test(sql)) {
                          events.push('write:effects');
                        }
                        return txRaw(sql, params, o as never);
                      };
                    }
                    return Reflect.get(t, p, r);
                  },
                });
                return fn(txProxy);
              }, opts as never);
          }
          if (prop === 'executeRaw') return rawOrig;
          return Reflect.get(target, prop, receiver);
        },
      });

      installLockOrderTrace();
      const beforeViolations = lockOrderReport().violations.length;
      const done = await publishMutation(traceEngine, claimed, instrumented, localHostId());
      expect(done.state).toBe('committed');
      expect((done.outcome as { committed?: number })?.committed).toBe(1);

      const lockIdx = events.indexOf('lock:counters');
      const reqLockIdx = events.indexOf('lock:request');
      const applyStartIdx = events.indexOf('apply:start');
      const applyEndIdx = events.indexOf('apply:end');
      expect(applyStartIdx).toBeGreaterThanOrEqual(0);
      expect(applyEndIdx).toBeGreaterThan(applyStartIdx);
      expect(lockIdx).toBeGreaterThan(applyEndIdx);
      expect(reqLockIdx).toBeGreaterThan(lockIdx);
      expect(events.filter(e => e === 'lock:request').length).toBe(1);

      const report = lockOrderReport();
      expect(report.violations.slice(beforeViolations)).toEqual([]);
      expect(report.publication_row_lock_statements_max).toBeLessThanOrEqual(1);

      const stored = await brain.engine.executeRaw<{ fact: string }>(
        `SELECT fact FROM facts WHERE source_id='default' AND source_markdown_slug=$1 AND expired_at IS NULL AND source LIKE 'cli:extract-conversation-facts%'`,
        [CONV_SLUG],
      );
      expect(stored.map(r => r.fact)).toContain('Owner Example sends the budget summary Friday');
    }, openOpts()), 60_000);

    if (backend === 'postgres') {
      test('Postgres: concurrent admitWrite succeeds immediately while conversation-facts apply is in flight', () => managedBrain(async brain => {
        await seedConversationPage(brain);
        const { claimed, prepared, authority } = await admitConversationFactsRequest(brain, 'Owner Example confirms Friday budget review');

        let enteredApply!: () => void;
        const inApply = new Promise<void>(resolve => { enteredApply = resolve; });
        let releaseApply!: () => void;
        const holdApply = new Promise<void>(resolve => { releaseApply = resolve; });

        const origApply = prepared.apply;
        const paused: PreparedMutation = {
          ...prepared,
          apply: async (tx, preimage) => {
            enteredApply();
            await holdApply;
            return origApply(tx, preimage);
          },
        };

        const pubPromise = publishMutation(brain.engine, claimed, paused, localHostId());
        await inApply;

        try {
          // 1. Direct NOWAIT lock probe on persistence_counters['brain'] from another pooled connection
          //    must succeed immediately (proves the global counter row is NOT held during apply).
          const probe = await brain.engine.transaction(async tx => {
            const rows = await tx.executeRaw<{ key: string }>(
              `SELECT key FROM persistence_counters WHERE key='brain' FOR UPDATE NOWAIT`,
            );
            return rows.map(r => r.key);
          });
          expect(probe).toEqual(['brain']);

          // 2. A real concurrent admitWrite for a separate page must succeed without database_contention.
          const [source] = await brain.engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', ['default']);
          const binding = await getWorktreeBinding(brain.engine, 'default');
          const concurrentReqId = randomUUID();
          const admitted = await admitWrite(brain.engine, {
            principal: authority.principal,
            operation: 'put_page',
            sourceId: 'default',
            sourceIncarnation: source!.incarnation,
            worktreeId: binding?.worktree_id ?? null,
            topologyGeneration: binding?.topology_generation,
            ownerEpoch: binding?.owner_epoch,
            slug: 'notes/concurrent-during-facts',
            pageId: null,
            requestId: concurrentReqId,
            callerIntent: { slug: 'notes/concurrent-during-facts', content: '---\ntitle: Concurrent\n---\n\nBody.\n' },
            intent: { slug: 'notes/concurrent-during-facts', content: '---\ntitle: Concurrent\n---\n\nBody.\n' },
            authority: await submissionAuthority(brain.ctx, 'put_page', 'default', source!.incarnation, 'notes/concurrent-during-facts'),
          });
          expect(admitted.state).toBe('queued');
          expect(admitted.request_id).toBe(concurrentReqId);
        } finally {
          releaseApply();
        }

        const done = await pubPromise;
        expect(done.state).toBe('committed');
      }, openOpts()), 60_000);

      test('Postgres: concurrent cancelWriteRequest during deferred apply completes without deadlock and rolls back apply cleanly', () => managedBrain(async brain => {
        await seedConversationPage(brain);
        const { claimed, prepared, authority } = await admitConversationFactsRequest(brain, 'Cancelled fact must never persist');

        let enteredApply!: () => void;
        const inApply = new Promise<void>(resolve => { enteredApply = resolve; });
        let releaseApply!: () => void;
        const holdApply = new Promise<void>(resolve => { releaseApply = resolve; });

        const origApply = prepared.apply;
        const paused: PreparedMutation = {
          ...prepared,
          apply: async (tx, preimage) => {
            const out = await origApply(tx, preimage);
            enteredApply();
            await holdApply;
            return out;
          },
        };

        const pubPromise = publishMutation(brain.engine, claimed, paused, localHostId());
        await inApply;

        try {
          const cancelled = await Promise.race([
            cancelWriteRequest(brain.engine, authority.principal, claimed.request_id),
            Bun.sleep(2_000).then(() => ({ state: 'blocked_on_counter_lock' as const })),
          ]);
          expect(cancelled?.state).toBe('cancelled');
        } finally {
          releaseApply();
        }

        const after = await pubPromise;
        expect(after.state).toBe('cancelled');
        const persisted = await getWriteRequestById(brain.engine, claimed.id);
        expect(persisted?.state).toBe('cancelled');
        const facts = await brain.engine.executeRaw<{ fact: string }>(
          `SELECT fact FROM facts WHERE source_id='default' AND source_markdown_slug=$1 AND fact=$2`,
          [CONV_SLUG, 'Cancelled fact must never persist'],
        );
        expect(facts).toEqual([]);
      }, openOpts()), 60_000);
    }
  });
}
