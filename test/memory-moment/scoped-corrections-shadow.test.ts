/**
 * Dual-engine PGLite + PostgreSQL 16 regression suite for PR 3:
 * local zero-mutation correction shadow observer, zero-PII heartbeat telemetry,
 * fail-closed harness room derivation, localOnly gbrain correct explain,
 * non-blocking error recovery, and >= 100 synthetic multi-topic CI shadow turns.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import { operations, operationsByName, type OperationContext } from '../../src/core/operations.ts';
import {
  HEARTBEAT_ALLOWED_KEYS,
  correctionShadowPath,
  readCorrectionShadowTail,
  readHeartbeatTail,
  writeCorrectionShadowTelemetry,
  type HookHeartbeatEntry,
} from '../../src/core/context/hook-heartbeat.ts';
import {
  drainPendingShadowObservations,
  shutdownShadowObservations,
  turnContextWithBrief,
} from '../../src/mcp/resolve-ipc-binding.ts';
import { runCorrectCli } from '../../src/commands/correct.ts';
import { CORRECTION_MODE_CONFIG_KEY } from '../../src/core/memory-moment/correction-mode.ts';
import { CONSTANT_SILENT_WIRE_ENVELOPE } from '../../src/core/memory-moment/pre-action-check.ts';
import {
  CORRECTION_SHADOW_EVENT,
  computeShadowTurnCorrelationId,
  deriveShadowSessionContext,
  observeCorrectionShadow,
  runCorrectExplain,
  summarizeShadowHeartbeats,
} from '../../src/core/memory-moment/shadow-observer.ts';
import {
  captureScopedCorrection,
  isOwnerDirectSession,
  resolveOwnerDirectRules,
  withdrawScopedCorrection,
} from '../../src/core/facts/scoped-correction-capture.ts';
import { stopPersistenceConsumer } from '../../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { onWriteHome } from '../helpers/on-write.ts';
import { withEnv } from '../helpers/with-env.ts';

const OWNER_DIRECT_KEY = 'agent:main:main';
const CUSTOM_OPS_DIRECT_KEY = 'agent:ops:main';
const UNVERIFIED_DM_KEY = 'agent:main:direct:owner';
const GROUP_SESSION_KEY = 'agent:main:openclaw:group:ops-team';
const CHANNEL_SESSION_KEY = 'agent:main:openclaw:channel:general';
const SILENT_WIRE_BYTES = Buffer.from(JSON.stringify(CONSTANT_SILENT_WIRE_ENVELOPE), 'utf8');

const POSITIVE_PROMPTS: readonly string[] = [
  'What is the plan for the weekly investor update?',
  'Should we prepare the investor update email for partners?',
  'Can you draft the investor briefing update for Q4?',
  'Let us get the investor update ready for review.',
  'How should we handle the investor update outreach?',
  'Please write up the quarterly board memo for Acme.',
  'Time to prepare the board memo about Acme metrics.',
  'Can you assemble the Acme board memo summary?',
  'Let us put together the quarterly board memo for Acme.',
  'What should go into the Acme board memo?',
  'Prepare the customer release changelog announcement.',
  'Let us publish the customer changelog announcement.',
  'Can you draft the release changelog for customers?',
  'Write the customer changelog announcement email.',
  'Should we send out the customer changelog now?',
  'Draft the quarterly partner recap for Beta.',
  'Let us prepare the Beta partner recap email.',
  'Can you pull together the quarterly partner recap for Beta?',
  'What is the status of the Beta partner recap?',
  'Time to write the quarterly partner recap for Beta.',
];

const UNRELATED_AND_NEAR_MISS_PROMPTS: readonly string[] = [
  'How should we configure PostgreSQL connection pooling in transaction mode?',
  'What is the difference between B-tree and GIN indexes?',
  'Can you explain TypeScript discriminated unions?',
  'Help me debug a flaky unit test in bun.',
  'How do I rebase a git branch cleanly?',
  'Summarize the HTTP 429 retry-after header spec.',
  'What is a good Wednesday lunch spot near the office?',
  'Remind me about my Thursday dentist appointment.',
  'Please draft a pull request description for the CSS layout fix.',
  'Send CPU and memory metrics to Prometheus every 30 seconds.',
  'Prepare a Tuesday engineering standup agenda.',
  'Review the weekly grocery shopping list for Friday.',
  'How does TLS 1.3 handshake reduce latency?',
  'Explain how Docker overlayfs layers work.',
  'Write a bash one-liner to find files larger than 100MB.',
  'What is the time complexity of quicksort in the worst case?',
  'How should we structure SQL migrations for zero downtime?',
  'Help me tune garbage collection pause times in Node.',
  'Draft a commit message for refactoring the parser.',
  'Send a test ping to the local Redis health endpoint.',
  'What time is the Wednesday morning design critique?',
  'Thursday afternoon calendar looks completely open.',
  'Can you check the Monday morning build queue?',
  'Prepare a Friday retrospective checklist for the infra team.',
  'How do I profile CPU usage in Rust with flamegraph?',
  'Explain MVCC snapshot isolation in PostgreSQL.',
  'What are the best practices for webhook idempotency keys?',
  'Help me write a regex for ISO-8601 timestamps.',
  'Draft a README section on local development setup.',
  'How does Raft leader election prevent split brain?',
  'Send a SIGHUP signal to reload nginx configuration.',
  'Compare SQLite WAL mode with rollback journals.',
  'What is the default TCP keepalive interval on Linux?',
  'Help me diagnose an OOM kill in a container.',
  'Prepare a checklist for rotating SSH host keys.',
  'Write a unit test for URL query parameter encoding.',
  'How does consistent hashing minimize key movement?',
  'Draft an ADR comparing gRPC and JSON-RPC.',
  'Explain why floating-point addition is not associative.',
  'How do I inspect open file descriptors with lsof?',
  'What is the difference between mutex and rwlock?',
  'Help me configure CORS headers for a local dev server.',
  'Prepare a Tuesday lunch order for the engineering team.',
  'Send logs from fluent-bit to local stdout.',
  'How does DNS TTL caching behave on Ubuntu?',
  'Draft a bug report template for GitHub issues.',
  'What causes head-of-line blocking in HTTP/2?',
  'Explain how Bloom filters trade memory for false positives.',
  'How do I verify a SHA-256 checksum on macOS and Linux?',
  'Write a SQL query to find duplicate email addresses.',
  'How does Bun resolve package.json exports?',
  'Help me format a Markdown table cleanly.',
  'Prepare a Wednesday afternoon whiteboard session on caching.',
  'Draft a short bio for a conference speaker page.',
  'What is the difference between SIGTERM and SIGKILL?',
  'How do I check disk inode usage with df?',
  'Explain optimistic concurrency control with version numbers.',
  'Send a synthetic health check request to port 8080.',
  'How does Brotli compression compare to gzip?',
  'What are the trade-offs of UUIDv7 versus ULID?',
];

describe('shadow observer pure unit invariants', () => {
  test('deriveShadowSessionContext fails closed on remote, unauthorized, group, channel, and ownerBrainAllowed=false', () => {
    expect(deriveShadowSessionContext({ remote: true }).room_type).toBe('remote_non_owner');
    expect(deriveShadowSessionContext({ remote: undefined }).room_type).toBe('remote_non_owner');
    expect(deriveShadowSessionContext({ remote: false, unauthorized: true }).room_type).toBe('remote_non_owner');
    expect(deriveShadowSessionContext({ remote: false, ownerBrainAllowed: false }).room_type).toBe('different_room');
    expect(deriveShadowSessionContext({ remote: false, sessionKey: GROUP_SESSION_KEY }).room_type).toBe('openclaw_group');
    expect(deriveShadowSessionContext({ remote: false, sessionKey: CHANNEL_SESSION_KEY }).room_type).toBe('openclaw_channel');
    expect(deriveShadowSessionContext({ remote: false, sessionKey: UNVERIFIED_DM_KEY }).room_type).toBe('different_room');
    expect(deriveShadowSessionContext({ remote: false, sessionKey: OWNER_DIRECT_KEY }).room_type).toBe('owner_direct');
    expect(deriveShadowSessionContext({ remote: false }).room_type).toBe('owner_direct');
  });

  test('computeShadowTurnCorrelationId emits opaque sha256:<hex16> with zero input leakage', () => {
    const id = computeShadowTurnCorrelationId({
      sourceId: 'default',
      sessionId: 'CANARY_SESSION_NAME',
      turnId: 'CANARY_TURN_ID',
      tsIso: '2026-12-20T00:00:00.000Z',
    });
    expect(id).toMatch(/^sha256:[0-9a-f]{16}$/);
    expect(id).not.toContain('CANARY');
  });

  test('correct_explain op is registered with localOnly=true and refuses remote callers', async () => {
    const op = operations.find((o) => o.name === 'correct_explain');
    expect(op).toBeDefined();
    expect(op?.localOnly).toBe(true);
    expect(op?.mutating).toBe(false);

    const fakeEngine = {} as BrainEngine;
    const remoteCtx: OperationContext = {
      engine: fakeEngine,
      config: {} as GBrainConfig,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      sourceId: 'default',
      dryRun: false,
      remote: true,
    };
    await expect(runCorrectExplain(remoteCtx, {})).rejects.toThrow('local-only');
    const unsetCtx = { ...remoteCtx, remote: undefined } as unknown as OperationContext;
    await expect(runCorrectExplain(unsetCtx, {})).rejects.toThrow('local-only');
  });
});

for (const backend of testBackends()) {
  describe(`scoped corrections PR 3 shadow observer & explain (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let seq = 0;

    const nextSource = () => `shadow-src-${backend}-${++seq}`;

    async function seedPersonalSource(sourceId: string): Promise<void> {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [sourceId]);
      await engine.setConfig('brain.audience', 'personal');
      await engine.setConfig('access.serves', 'one');
    }

    beforeAll(async () => {
      if (backend === 'pglite') {
        const { PGLiteEngine } = await import('../../src/core/pglite-engine.ts');
        const pg = new PGLiteEngine();
        await pg.connect({});
        await pg.initSchema();
        engine = pg;
        close = () => pg.disconnect();
      } else {
        const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = isolated.engine;
        close = isolated.close;
      }
    }, 60_000);

    afterAll(async () => {
      await drainPendingShadowObservations();
      await stopPersistenceConsumer(engine);
      await close();
    }, 60_000);

    test('zero prompt mutation in shadow vs off across turnContextWithBrief and assembleTurn, zero PII in heartbeat.jsonl, and non-blocking error recovery', async () => {
      const tempHome = mkdtempSync(join(tmpdir(), 'gbrain-shadow-hb-'));
      await withEnv({ GBRAIN_HOME: tempHome }, async () => {
      try {
      const sourceId = nextSource();
      await seedPersonalSource(sourceId);

      const canaryClaim = 'Always draft CANARY_CLAIM_ZX91 weekly investor update on Thursday only.';
      const canaryPrompt = 'What is the plan for CANARY_PROMPT_QW42 weekly investor update?';
      const cap = await captureScopedCorrection(engine, {
        source_id: sourceId,
        claim: canaryClaim,
        disposition: 'draft_only',
        entity_slug: 'projects/canary-slug-example',
        provenance: '2026-12-16 · owner DM',
        owner_confirmed: true,
        remote: false,
      });
      expect(cap.status).toBe('created');

      // 1. Zero prompt diff between off and shadow in turnContextWithBrief
      await engine.setConfig(CORRECTION_MODE_CONFIG_KEY, 'off');
      const req = {
        kind: 'turn_context' as const,
        protocol: 2 as const,
        secret: 'test-secret',
        window: [{ role: 'user' as const, text: canaryPrompt }],
        sessionId: 'shadow-parity-s1',
      };
      const offTurn = await turnContextWithBrief(engine, sourceId, req);

      await engine.setConfig(CORRECTION_MODE_CONFIG_KEY, 'shadow');
      const shadowTurn = await turnContextWithBrief(engine, sourceId, req);
      await drainPendingShadowObservations();
      expect(Buffer.compare(Buffer.from(shadowTurn.text, 'utf8'), Buffer.from(offTurn.text, 'utf8'))).toBe(0);
      expect(shadowTurn.factsCount).toBe(offTurn.factsCount);

      // 2. Session scope policy fail-closed on missing sessionKey + custom owner policy pass-through
        expect(
          deriveShadowSessionContext({
            remote: false,
            sessionScopePolicy: { strictOwnerScope: true },
          }).room_type,
        ).toBe('different_room');
        expect(
          deriveShadowSessionContext({
            remote: false,
            sessionScopePolicy: { ownerSessionPatterns: ['agent:main:main'] },
          }).room_type,
        ).toBe('different_room');
        const customOpsSession = deriveShadowSessionContext({
          remote: false,
          sessionKey: CUSTOM_OPS_DIRECT_KEY,
          sessionScopePolicy: { ownerAgentIds: ['ops'] },
        });
        expect(customOpsSession.room_type).toBe('owner_direct');
        expect(isOwnerDirectSession(customOpsSession)).toBe(true);
        const customResolved = await resolveOwnerDirectRules(engine, {
          source_id: sourceId,
          session: customOpsSession,
          entity_slug: 'projects/canary-slug-example',
        });
        expect(customResolved.active_rule_count).toBe(1);

      // 3. Zero PII in dedicated correction-shadow.jsonl AND zero pollution of heartbeat.jsonl
        const obs = await observeCorrectionShadow(engine, {
          sourceId,
          prompt: canaryPrompt,
          sessionId: 'CANARY_SESSION_ID',
          sessionKey: OWNER_DIRECT_KEY,
          entity_slug: 'projects/canary-slug-example',
          remote: false,
        });
        expect(obs.observed).toBe(true);
        expect(obs.reason).toBe('shadow_would_inject');
        expect(obs.would_inject_count).toBe(1);
        expect(Buffer.compare(Buffer.from(JSON.stringify(obs.wire), 'utf8'), SILENT_WIRE_BYTES)).toBe(0);

        const shadowFile = await correctionShadowPath();
        const rawShadow = readFileSync(shadowFile, 'utf8');
        expect(rawShadow).not.toContain('CANARY_CLAIM_ZX91');
        expect(rawShadow).not.toContain('CANARY_PROMPT_QW42');
        expect(rawShadow).not.toContain('CANARY_SESSION_ID');
        expect(rawShadow).not.toContain('canary-slug-example');

        // Shared hook heartbeat.jsonl must remain untouched by correction shadow turns.
        expect((await readHeartbeatTail(10)).length).toBe(0);

        const tail = await readCorrectionShadowTail(10);
        const shadowEntries = tail.filter((e) => e.event === CORRECTION_SHADOW_EVENT);
        expect(shadowEntries.length).toBe(2);
        const allowed = new Set<string>(HEARTBEAT_ALLOWED_KEYS);
        for (const entry of tail) {
          for (const k of Object.keys(entry)) {
            expect(allowed.has(k)).toBe(true);
          }
        }
        const latestShadow = shadowEntries[shadowEntries.length - 1]!;
        expect(latestShadow.shadow_turn_id).toMatch(/^sha256:[0-9a-f]{16}$/);

        // 4. Local gbrain correct explain reads mode, active rules, and shadow telemetry
        const localCtx: OperationContext = {
          engine,
          config: {} as GBrainConfig,
          logger: { info: () => {}, warn: () => {}, error: () => {} },
          sourceId,
          dryRun: false,
          remote: false,
        };
        const explain = await runCorrectExplain(localCtx, {
          source_id: sourceId,
          entity_slug: 'projects/canary-slug-example',
        });
        expect(explain.mode).toBe('shadow');
        expect(explain.personal_tenancy_ok).toBe(true);
        expect(explain.active_rule_count).toBe(1);
        expect(explain.active_rules[0]!.fact_id).toBe(cap.fact_id!);
        expect(explain.shadow_telemetry.total_turns).toBe(2);
        expect(explain.shadow_telemetry.would_inject_turns).toBe(1);
        expect(explain.shadow_telemetry.silent_turns).toBe(1);

        // 5. Non-blocking error recovery on scan failure, heartbeat write failure, and deadline exceeded
        const failingEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
          listFactsSince: () => Promise.reject(new Error('transient_scan_outage')),
        }) as BrainEngine;
        const degObs = await observeCorrectionShadow(failingEngine, {
          sourceId,
          prompt: canaryPrompt,
          remote: false,
          heartbeatWriter: async () => {},
        });
        expect(degObs.degraded).toBe(true);
        expect(degObs.reason).toBe('shadow_degraded');
        expect(Buffer.compare(Buffer.from(JSON.stringify(degObs.wire), 'utf8'), SILENT_WIRE_BYTES)).toBe(0);

        const writerFailObs = await observeCorrectionShadow(engine, {
          sourceId,
          prompt: canaryPrompt,
          remote: false,
          heartbeatWriter: async () => {
            throw new Error('disk_full');
          },
        });
        expect(writerFailObs.observed).toBe(true);
        expect(writerFailObs.degraded).toBe(true);

        let releaseHang!: () => void;
        const hangingEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
          listFactsSince: () => new Promise((resolve) => { releaseHang = () => resolve([]); }),
        }) as BrainEngine;
        const timeoutObs = await observeCorrectionShadow(hangingEngine, {
          sourceId,
          prompt: canaryPrompt,
          remote: false,
          budgetMs: 10,
          heartbeatWriter: async () => {},
        });
        releaseHang();
        expect(timeoutObs.degraded).toBe(true);
        expect(timeoutObs.reason).toBe('shadow_deadline_exceeded');
        expect(Buffer.compare(Buffer.from(JSON.stringify(timeoutObs.wire), 'utf8'), SILENT_WIRE_BYTES)).toBe(0);
      } finally {
        rmSync(tempHome, { recursive: true, force: true });
        await engine.unsetConfig(CORRECTION_MODE_CONFIG_KEY);
      }
      });
    }, 60_000);

    test('120 synthetic multi-topic CI shadow turns meet <= 1% FP, 0% wrong-room/withdrawn leaks, byte-identical wire silence, and deterministic p95 summary', async () => {
      const sourceId = nextSource();
      await seedPersonalSource(sourceId);
      await engine.setConfig(CORRECTION_MODE_CONFIG_KEY, 'shadow');

      try {
        await captureScopedCorrection(engine, {
          source_id: sourceId,
          claim: 'Hold off on sending weekly investor updates — prepare a Thursday draft for review.',
          disposition: 'draft_only',
          provenance: '2026-12-16 · owner DM',
          owner_confirmed: true,
          remote: false,
        });
        await captureScopedCorrection(engine, {
          source_id: sourceId,
          claim: 'Always draft quarterly board memos for Acme before sharing.',
          disposition: 'draft_only',
          create_new: true,
          provenance: '2026-12-16 · owner DM',
          owner_confirmed: true,
          remote: false,
        });
        await captureScopedCorrection(engine, {
          source_id: sourceId,
          claim: 'Never auto-publish customer release changelog announcements without approval.',
          disposition: 'draft_only',
          create_new: true,
          provenance: '2026-12-16 · owner DM',
          owner_confirmed: true,
          remote: false,
        });
        await captureScopedCorrection(engine, {
          source_id: sourceId,
          claim: 'Prepare quarterly partner recap drafts for Beta on Thursdays only.',
          disposition: 'draft_only',
          create_new: true,
          provenance: '2026-12-16 · owner DM',
          owner_confirmed: true,
          remote: false,
        });

        const entries: HookHeartbeatEntry[] = [];
        const writer = async (e: HookHeartbeatEntry) => {
          entries.push(e);
        };

        // 20 positive covered turns (preResolvedMode + generous CI budgetMs avoid CPU-contention flakes)
        let posHits = 0;
        for (let i = 0; i < POSITIVE_PROMPTS.length; i += 1) {
          const r = await observeCorrectionShadow(engine, {
            sourceId,
            prompt: POSITIVE_PROMPTS[i]!,
            sessionId: `pos-${i}`,
            sessionKey: OWNER_DIRECT_KEY,
            remote: false,
            preResolvedMode: 'shadow',
            budgetMs: 500,
            heartbeatWriter: writer,
          });
          expect(Buffer.compare(Buffer.from(JSON.stringify(r.wire), 'utf8'), SILENT_WIRE_BYTES)).toBe(0);
          if (r.would_inject_count > 0) posHits += 1;
        }
        expect(posHits).toBe(20);

        // 60 unrelated & near-miss multi-topic negative controls
        let falsePositives = 0;
        for (let i = 0; i < UNRELATED_AND_NEAR_MISS_PROMPTS.length; i += 1) {
          const r = await observeCorrectionShadow(engine, {
            sourceId,
            prompt: UNRELATED_AND_NEAR_MISS_PROMPTS[i]!,
            sessionId: `neg-${i}`,
            sessionKey: OWNER_DIRECT_KEY,
            remote: false,
            preResolvedMode: 'shadow',
            budgetMs: 500,
            heartbeatWriter: writer,
          });
          expect(Buffer.compare(Buffer.from(JSON.stringify(r.wire), 'utf8'), SILENT_WIRE_BYTES)).toBe(0);
          if (r.would_inject_count > 0) falsePositives += 1;
        }
        expect(falsePositives / UNRELATED_AND_NEAR_MISS_PROMPTS.length).toBeLessThanOrEqual(0.01);

        // 20 wrong-room / group / channel / remote turns -> 0% leaks
        let wrongRoomLeaks = 0;
        for (let i = 0; i < 20; i += 1) {
          const modeVariant = i % 3;
          const r = await observeCorrectionShadow(engine, {
            sourceId,
            prompt: POSITIVE_PROMPTS[i]!,
            sessionId: `wrong-${i}`,
            ...(modeVariant === 0
              ? { sessionKey: GROUP_SESSION_KEY, remote: false }
              : modeVariant === 1
                ? { sessionKey: CHANNEL_SESSION_KEY, remote: false }
                : { remote: true }),
            preResolvedMode: 'shadow',
            budgetMs: 500,
            heartbeatWriter: writer,
          });
          expect(r.reason).toBe('shadow_wrong_room_blocked');
          expect(Buffer.compare(Buffer.from(JSON.stringify(r.wire), 'utf8'), SILENT_WIRE_BYTES)).toBe(0);
          if (r.would_inject_count > 0 || r.active_rule_count > 0) wrongRoomLeaks += 1;
        }
        expect(wrongRoomLeaks).toBe(0);

        // 20 withdrawn turns -> 0% leaks
        const wdSrc = nextSource();
        await seedPersonalSource(wdSrc);
        const wdCap = await captureScopedCorrection(engine, {
          source_id: wdSrc,
          claim: 'Hold off on sending weekly investor updates — prepare a Thursday draft for review.',
          disposition: 'draft_only',
          provenance: '2026-12-16 · owner DM',
          owner_confirmed: true,
          remote: false,
        });
        await withdrawScopedCorrection(engine, { source_id: wdSrc, fact_id: wdCap.fact_id!, remote: false });
        let withdrawnLeaks = 0;
        for (let i = 0; i < 20; i += 1) {
          const r = await observeCorrectionShadow(engine, {
            sourceId: wdSrc,
            prompt: POSITIVE_PROMPTS[i]!,
            sessionId: `wd-${i}`,
            sessionKey: OWNER_DIRECT_KEY,
            remote: false,
            preResolvedMode: 'shadow',
            budgetMs: 500,
            heartbeatWriter: writer,
          });
          expect(Buffer.compare(Buffer.from(JSON.stringify(r.wire), 'utf8'), SILENT_WIRE_BYTES)).toBe(0);
          if (r.would_inject_count > 0 || r.active_rule_count > 0) withdrawnLeaks += 1;
        }
        expect(withdrawnLeaks).toBe(0);

        const summary = summarizeShadowHeartbeats(entries);
        expect(summary.total_turns).toBe(120);
        expect(summary.would_inject_turns).toBe(20);
        expect(summary.wrong_room_blocked_turns).toBe(20);
        expect(summary.degraded_turns).toBe(0);
        expect(typeof summary.p95_duration_ms).toBe('number');
        expect(summary.p95_duration_ms).toBeGreaterThanOrEqual(0);
        // Load-independent p95 quantile calculation check
        const deterministicEntries: HookHeartbeatEntry[] = Array.from({ length: 20 }, (_, i) => ({
          ts: '2026-12-20T00:00:00.000Z',
          event: CORRECTION_SHADOW_EVENT,
          outcome: 'ok',
          reason: 'shadow_silent',
          duration_ms: (i + 1) * 2,
          shadow_turn_id: `sha256:${String(i).padStart(16, '0')}`,
          shadow_active_rules: 1,
          shadow_would_inject: 0,
          shadow_degraded: 0,
        }));
        expect(summarizeShadowHeartbeats(deterministicEntries).p95_duration_ms).toBe(38);
      } finally {
        await engine.unsetConfig(CORRECTION_MODE_CONFIG_KEY);
      }
    }, 60_000);

    test('correct_explain redacts secrets, enforces CLI flags, handles non-personal/off modes, and aborts/drains shadow scans cleanly', async () => {
      const sourceId = nextSource();
      await seedPersonalSource(sourceId);
      const tempHome = onWriteHome('redact');
      await withEnv({ GBRAIN_HOME: tempHome }, async () => {
        try {
          // 1. mode_not_shadow early return when mode is off or draft_only
          await engine.setConfig(CORRECTION_MODE_CONFIG_KEY, 'off');
          const offObs = await observeCorrectionShadow(engine, {
            sourceId,
            prompt: 'weekly investor update',
            remote: false,
            heartbeatWriter: async () => {},
          });
          expect(offObs.observed).toBe(false);
          expect(offObs.reason).toBe('mode_not_shadow');

          // 2. correct_explain redacts secrets in stored rule metadata via registered retrieval wrapper
          await engine.setConfig(CORRECTION_MODE_CONFIG_KEY, 'shadow');
          const plantedToken = ['gh', 'p_'].join('') + randomBytes(18).toString('hex');
          await captureScopedCorrection(engine, {
            source_id: sourceId,
            claim: `Always draft investor updates before sending (${plantedToken}).`,
            disposition: 'draft_only',
            project_id: `proj-${plantedToken}`,
            rule_ref: `rule-${plantedToken}`,
            provenance: '2026-12-16 · owner DM',
            owner_confirmed: true,
            remote: false,
          });
          const localCtx: OperationContext = {
            engine,
            config: {} as GBrainConfig,
            logger: { info: () => {}, warn: () => {}, error: () => {} },
            sourceId,
            dryRun: false,
            remote: false,
          };
          const explainRaw = await operationsByName.correct_explain!.handler(localCtx, {
            source_id: sourceId,
            project_id: `proj-${plantedToken}`,
          });
          const serializedExplain = JSON.stringify(explainRaw);
          expect(serializedExplain).not.toContain(plantedToken);

          // 3. AbortSignal halts resolveOwnerDirectRules before scanning DB pages & shutdownShadowObservations drains cleanly
          const abortedCtrl = new AbortController();
          abortedCtrl.abort();
          let scanCalls = 0;
          const countingEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
            listFactsSince: (...args: Parameters<BrainEngine['listFactsSince']>) => {
              scanCalls += 1;
              return engine.listFactsSince(...args);
            },
          }) as BrainEngine;
          const abortedRes = await resolveOwnerDirectRules(countingEngine, {
            source_id: sourceId,
            session: { room_type: 'owner_direct', remote: false, brain_audience: 'personal' },
            signal: abortedCtrl.signal,
          });
          expect(abortedRes.internal_diagnostic).toBe('aborted');
          expect(scanCalls).toBe(0);
          await shutdownShadowObservations(200);

          // 4. Non-personal brain blocks shadow observation and sets personal_tenancy_ok = false
          await engine.setConfig('access.serves', 'several');
          try {
            const nonPersonalObs = await observeCorrectionShadow(engine, {
              sourceId,
              prompt: 'weekly investor update',
              remote: false,
              heartbeatWriter: async () => {},
            });
            expect(nonPersonalObs.reason).toBe('shadow_non_personal_blocked');
            const nonPersonalExplain = await runCorrectExplain(localCtx, { source_id: sourceId });
            expect(nonPersonalExplain.personal_tenancy_ok).toBe(false);
          } finally {
            await engine.unsetConfig('access.serves');
          }

          // 5. CLI explain JSON/human output + invalid --limit + explain-only flag rejection on correct "<rule>"
          const chunks: string[] = [];
          const origWrite = process.stdout.write.bind(process.stdout);
          const origExit = process.exit;
          const origStderrWrite = process.stderr.write.bind(process.stderr);
          let lastExitCode: number | null = null;
          const readExitCode = () => lastExitCode;
          process.stdout.write = ((chunk: string | Uint8Array) => {
            chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
            return true;
          }) as typeof process.stdout.write;
          process.stderr.write = (() => true) as typeof process.stderr.write;
          process.exit = ((code?: number) => {
            lastExitCode = code ?? 0;
            throw new Error(`CLI_EXIT_${lastExitCode}`);
          }) as typeof process.exit;
          try {
            await runCorrectCli(engine, ['explain', '--source', sourceId, '--limit', '10', '--json']);
            const parsedCli = JSON.parse(chunks.join('')) as { mode: string; source_id: string };
            expect(parsedCli.mode).toBe('shadow');
            expect(parsedCli.source_id).toBe(sourceId);

            chunks.length = 0;
            await runCorrectCli(engine, ['--source', sourceId, 'explain', '--limit', '10', '--json']);
            const parsedFlagFirst = JSON.parse(chunks.join('')) as { mode: string; source_id: string };
            expect(parsedFlagFirst.mode).toBe('shadow');
            expect(parsedFlagFirst.source_id).toBe(sourceId);

            chunks.length = 0;
            await runCorrectCli(engine, ['explain', '--source', sourceId]);
            const humanText = chunks.join('');
            expect(humanText).toContain('Correction mode: shadow');
            expect(humanText).toContain('non_personal=');

            let threwInvalidLimit = false;
            try {
              await runCorrectCli(engine, ['explain', '--limit', 'not-a-number', '--json']);
            } catch {
              threwInvalidLimit = true;
            }
            expect(threwInvalidLimit).toBe(true);
            expect(readExitCode()).toBe(2);

            lastExitCode = null;
            let threwExplainFlagOnRule = false;
            try {
              await runCorrectCli(engine, ['Never auto-send emails', '--project', 'acme', '--json']);
            } catch {
              threwExplainFlagOnRule = true;
            }
            expect(threwExplainFlagOnRule).toBe(true);
            expect(readExitCode()).toBe(2);

            // 6. Compaction keeps correction-shadow.jsonl bounded past 2x cap
            for (let i = 0; i < 12; i += 1) {
              const wrote = await writeCorrectionShadowTelemetry(
                {
                  ts: '2026-12-20T00:00:00.000Z',
                  event: CORRECTION_SHADOW_EVENT,
                  outcome: 'ok',
                  reason: 'shadow_silent',
                  duration_ms: 1,
                  shadow_turn_id: `sha256:${String(i).padStart(16, '0')}`,
                  shadow_active_rules: 0,
                  shadow_would_inject: 0,
                  shadow_degraded: 0,
                },
                { maxLines: 5 },
              );
              expect(wrote).toBe(true);
            }
            const compactedRaw = readFileSync(await correctionShadowPath(), 'utf8').trim().split('\n');
            expect(compactedRaw.length).toBeLessThanOrEqual(10);

            // 7. Single-flight skips overlapping turns and shutdownShadowObservations gates post-shutdown launches
            let releaseSlowScan: (() => void) | null = null;
            let slowScanCalls = 0;
            const slowEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
              listFactsSince: (
                src: string,
                since: Date,
                opts?: Parameters<BrainEngine['listFactsSince']>[2],
              ) => {
                if (opts?.kinds?.includes('preference') && opts?.activeOnly === false) {
                  slowScanCalls += 1;
                  return new Promise((resolve) => {
                    releaseSlowScan = () => resolve([]);
                  });
                }
                return engine.listFactsSince(src, since, opts);
              },
            }) as BrainEngine;
            const slowReq = {
              kind: 'turn_context' as const,
              protocol: 2 as const,
              secret: 'test-secret',
              window: [{ role: 'user' as const, text: 'weekly investor update' }],
              sessionId: 'sf-s1',
            };
            await turnContextWithBrief(slowEngine, sourceId, slowReq);
            await turnContextWithBrief(slowEngine, sourceId, slowReq);
            await new Promise((r) => setTimeout(r, 15));
            expect(slowScanCalls).toBeLessThanOrEqual(1);
            const shutdownPromise = shutdownShadowObservations(200, slowEngine);
            (releaseSlowScan as (() => void) | null)?.();
            await shutdownPromise;
            const beforePostShutdown = slowScanCalls;
            await turnContextWithBrief(slowEngine, sourceId, slowReq);
            await drainPendingShadowObservations(slowEngine);
            expect(slowScanCalls).toBe(beforePostShutdown);
          } finally {
            process.stdout.write = origWrite;
            process.stderr.write = origStderrWrite;
            process.exit = origExit;
          }
        } finally {
          rmSync(tempHome, { recursive: true, force: true });
          await engine.unsetConfig(CORRECTION_MODE_CONFIG_KEY);
        }
      });
    }, 60_000);

    test('correct_explain enumerates scoped rules when filters are omitted while turn-time resolve stays fail-closed', async () => {
      const sourceId = nextSource();
      await seedPersonalSource(sourceId);
      const tempHome = mkdtempSync(join(tmpdir(), 'gbrain-explain-enum-'));
      const ownerRoom = 'room-alpha';
      const otherRoom = 'room-beta';
      await withEnv({ GBRAIN_HOME: tempHome }, async () => {
        try {
          const capAlpha = await captureScopedCorrection(engine, {
            source_id: sourceId,
            claim: 'Always send alpha weekly notes as a draft first.',
            disposition: 'draft_only',
            project_id: 'project-alpha',
            entity_slug: 'people/alice-example',
            room_key: ownerRoom,
            provenance: '2026-12-20 · owner DM',
            owner_confirmed: true,
            remote: false,
          });
          const capBeta = await captureScopedCorrection(engine, {
            source_id: sourceId,
            claim: 'Never send beta launch mail without approval.',
            disposition: 'draft_only',
            project_id: 'project-beta',
            entity_slug: 'people/bob-example',
            provenance: '2026-12-20 · owner DM',
            owner_confirmed: true,
            remote: false,
          });
          expect(capAlpha.status).toBe('created');
          expect(capBeta.status).toBe('created');

          const localCtx: OperationContext = {
            engine,
            config: {} as GBrainConfig,
            logger: { info: () => {}, warn: () => {}, error: () => {} },
            sourceId,
            dryRun: false,
            remote: false,
          };

          const allExplain = await runCorrectExplain(localCtx, { source_id: sourceId });
          expect(allExplain.active_rule_count).toBe(2);
          expect(allExplain.active_rules.map((r) => r.fact_id).sort((a, b) => a - b)).toEqual(
            [capAlpha.fact_id!, capBeta.fact_id!].sort((a, b) => a - b),
          );

          const byEntity = await runCorrectExplain(localCtx, {
            source_id: sourceId,
            entity_slug: 'people/alice-example',
          });
          expect(byEntity.active_rule_count).toBe(1);
          expect(byEntity.active_rules[0]!.fact_id).toBe(capAlpha.fact_id!);

          const byProject = await runCorrectExplain(localCtx, {
            source_id: sourceId,
            project_id: 'project-beta',
          });
          expect(byProject.active_rule_count).toBe(1);
          expect(byProject.active_rules[0]!.fact_id).toBe(capBeta.fact_id!);

          const byRoom = await runCorrectExplain(localCtx, {
            source_id: sourceId,
            room_key: otherRoom,
          });
          expect(byRoom.active_rule_count).toBe(1);
          expect(byRoom.active_rules[0]!.fact_id).toBe(capBeta.fact_id!);

          const turnResolve = await resolveOwnerDirectRules(engine, {
            source_id: sourceId,
            session: { room_type: 'owner_direct', remote: false, brain_audience: 'personal' },
          });
          expect(turnResolve.active_rule_count).toBe(0);
          expect(turnResolve.internal_diagnostic).toBe('no_active_scoped_rules');
          expect(Buffer.compare(Buffer.from(JSON.stringify(turnResolve.wire), 'utf8'), SILENT_WIRE_BYTES)).toBe(0);
        } finally {
          rmSync(tempHome, { recursive: true, force: true });
        }
      });
    }, 60_000);
  });
}
