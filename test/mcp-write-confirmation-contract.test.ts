/**
 * MCP write-confirmation contract fixes (GBRA-1445 narrow B1):
 *
 * 1. Protects:
 *    - Bounded wait_ms (0-30000) is honored on supported page & memory writes (edit_page, capture,
 *      add_timeline_entry, remember single + batch, forget) across surfaces without widening tool lists
 *      or starter schema budgets, never enters the idempotency digest, and maps out-of-range values on
 *      frozen memory verbs to MEMORY_VERBS_v1 invalid_params (canonical: invalid_write_wait).
 *    - Pending writes and lost responses never label non-idempotent resubmission safe: remember/forget
 *      pending keeps retryable: false; page mutations that omitted request_id set retryable: false on
 *      write_pending; bridge lost responses on persistence mutations without request_id return
 *      write_outcome_unknown with retryable: false instead of falling through to idempotent retryable: true.
 *    - Pending and lost-response guidance is truthful per surface: verbs never names uncallable
 *      get_write_request or applied: true; core/starter never names full-only applied: true or put_pages;
 *      instructions direct core/starter callers to follow the reply's next with a caller request_id.
 *    - Delayed commit settlement, concurrent revision_conflict preservation, source/privacy boundaries
 *      (cross-member receipt isolation), and storage vs indexing/embedding separation remain intact.
 * 2. Fails when: wait_ms is rejected on supported write verbs or hashes into intent digest, un-keyed
 *    pending/unknown writes claim retryable: true, or any surface suggests an uncallable tool or param.
 * 3. Real seams: real GBrainOAuthProvider tokens + dispatchToolCall across verbs/core/starter/full
 *    surfaces on PGLite (and Postgres when DATABASE_URL is set) + startRemoteStdioBridge over InMemoryTransport.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { operations, operationsByName } from '../src/core/operations.ts';
import { OperationError, type AuthInfo } from '../src/core/ops/contract.ts';
import { renderToolDescription } from '../src/core/operations-descriptions.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withRefreshFenceBudget, waitOutRefreshFence } from '../src/core/persistence/admission-retry.ts';
import { acquireWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { mkdirSync } from 'node:fs';
import { dispatchToolCall, deferredWriteResult, type ToolResult } from '../src/mcp/dispatch.ts';
import { allowedOpNames, filterOpsForSurface, type McpSurface } from '../src/mcp/surface.ts';
import { buildMcpInstructions } from '../src/mcp/instructions.ts';
import { buildToolDefs } from '../src/mcp/tool-defs.ts';
import { startRemoteStdioBridge } from '../src/mcp/remote-bridge.ts';
import { bridgeCallFailure } from '../src/mcp/remote-bridge-errors.ts';
import { parseWriteRequestId } from '../src/core/persistence/preconditions.ts';
import { childRequestId, runRememberBatch } from '../src/core/remember-batch.ts';
import { pageBatchChildRequestId } from '../src/core/persistence/page-batch-id.ts';
import { RemoteMcpError, type RemoteToolDefs } from '../src/core/mcp-client.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const SRC = 'wc-src';
const OTHER_SRC = 'wc-other';

function parseRes(res: ToolResult): { isError: boolean; body: Record<string, any>; text: string } {
  const text = res.content.map(c => c.text).join('\n');
  let body: Record<string, any> = {};
  try { body = JSON.parse(res.content[0]?.text ?? '{}'); } catch { body = { raw: text }; }
  return { isError: res.isError === true, body, text };
}

for (const kind of testBackends()) {
  describe(`MCP write-confirmation contract (${kind}, repo-less)`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let authAlice: AuthInfo;
    let authBob: AuthInfo;
    let authPlain: AuthInfo;
    const cfg = {
      engine: kind,
      embedding: { provider: 'none' },
      sources: { [SRC]: { type: 'database' }, [OTHER_SRC]: { type: 'database' } },
      persistence: { enabled: true },
    } as unknown as GBrainConfig;

    async function call(
      auth: AuthInfo,
      surface: McpSurface,
      tool: string,
      args: Record<string, unknown>,
      extra: { writeWaitMs?: number } = {},
    ) {
      const res = await dispatchToolCall(engine, tool, args, {
        remote: true,
        transport: 'http',
        auth,
        sourceId: SRC,
        config: cfg,
        surface,
        allowedOps: allowedOpNames(operations, surface),
        ...(extra.writeWaitMs !== undefined ? { writeWaitMs: extra.writeWaitMs } : {}),
      });
      return parseRes(res);
    }

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2) ON CONFLICT (id) DO NOTHING', [SRC, OTHER_SRC]);
      await addMember(engine, 'alice-example');
      await addMember(engine, 'bob-example');
      const provider = new GBrainOAuthProvider({
        sql: sqlQueryForEngine(engine),
        transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))),
      });
      const makeAuth = async (label: string, member?: string) => {
        const c = await provider.registerClientManual(`wc-${label}-${randomUUID().slice(0, 8)}`, ['client_credentials'], 'read write', [], SRC);
        if (member) await bindCredential(engine, { kind: 'client', id: c.clientId }, { member });
        const tok = (await provider.exchangeClientCredentials(c.clientId, c.clientSecret!)).access_token;
        return await provider.verifyAccessToken(tok) as unknown as AuthInfo;
      };
      authPlain = await makeAuth('plain');
      authAlice = await makeAuth('alice', 'alice-example');
      authBob = await makeAuth('bob', 'bob-example');
    }, 120_000);

    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      await close?.();
    }, 60_000);

    test('bounded wait_ms is honored on edit_page, capture, add_timeline_entry, remember (single + batch), and forget across core/starter/verbs/full', async () => {
      const seed = await call(authPlain, 'core', 'put_page', {
        slug: 'projects/acme-wait-example',
        content: '---\ntype: project\ntitle: Acme Wait Example\n---\n\n# Acme Wait Example\n\nAlpha line.\n',
        request_id: 'wc-seed-1',
        wait_ms: 25_000,
      });
      expect(seed.isError).toBe(false);
      expect(seed.body.state).toBe('committed');

      const edited = await call(authPlain, 'starter', 'edit_page', {
        slug: 'projects/acme-wait-example',
        expected_revision: seed.body.revision,
        edits: [{ old_text: 'Alpha line.', new_text: 'Beta line.' }],
        request_id: 'wc-edit-1',
        wait_ms: 25_000,
      });
      expect(edited.isError).toBe(false);
      expect(edited.body.state).toBe('committed');

      const captured = await call(authPlain, 'starter', 'capture', {
        content: '# Captured Wait Note\n\nBody text.\n',
        request_id: 'wc-capture-1',
        wait_ms: 25_000,
      });
      expect(captured.isError).toBe(false);
      expect(captured.body.state).toBe('committed');

      const timeline = await call(authPlain, 'starter', 'add_timeline_entry', {
        slug: 'projects/acme-wait-example',
        date: '2026-12-12',
        summary: 'Milestone reached',
        request_id: 'wc-tl-1',
        wait_ms: 25_000,
      });
      expect(timeline.isError).toBe(false);
      expect(timeline.body.state).toBe('committed');

      const rememberedCore = await call(authPlain, 'core', 'remember', {
        fact: 'Acme Wait Example ships weekly',
        entity: 'projects/acme-wait-example',
        provenance: 'synthetic test',
        request_id: 'wc-rem-core-1',
        wait_ms: 25_000,
      });
      expect(rememberedCore.isError).toBe(false);
      expect(rememberedCore.body.state).toBe('committed');

      const rememberedVerbs = await call(authPlain, 'verbs', 'remember', {
        fact: 'Acme Wait Example runs on Tuesdays',
        entity: 'projects/acme-wait-example',
        provenance: 'synthetic test',
        request_id: 'wc-rem-verbs-1',
        wait_ms: 25_000,
      });
      expect(rememberedVerbs.isError).toBe(false);
      expect(rememberedVerbs.body.state).toBe('committed');

      const batched = await call(authPlain, 'verbs', 'remember', {
        items: [
          { fact: 'Acme Wait Example batch fact one', entity: 'projects/acme-wait-example' },
          { fact: 'Acme Wait Example batch fact two', entity: 'projects/acme-wait-example' },
        ],
        provenance: 'synthetic batch test',
        request_id: 'wc-rem-batch-1',
        wait_ms: 25_000,
      });
      expect(batched.isError).toBe(false);
      expect(batched.body.saved).toBe(2);

      const forgotten = await call(authPlain, 'verbs', 'forget', {
        fact_id: String(rememberedVerbs.body.id),
        reason: 'synthetic cleanup',
        request_id: 'wc-forget-1',
        wait_ms: 25_000,
      });
      expect(forgotten.isError).toBe(false);
      expect(forgotten.body.state).toBe('committed');
    });

    test('out-of-range wait_ms fails closed before admission and keeps frozen MEMORY_VERBS_v1 invalid_params on remember/forget', async () => {
      const badRem = await call(authPlain, 'verbs', 'remember', {
        fact: 'Should never be stored with invalid wait_ms',
        entity: 'projects/acme-wait-example',
        provenance: 'synthetic test',
        request_id: 'wc-bad-wait-rem',
        wait_ms: 30_001,
      });
      expect(badRem.isError).toBe(true);
      expect(badRem.body.error).toBe('invalid_params');
      expect(badRem.body.protocol_version).toBe(1);
      const rows = await engine.executeRaw<{ n: string }>("SELECT COUNT(*)::text AS n FROM facts WHERE fact LIKE '%Should never be stored%'");
      expect(Number(rows[0]?.n ?? 0)).toBe(0);

      const badBatch = await call(authPlain, 'core', 'remember', {
        items: [{ fact: 'Batch invalid wait', entity: 'projects/acme-wait-example' }],
        provenance: 'synthetic test',
        request_id: 'wc-bad-wait-batch',
        wait_ms: -5,
      });
      expect(badBatch.isError).toBe(true);
      expect(badBatch.body.error).toBe('invalid_params');

      const badEdit = await call(authPlain, 'starter', 'edit_page', {
        slug: 'projects/acme-wait-example',
        expected_revision: '00000000-0000-0000-0000-000000000000',
        edits: [{ old_text: 'Beta', new_text: 'Gamma' }],
        request_id: 'wc-bad-wait-edit',
        wait_ms: 99_999,
      });
      expect(badEdit.isError).toBe(true);
      expect(badEdit.body.code).toBe('invalid_write_wait');
    });

    test('wait_ms does not alter replay identity; delayed pending remember settles via same-request_id replay without duplicates', async () => {
      const reqId = 'wc-delayed-rem-1';
      const first = await call(authPlain, 'verbs', 'remember', {
        fact: 'Acme Wait Example delayed commit fact',
        entity: 'projects/acme-wait-example',
        provenance: 'synthetic delayed test',
        request_id: reqId,
        wait_ms: 0,
      });
      // Either committed immediately on fast PGLite or accepted pending
      if (first.isError) {
        expect(first.body.error).toBe('unavailable');
        expect(first.body.write_error).toBe('write_pending');
        expect(first.body.retryable).toBe(false);
        expect(first.body.write_request?.request_id).toBeTruthy();
        // Surface-truthful on verbs: never names uncallable get_write_request or applied: true
        expect(first.body.suggestion).not.toContain('get_write_request');
        expect(first.body.suggestion).not.toContain('applied: true');
        expect(first.body.suggestion).toContain(first.body.write_request.request_id);
        expect(first.body.fix?.mcp).toBeUndefined();
      }
      // Replay with different wait_ms (25000) and same request_id settles cleanly with 0 duplicates
      const replay = await call(authPlain, 'verbs', 'remember', {
        fact: 'Acme Wait Example delayed commit fact',
        entity: 'projects/acme-wait-example',
        provenance: 'synthetic delayed test',
        request_id: reqId,
        wait_ms: 25_000,
      });
      expect(replay.isError).toBe(false);
      expect(replay.body.state).toBe('committed');
      const count = await engine.executeRaw<{ n: string }>("SELECT COUNT(*)::text AS n FROM facts WHERE fact = 'Acme Wait Example delayed commit fact'");
      expect(Number(count[0]?.n ?? 0)).toBe(1);
    });

    test('deferred write results stay truthful per surface and dry_run validates wait_ms consistently', async () => {
      // dry_run fails closed on out-of-range wait_ms across put_page, capture, edit_page, and add_timeline_entry
      for (const [op, args] of [
        ['put_page', { slug: 'projects/dry-wait', content: '# Dry', dry_run: true, wait_ms: 99_999 }],
        ['capture', { content: '# Dry Capture', dry_run: true, wait_ms: 99_999 }],
        ['edit_page', { slug: 'projects/dry-wait', expected_revision: '00000000-0000-4000-8000-000000000001', edits: [{ old_text: 'a', new_text: 'b' }], dry_run: true, wait_ms: 99_999 }],
        ['add_timeline_entry', { slug: 'projects/dry-wait', date: '2026-01-01', summary: 'Dry', dry_run: true, wait_ms: 99_999 }],
      ] as Array<[string, Record<string, unknown>]>) {
        const dryRes = await call(authPlain, 'starter', op, args);
        expect(dryRes.isError).toBe(true);
        expect(dryRes.body.code).toBe('invalid_write_wait');
      }

      // Deferred write on verbs never emits next.tool = get_write_request
      const fakeDeferredErr = new OperationError('write_pending', 'The write is accepted and is still pending.', 'pending');
      fakeDeferredErr.writeError = 'write_pending';
      fakeDeferredErr.writeRequest = {
        request_id: randomUUID(),
        state: 'queued',
        retry_after_ms: 1000,
        deferred: { refresh_id: 'ref-1' },
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      } as any;
      const defVerbs = deferredWriteResult(fakeDeferredErr, [], {
        remote: true, transport: 'http', auth: authPlain, sourceId: SRC, surface: 'verbs', allowedOps: allowedOpNames(operations, 'verbs'),
      });
      expect(defVerbs).not.toBeNull();
      const defVerbsBody = JSON.parse(defVerbs!.content[0]!.text);
      expect(defVerbsBody.next?.tool).toBeUndefined();
      expect(defVerbsBody.next?.action).toBe('replay_same_request_id');
      expect(defVerbsBody.next?.request_id).toBe(fakeDeferredErr.writeRequest!.request_id);

      const defCore = deferredWriteResult(fakeDeferredErr, [], {
        remote: true, transport: 'http', auth: authPlain, sourceId: SRC, surface: 'core', allowedOps: allowedOpNames(operations, 'core'),
      });
      expect(JSON.parse(defCore!.content[0]!.text).next?.tool).toBe('get_write_request');
    });

    test('concurrent edit_page preserves winner and refuses stale revision; exact source and member privacy boundaries hold with wait_ms', async () => {
      const concSeed = await call(authPlain, 'core', 'put_page', {
        slug: 'projects/acme-conc-example',
        content: '---\ntype: project\ntitle: Acme Conc Example\n---\n\nBeta line.\n',
        request_id: 'wc-conc-seed',
        wait_ms: 15_000,
      });
      expect(concSeed.isError).toBe(false);
      const rev = concSeed.body.revision as string;
      const [e1, e2] = await Promise.all([
        call(authPlain, 'starter', 'edit_page', {
          slug: 'projects/acme-conc-example', expected_revision: rev,
          edits: [{ old_text: 'Beta line.', new_text: 'Winner A.' }], request_id: 'wc-conc-a', wait_ms: 15_000,
        }),
        call(authPlain, 'starter', 'edit_page', {
          slug: 'projects/acme-conc-example', expected_revision: rev,
          edits: [{ old_text: 'Beta line.', new_text: 'Winner B.' }], request_id: 'wc-conc-b', wait_ms: 15_000,
        }),
      ]);
      const okCount = [e1, e2].filter(r => !r.isError && r.body.state === 'committed').length;
      const conflictCount = [e1, e2].filter(r => r.isError && r.body.code === 'revision_conflict').length;
      expect(okCount).toBe(1);
      expect(conflictCount).toBe(1);

      // Exact source enforcement preserved with wait_ms
      const wrongSource = await call(authPlain, 'core', 'remember', {
        fact: 'Wrong source write',
        provenance: 'synthetic test',
        source_id: OTHER_SRC,
        request_id: 'wc-wrong-src',
        wait_ms: 10_000,
      });
      expect(wrongSource.isError).toBe(true);
      expect(wrongSource.body.error).toBe('scope_denied');

      // Member privacy + cross-member receipt isolation preserved with wait_ms
      const aliceSave = await call(authAlice, 'core', 'remember', {
        fact: 'Alice private canary zeta99',
        provenance: 'synthetic private',
        request_id: 'wc-alice-priv-1',
        wait_ms: 15_000,
      });
      expect(aliceSave.isError).toBe(false);
      expect(aliceSave.body.visibility).toBe('private');
      const bobReceipt = await call(authBob, 'core', 'get_write_request', { request_id: aliceSave.body.request_id });
      expect(bobReceipt.isError).toBe(true);
      expect(bobReceipt.body.code).toBe('not_found');
    });

    test('instructions and dynamic tool descriptions are truthful per surface without widening verbs/core', () => {
      expect(filterOpsForSurface(operations, 'verbs').map(o => o.name)).not.toContain('get_write_request');
      const coreOps = new Set(filterOpsForSurface(operations, 'core').map(o => o.name));
      const starterOps = new Set(filterOpsForSurface(operations, 'starter').map(o => o.name));
      const fullOps = new Set(filterOpsForSurface(operations, 'full').map(o => o.name));
      const verbsOps = new Set(filterOpsForSurface(operations, 'verbs').map(o => o.name));

      const coreInstr = buildMcpInstructions({ tools: { callable: n => coreOps.has(n) } });
      const starterInstr = buildMcpInstructions({ tools: { callable: n => starterOps.has(n) } });
      const fullInstr = buildMcpInstructions({ tools: { callable: n => fullOps.has(n) } });
      for (const instr of [coreInstr, starterInstr, fullInstr]) {
        const w = instr.split('\n').find(l => l.includes('Writing:')) ?? '';
        expect(w).toContain('request_id');
        expect(w).toContain('wait_ms');
        expect(w).toContain('next');
      }

      const remVerbsDesc = renderToolDescription('remember', operationsByName['remember']!.description, n => verbsOps.has(n));
      expect(remVerbsDesc).not.toContain('get_write_request');
      expect(remVerbsDesc).toContain('request_id');
      expect(remVerbsDesc).toContain('wait_ms');
    });
  });
}

describe('deterministic delayed commit and forced pending guidance (pglite with worktree lock)', () => {
  let lockEngine: PGLiteEngine;
  let lockDir: string;

  beforeAll(async () => {
    lockEngine = new PGLiteEngine();
    await lockEngine.connect({});
    await lockEngine.initSchema();
    lockDir = mkdtempSync(join(tmpdir(), 'gbrain-wc-lock-'));
    mkdirSync(join(lockDir, 'brain'));
    await lockEngine.setConfig('sync.repo_path', join(lockDir, 'brain'));
  }, 120_000);

  afterAll(async () => {
    await disposePersistenceConsumer(lockEngine);
    await lockEngine.disconnect();
    rmSync(lockDir, { recursive: true, force: true });
  });

  test('wait_ms absorbs real persistence delay and forced write_pending stays surface-truthful and duplicate-free', async () => {
    await withEnv({ GBRAIN_HOME: join(lockDir, 'home') }, async () => {
      const reg = await registerLocalWriter(lockEngine, 'stdio', { sourceIds: ['*'], operations: null, scopes: ['read', 'write'], slugPrefixes: ['projects', 'notes'] });
      const auth = { token: 'lock-tok', clientId: 'lock-client', scopes: ['read', 'write'], sourceId: 'default', boundSlugPrefixes: ['projects', 'notes'] };
      const runCall = async (surface: 'verbs' | 'core' | 'starter' | 'full', op: string, args: Record<string, unknown>) => {
        const res = await withVerifiedLocalRegistration(lockEngine, reg, () => dispatchToolCall(lockEngine, op, args, {
          remote: true,
          config: { engine: 'pglite' },
          sourceId: 'default',
          auth,
          surface,
          allowedOps: allowedOpNames(operations, surface),
          transport: 'stdio',
          logger: { info() {}, warn() {}, error() {} },
        }));
        return { isError: Boolean(res.isError), body: JSON.parse((res.content[0] as { text: string }).text) as Record<string, any> };
      };

      // Seed page so worktree binding exists
      const seed = await runCall('full', 'put_page', {
        slug: 'projects/lock-seed',
        content: '---\ntitle: Lock Seed\ntype: project\n---\n\nSeed body.\n',
        request_id: 'wc-lock-seed-1',
        wait_ms: 15_000,
      });
      expect(seed.isError).toBe(false);
      expect(seed.body.state).toBe('committed');

      const binding = await getWorktreeBinding(lockEngine, 'default');
      expect(binding).toBeTruthy();

      // 1. Real delayed commit absorbed by wait_ms on remember (lock held 250ms, wait_ms=8000 -> commits in single call)
      const lock1 = (await acquireWorktree(binding!))!;
      const releaseTimer = setTimeout(() => { void lock1.release(); }, 250);
      let delayedCommit: { isError: boolean; body: Record<string, any> };
      try {
        delayedCommit = await runCall('verbs', 'remember', {
          fact: 'Delayed commit absorbed cleanly by wait_ms',
          entity: 'projects/lock-seed',
          provenance: 'lock delay test',
          request_id: 'wc-lock-delay-1',
          wait_ms: 8_000,
        });
      } finally {
        clearTimeout(releaseTimer);
        await lock1.release().catch(() => {});
      }
      expect(delayedCommit.isError).toBe(false);
      expect(delayedCommit.body.state).toBe('committed');

      // 2. Forced deterministic write_pending across verbs, core, and full (un-keyed append_page)
      const lock2 = (await acquireWorktree(binding!))!;
      let pendVerbs: { isError: boolean; body: Record<string, any> };
      let pendCore: { isError: boolean; body: Record<string, any> };
      let pendUnkeyedFull: { isError: boolean; body: Record<string, any> };
      try {
        pendVerbs = await runCall('verbs', 'remember', {
          fact: 'Forced pending verbs fact',
          entity: 'projects/lock-seed',
          provenance: 'lock pending verbs',
          request_id: 'wc-lock-pend-verbs',
          wait_ms: 150,
        });
        pendCore = await runCall('core', 'put_page', {
          slug: 'projects/lock-pending-core',
          content: '# Pending Core\n',
          request_id: 'wc-lock-pend-core',
          wait_ms: 150,
        });
        pendUnkeyedFull = await runCall('full', 'capture', {
          content: '# Unkeyed Capture Note\n\nCaptured without request_id.\n',
          wait_ms: 150,
        });
      } finally {
        await lock2.release();
      }

      // Assert verbs pending unconditionally
      expect(pendVerbs.isError).toBe(true);
      expect(pendVerbs.body.error).toBe('unavailable');
      expect(pendVerbs.body.write_error).toBe('write_pending');
      expect(pendVerbs.body.retryable).toBe(false);
      expect(pendVerbs.body.suggestion).not.toContain('get_write_request');
      expect(pendVerbs.body.suggestion).not.toContain('applied: true');
      expect(pendVerbs.body.suggestion).toContain(pendVerbs.body.write_request.request_id);
      expect(pendVerbs.body.fix?.mcp).toBeUndefined();

      // Assert core pending unconditionally
      expect(pendCore.isError).toBe(true);
      expect(pendCore.body.code).toBe('write_pending');
      expect(pendCore.body.retryable).toBe(true);
      expect(pendCore.body.fix?.mcp?.tool).toBe('get_write_request');
      expect(pendCore.body.suggestion).toContain('get_write_request');
      expect(pendCore.body.suggestion).not.toContain('applied: true');
      expect(pendCore.body.suggestion).not.toContain('put_pages');

      // Assert full un-keyed capture pending unconditionally: retryable MUST be false!
      expect(pendUnkeyedFull.isError).toBe(true);
      expect(pendUnkeyedFull.body.code).toBe('write_pending');
      expect(pendUnkeyedFull.body.retryable).toBe(false);
      expect(pendUnkeyedFull.body.fix?.mcp?.tool).toBe('get_write_request');
      expect(pendUnkeyedFull.body.suggestion).toContain('applied: true');

      // Settle verbs via same-request_id replay with different wait_ms -> committed, 0 duplicates
      const verbsSettled = await runCall('verbs', 'remember', {
        fact: 'Forced pending verbs fact',
        entity: 'projects/lock-seed',
        provenance: 'lock pending verbs',
        request_id: 'wc-lock-pend-verbs',
        wait_ms: 15_000,
      });
      expect(verbsSettled.isError).toBe(false);
      expect(verbsSettled.body.state).toBe('committed');
      const cnt = await lockEngine.executeRaw<{ n: string }>("SELECT COUNT(*)::text AS n FROM facts WHERE fact = 'Forced pending verbs fact'");
      expect(Number(cnt[0]?.n ?? 0)).toBe(1);

      // Settle un-keyed capture via get_write_request(applied: true) -> committed + applied visibility
      const unkeyedRid = pendUnkeyedFull.body.write_request.request_id as string;
      let receipt: Record<string, any> = {};
      for (let i = 0; i < 60; i++) {
        const r = await runCall('full', 'get_write_request', { request_id: unkeyedRid, applied: true });
        receipt = r.body;
        if (receipt.state === 'committed') break;
        // gstack-timing-ok: bounded receipt poll waiting for background persistence consumer to commit
        await new Promise(res => setTimeout(res, 50));
      }
      expect(receipt.state).toBe('committed');
      expect(receipt.applied).toBeDefined();

      // 3. Batch remember under worktree lock:
      //    (a) uppercase UUID rootId is preserved verbatim in verbs replay guidance (zero duplicates on replay);
      //    (b) mixed pending + failed sibling reports saved/pending/failed separately and keeps pending recovery guidance!
      const upperRoot = 'ABCD0123-ABCD-4000-8ABC-ABCDEF012345';
      const lockBatch = (await acquireWorktree(binding!))!;
      let upperBatchPend: { isError: boolean; body: Record<string, any> };
      let mixedBatch: { isError: boolean; body: Record<string, any> };
      try {
        upperBatchPend = await runCall('verbs', 'remember', {
          items: [{ fact: 'Uppercase root batch fact', entity: 'projects/lock-seed' }],
          provenance: 'lock upper uuid batch',
          request_id: upperRoot,
          wait_ms: 150,
        });
        mixedBatch = await runCall('core', 'remember', {
          items: [
            { fact: 'Mixed batch pending item zero', entity: 'projects/lock-seed' },
            { fact: 'Mixed batch failing item one', entity: 'projects/lock-seed', replaces: '999999' },
          ],
          provenance: 'lock mixed batch',
          request_id: 'wc-lock-mixed-batch',
          wait_ms: 150,
        });
      } finally {
        await lockBatch.release();
      }
      expect(upperBatchPend.isError).toBe(false);
      expect(upperBatchPend.body.pending).toBe(1);
      expect(upperBatchPend.body.next).toContain(upperRoot);
      expect(upperBatchPend.body.next).not.toContain('get_write_request');
      const upperReplay = await runCall('verbs', 'remember', {
        items: [{ fact: 'Uppercase root batch fact', entity: 'projects/lock-seed' }],
        provenance: 'lock upper uuid batch',
        request_id: upperRoot,
        wait_ms: 15_000,
      });
      expect(upperReplay.isError).toBe(false);
      expect(upperReplay.body.saved).toBe(1);
      const upperCnt = await lockEngine.executeRaw<{ n: string }>("SELECT COUNT(*)::text AS n FROM facts WHERE fact = 'Uppercase root batch fact'");
      expect(Number(upperCnt[0]?.n ?? 0)).toBe(1);

      expect(mixedBatch.body.saved).toBe(0);
      expect(mixedBatch.body.pending).toBe(1);
      expect(mixedBatch.body.failed).toBe(1);
      expect(mixedBatch.body.message).toContain('pending');
      expect(mixedBatch.body.message).not.toContain('Items not marked failed are stored');
      expect(mixedBatch.body.next).toContain('get_write_request');
      expect(mixedBatch.body.next).toContain('failed items');

      // 4. Shared refresh-fence budget clamps to caller's absolute wait_ms deadline (never sleeps past deadline)
      let fenceAttempts = 0;
      await expect(withRefreshFenceBudget(async () => {
        return waitOutRefreshFence(true, async () => {
          fenceAttempts++;
          throw Object.assign(new OperationError('worktree_refreshing', 'refreshing', 'retry'), { detail: 'retry_after_ms=500' });
        });
      }, 10_000, performance.now() - 10)).rejects.toThrow('refreshing');
      expect(fenceAttempts).toBe(1);

      // 5. Failed write NEVER falsely reports saved on status or same-request_id replay (dispose consumer BEFORE releasing lock so row stays genuinely queued)
      const lock3 = (await acquireWorktree(binding!))!;
      let pendFail: { isError: boolean; body: Record<string, any> };
      try {
        pendFail = await runCall('core', 'put_page', {
          slug: 'projects/lock-will-fail',
          content: '# Will Fail\n',
          request_id: 'wc-lock-will-fail',
          wait_ms: 150,
        });
        await disposePersistenceConsumer(lockEngine);
      } finally {
        await lock3.release();
      }
      expect(pendFail.isError).toBe(true);
      const failRid = pendFail.body.write_request.request_id as string;
      await lockEngine.executeRaw("UPDATE persistence_requests SET state='failed', error_code='storage_error' WHERE request_id=$1::uuid", [failRid]);
      const failStatus = await runCall('core', 'get_write_request', { request_id: failRid });
      expect(failStatus.isError).toBe(false);
      expect(failStatus.body.state).toBe('failed');
      const failReplay = await runCall('core', 'put_page', {
        slug: 'projects/lock-will-fail',
        content: '# Will Fail\n',
        request_id: 'wc-lock-will-fail',
        wait_ms: 5_000,
      });
      expect(failReplay.isError).toBe(true);
      expect(failReplay.body.code).toBe('storage_error');
      const missingPage = await runCall('core', 'get_page', { slug: 'projects/lock-will-fail' });
      expect(missingPage.isError).toBe(true);
      expect(missingPage.body.code).toBe('page_not_found');
    });
  }, 60_000);
});

describe('remote bridge lost-response safety and surface truthfulness', () => {
  test('persistence mutation with lost response and NO request_id never falls through to retryable: true', () => {
    for (const opName of ['append_page', 'capture', 'remember', 'put_page'] as const) {
      const err = new RemoteMcpError('network', 'socket closed', { mcp_url: 'https://brain.example/mcp', kind: 'unreachable', submission_status: 'unknown' });
      const res = bridgeCallFailure(err, opName, operationsByName[opName], {
        render: { transport: 'stdio', isCallable: (t) => t === 'list_write_requests', preapproved: () => false },
        mcpUrl: 'https://brain.example/mcp',
        timeoutMs: 30_000,
      });
      const env = JSON.parse((res.content[0] as { text: string }).text);
      expect(env.code).toBe('write_outcome_unknown');
      expect(env.retryable).toBe(false);
    }
  });

  test('verbs-surface bridge lost response keeps auto-minted request_id, sets retryable: false, and omits uncallable get_write_request', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-wc-bridge-'));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    let sentId: string | undefined;
    const verbTools: RemoteToolDefs = {
      server: { name: 'gbrain', version: '9.0.0.0' },
      tools: ['remember', 'recall', 'entity', 'synthesize', 'forget', 'context_pack', 'delta'].map(name => ({ name, inputSchema: { type: 'object' as const } })),
    };
    const bridgeCfg = {
      engine: 'postgres',
      remote_mcp: { issuer_url: 'https://brain.example', mcp_url: 'https://brain.example/mcp', oauth_client_id: 'c1', oauth_client_secret: 's1' },
    } as unknown as GBrainConfig;
    try {
      await withEnv({ GBRAIN_HOME: home, GBRAIN_SURFACE: undefined }, () => startRemoteStdioBridge(bridgeCfg, {
        installFatalHandlers: false, mcpStdio: false, eofDrainMs: 0, surface: 'verbs',
        transport: () => serverSide,
        lifecycle: { stdin: Object.assign(new EventEmitter(), { isTTY: true }) as never, signals: new EventEmitter() as never, log: () => {}, exit: () => {}, getParentPid: () => 1, probeWatchdog: () => false },
        list: (async () => verbTools) as never,
        forward: (async (_c: unknown, _n: string, args: Record<string, unknown>) => {
          sentId = args.request_id as string;
          throw new RemoteMcpError('network', 'reset', { mcp_url: 'https://brain.example/mcp', kind: 'unreachable', request_id: sentId, submission_status: 'unknown' });
        }) as never,
      }));
      const client = new Client({ name: 'wc-bridge-test', version: '1' }, { capabilities: {} });
      await client.connect(clientSide);
      const r = await client.callTool({ name: 'remember', arguments: { fact: 'Lost reply fact', provenance: 'bridge test' } }) as CallToolResult;
      expect(r.isError).toBe(true);
      const env = JSON.parse((r.content[0] as { text: string }).text);
      expect(env.code).toBe('write_outcome_unknown');
      expect(env.retryable).toBe(false);
      expect(env.request_id).toBe(sentId);
      expect(env.recovery).not.toContain('get_write_request');
      expect(env.fix?.mcp).toBeUndefined();
      expect(env.fix?.argv).toEqual(['gbrain', 'write-request', '--', sentId]);
      await client.close().catch(() => {});
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('bridge rewrites received pending results for bridge-minted IDs and narrowed surfaces, keeps printable IDs, and keeps dry_run lost responses fail-closed', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-wc-bridge-2-'));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const hostTools: RemoteToolDefs = {
      server: { name: 'gbrain', version: '9.0.0.0' },
      tools: ['capture', 'remember', 'put_page', 'get_write_request', 'put_pages', 'recall', 'entity', 'synthesize', 'forget', 'context_pack', 'delta'].map(name => ({ name, inputSchema: { type: 'object' as const } })),
    };
    const bridgeCfg = {
      engine: 'postgres',
      remote_mcp: { issuer_url: 'https://brain.example', mcp_url: 'https://brain.example/mcp', oauth_client_id: 'c1', oauth_client_secret: 's1' },
    } as unknown as GBrainConfig;
    try {
      // A: Full bridge relays host write_pending for UNKEYED capture -> bridge forced retryable: false!
      await withEnv({ GBRAIN_HOME: home, GBRAIN_SURFACE: undefined }, () => startRemoteStdioBridge(bridgeCfg, {
        installFatalHandlers: false, mcpStdio: false, eofDrainMs: 0, surface: 'full',
        transport: () => serverSide,
        lifecycle: { stdin: Object.assign(new EventEmitter(), { isTTY: true }) as never, signals: new EventEmitter() as never, log: () => {}, exit: () => {}, getParentPid: () => 1, probeWatchdog: () => false },
        list: (async () => hostTools) as never,
        forward: (async (_c: unknown, name: string, args: Record<string, unknown>) => {
          if (args.dry_run === true) {
            throw new RemoteMcpError('network', 'reset', { mcp_url: 'https://brain.example/mcp', kind: 'unreachable', submission_status: 'unknown' });
          }
          if (args.request_id === 'wc-printable-1') {
            // Simulate a transport error whose detail omitted non-UUID request_id
            throw new RemoteMcpError('network', 'reset', { mcp_url: 'https://brain.example/mcp', kind: 'unreachable', submission_status: 'unknown' });
          }
          return {
            isError: true,
            content: [{
              type: 'text',
              text: JSON.stringify({
                error: 'write_pending',
                code: 'write_pending',
                retryable: true,
                suggestion: 'Poll get_write_request with applied: true.',
                write_request: { request_id: args.request_id, state: 'queued', retry_after_ms: 1000, created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
              }),
            }],
          } as CallToolResult;
        }) as never,
      }));
      const client = new Client({ name: 'wc-bridge-full', version: '1' }, { capabilities: {} });
      await client.connect(clientSide);
      await client.listTools();

      // Unkeyed capture: bridge minted request_id -> relayed pending MUST have retryable: false!
      const unkeyedCap = await client.callTool({ name: 'capture', arguments: { content: '# Bridge unkeyed' } }) as CallToolResult;
      expect(unkeyedCap.isError).toBe(true);
      expect(JSON.parse((unkeyedCap.content[0] as { text: string }).text).retryable).toBe(false);

      // Dry-run lost response without request_id stays fail-closed (no global dry_run shortcut!)
      const dryLost = await client.callTool({ name: 'remember', arguments: { fact: 'Dry lost', dry_run: true } }) as CallToolResult;
      const dryEnv = JSON.parse((dryLost.content[0] as { text: string }).text);
      expect(dryEnv.retryable).toBe(false);
      expect(dryEnv.side_effects).not.toBe('none');
      expect(dryEnv.code).toBe('write_outcome_unknown');

      // Printable non-UUID client request_id preserved on lost response
      const printLost = await client.callTool({ name: 'remember', arguments: { fact: 'Printable lost', request_id: 'wc-printable-1' } }) as CallToolResult;
      const printEnv = JSON.parse((printLost.content[0] as { text: string }).text);
      expect(printEnv.code).toBe('write_outcome_unknown');
      expect(printEnv.request_id).toBe('wc-printable-1');
      await client.close().catch(() => {});

      // B: Narrowed verbs bridge relaying wider host's write_pending and deferred pending strips uncallable get_write_request
      const [vClientSide, vServerSide] = InMemoryTransport.createLinkedPair();
      await withEnv({ GBRAIN_HOME: home, GBRAIN_SURFACE: undefined }, () => startRemoteStdioBridge(bridgeCfg, {
        installFatalHandlers: false, mcpStdio: false, eofDrainMs: 0, surface: 'verbs',
        transport: () => vServerSide,
        lifecycle: { stdin: Object.assign(new EventEmitter(), { isTTY: true }) as never, signals: new EventEmitter() as never, log: () => {}, exit: () => {}, getParentPid: () => 1, probeWatchdog: () => false },
        list: (async () => hostTools) as never,
        forward: (async (_c: unknown, _name: string, args: Record<string, unknown>) => {
          const rid = randomUUID();
          if (args.fact === 'deferred') {
            return {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  status: 'pending',
                  request_id: rid,
                  receipt: { request_id: rid, state: 'queued', retry_after_ms: 1000, created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
                  next: { tool: 'get_write_request', arguments: { request_id: rid }, cli: `gbrain write-request ${rid}`, retry_after_ms: 1000 },
                }),
              }],
            } as CallToolResult;
          }
          return {
            isError: true,
            content: [{
              type: 'text',
              text: JSON.stringify({
                error: 'unavailable',
                write_error: 'write_pending',
                retryable: false,
                suggestion: 'Poll get_write_request with applied: true.',
                fix: { mcp: { tool: 'get_write_request', arguments: { request_id: rid } }, argv: ['gbrain', 'write-request', '--', rid], next: 'run' },
                write_request: { request_id: rid, state: 'queued', retry_after_ms: 1000, created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
              }),
            }],
          } as CallToolResult;
        }) as never,
      }));
      const vClient = new Client({ name: 'wc-bridge-verbs', version: '1' }, { capabilities: {} });
      await vClient.connect(vClientSide);
      await vClient.listTools();

      const vPend = await vClient.callTool({ name: 'remember', arguments: { fact: 'Host pending on verbs bridge', request_id: 'wc-v-pend-1' } }) as CallToolResult;
      const vPendEnv = JSON.parse((vPend.content[0] as { text: string }).text);
      expect(vPendEnv.suggestion).not.toContain('get_write_request');
      expect(vPendEnv.fix?.mcp).toBeUndefined();

      const vDef = await vClient.callTool({ name: 'remember', arguments: { fact: 'deferred', request_id: 'wc-v-def-1' } }) as CallToolResult;
      const vDefBody = JSON.parse((vDef.content[0] as { text: string }).text);
      expect(vDefBody.next?.tool).toBeUndefined();
      expect(vDefBody.next?.action).toBe('replay_same_request_id');
      await vClient.close().catch(() => {});
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('Round-2 regressions (six verified defects + strict wait_ms verification)', () => {
  const bridgeCfg = {
    engine: 'postgres',
    remote_mcp: { issuer_url: 'https://brain.example', mcp_url: 'https://brain.example/mcp', oauth_client_id: 'c1', oauth_client_secret: 's1' },
  } as unknown as GBrainConfig;
  const fullTools: RemoteToolDefs = {
    server: { name: 'gbrain', version: '9.0.0.0' },
    tools: ['get_page', 'put_page', 'put_pages', 'append_page', 'capture', 'remember', 'forget', 'recall', 'entity', 'synthesize', 'context_pack', 'delta', 'get_write_request', 'list_write_requests', 'run_onboard', 'household_add', 'put_skill', 'custom_unknown_mutation'].map(name => ({ name, inputSchema: { type: 'object' as const } })),
  };
  let r2Engine: PGLiteEngine;
  let r2Provider: GBrainOAuthProvider;

  beforeAll(async () => {
    r2Engine = new PGLiteEngine();
    await r2Engine.connect({ engine: 'pglite' } as never);
    await r2Engine.initSchema();
    await r2Engine.executeRaw("INSERT INTO sources (id, name) VALUES ('r2-src', 'r2-src'), ('r2-6-src', 'r2-6-src'), ('sp-src', 'sp-src') ON CONFLICT (id) DO NOTHING");
    r2Provider = new GBrainOAuthProvider({
      sql: sqlQueryForEngine(r2Engine),
      transaction: fn => r2Engine.transaction(tx => fn(sqlQueryForEngine(tx))),
    });
  }, 120_000);

  afterAll(async () => {
    await disposePersistenceConsumer(r2Engine);
    await r2Engine.disconnect();
  });

  async function makeR2Auth(label: string, sourceId: string): Promise<AuthInfo> {
    const c = await r2Provider.registerClientManual(`r2-${label}-${randomUUID().slice(0, 8)}`, ['client_credentials'], 'read write', [], sourceId);
    const tok = (await r2Provider.exchangeClientCredentials(c.clientId, c.clientSecret!)).access_token;
    return await r2Provider.verifyAccessToken(tok) as unknown as AuthInfo;
  }

  test('R2-1: redaction-mutated request_id uses proven canonical UUID for single writes (one effective write), never redacted key or secret exposure, and never fabricates UUID for non-parseWriteRequestId ops', async () => {
    // Real PGLite journal proof: commit append_page with URL-query request_id, simulate lost reply, follow recovery -> 1 append only
    const home = mkdtempSync(join(tmpdir(), 'gbrain-r2-1-'));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    try {
      const auth = await makeR2Auth('1', 'r2-src');
      const dCfg = { engine: 'pglite', embedding: { provider: 'none' }, sources: { 'r2-src': { type: 'database' } }, persistence: { enabled: true } } as unknown as GBrainConfig;
      const callReal = async (tool: string, args: Record<string, unknown>) => parseRes(await dispatchToolCall(r2Engine, tool, args, {
        remote: true, transport: 'http', auth, sourceId: 'r2-src', config: dCfg, surface: 'full', allowedOps: allowedOpNames(operations, 'full'),
      }));

      // Seed page
      const seed = await callReal('put_page', { slug: 'notes/r2-append', content: '---\ntitle: R2 Append\ntype: note\n---\n\nBase.\n', request_id: 'r2-seed-1', wait_ms: 15_000 });
      expect(seed.isError).toBe(false);

      const secretQueryId = 'https://example.test/event?seq=42';
      const canonicalUuid = parseWriteRequestId(secretQueryId)!;
      const redactedWrongId = 'https://example.test/event';

      await withEnv({ GBRAIN_HOME: home, GBRAIN_SURFACE: undefined }, () => startRemoteStdioBridge(bridgeCfg, {
        installFatalHandlers: false, mcpStdio: false, eofDrainMs: 0, surface: 'full',
        transport: () => serverSide,
        lifecycle: { stdin: Object.assign(new EventEmitter(), { isTTY: true }) as never, signals: new EventEmitter() as never, log: () => {}, exit: () => {}, getParentPid: () => 1, probeWatchdog: () => false },
        list: (async () => fullTools) as never,
        forward: (async (_c: unknown, name: string, args: Record<string, unknown>) => {
          // Host actually committed the append_page before the TCP reply was lost!
          const committed = await callReal(name, args);
          expect(committed.isError).toBe(false);
          throw new RemoteMcpError('network', 'socket reset after commit', {
            mcp_url: 'https://brain.example/mcp', kind: 'unreachable', request_id: args.request_id as string, submission_status: 'unknown',
          });
        }) as never,
      }));
      const client = new Client({ name: 'r2-1-client', version: '1' }, { capabilities: {} });
      await client.connect(clientSide);
      await client.listTools();

      const lost = await client.callTool({ name: 'append_page', arguments: { slug: 'notes/r2-append', text: 'Appended exactly once.', request_id: secretQueryId } }) as CallToolResult;
      const rawText = (lost.content[0] as { text: string }).text;
      const env = JSON.parse(rawText);

      // Must NEVER expose ?seq=42 and MUST NEVER emit the redacted wrong key
      expect(rawText).not.toContain('?seq=42');
      expect(rawText).not.toContain(redactedWrongId);
      expect(env.request_id).toBe(canonicalUuid);
      expect(env.fix?.mcp).toEqual({ tool: 'get_write_request', arguments: { request_id: canonicalUuid } });

      // Follow recovery on real host: receipt lookup finds committed row AND replay does NOT duplicate text!
      const receipt = await callReal('get_write_request', env.fix.mcp.arguments);
      expect(receipt.isError).toBe(false);
      expect(receipt.body.state).toBe('committed');
      const replay = await callReal('append_page', { slug: 'notes/r2-append', text: 'Appended exactly once.', request_id: env.request_id, wait_ms: 15_000 });
      expect(replay.isError).toBe(false);
      const page = await callReal('get_page', { slug: 'notes/r2-append', include_content: true });
      const occurrences = (String(page.body.content).match(/Appended exactly once\./g) ?? []).length;
      expect(occurrences).toBe(1);

      // Non-parseWriteRequestId op (put_skill uses requireUuid) with secret-shaped non-UUID id: omit request_id, never expose secret, never emit redacted key, never fabricate canonical UUID
      const skillErr = new RemoteMcpError('network', 'socket reset', {
        mcp_url: 'https://brain.example/mcp', kind: 'unreachable', request_id: 'https://user:s3cret@example.test/skill?k=1', submission_status: 'unknown',
      });
      const skillRes = bridgeCallFailure(skillErr, 'put_skill', operationsByName['put_skill'], {
        render: { transport: 'stdio', surface: 'full', isCallable: () => true, preapproved: () => false },
        mcpUrl: 'https://brain.example/mcp', timeoutMs: 30_000,
      }, { sentRequestId: 'https://user:s3cret@example.test/skill?k=1' });
      const skillText = (skillRes.content[0] as { text: string }).text;
      const skillEnv = JSON.parse(skillText);
      expect(skillText).not.toContain('s3cret');
      expect(skillText).not.toContain('?k=1');
      expect(skillText).not.toContain('https://example.test/skill');
      expect(skillEnv.request_id).toBeUndefined();
      expect(skillEnv.retryable).toBe(false);
      expect(skillEnv.code).toBe('write_outcome_unknown');
      await client.close().catch(() => {});
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);

  test('R2-2: drops global dry_run shortcut — unknown tools and mutating ops ignoring dry_run never claim side_effects: none or retryable: true', () => {
    const err = new RemoteMcpError('network', 'socket reset', { mcp_url: 'https://brain.example/mcp', kind: 'unreachable', submission_status: 'unknown' });
    const ctx = {
      render: { transport: 'stdio' as const, surface: 'full' as const, isCallable: () => true, preapproved: () => false },
      mcpUrl: 'https://brain.example/mcp', timeoutMs: 30_000,
    };
    for (const [toolName, op] of [
      ['run_onboard', operationsByName['run_onboard']],
      ['household_add', operationsByName['household_add']],
      ['custom_unknown_mutation', undefined],
      ['append_page', operationsByName['append_page']],
    ] as const) {
      const res = bridgeCallFailure(err, toolName, op, ctx, { dryRun: true } as never);
      const env = JSON.parse((res.content[0] as { text: string }).text);
      expect(env.side_effects).not.toBe('none');
      expect(env.retryable).toBe(false);
      expect(env.code).toBe('write_outcome_unknown');
    }
  });

  test('R2-3: mixed failed+pending remember batch on verbs gives ONE coherent reconcile-first path and proves one effective write after transient refusal', async () => {
    const stored: Array<{ fact: string; id: string }> = [];
    const journal = new Map<string, { state: 'committed' | 'queued'; fact: string; id: string }>();
    let transientFailedOnce = false;
    const single = async (ctx: any, item: Record<string, unknown>) => {
      if (ctx.dryRun) return { dry_run: true };
      const reqId = String(item.request_id);
      const fact = String(item.fact);
      const existing = journal.get(reqId);
      if (existing) {
        if (existing.state === 'queued') {
          existing.state = 'committed';
          stored.push({ fact: existing.fact, id: existing.id });
        }
        return { status: 'saved', id: existing.id, state: 'committed' };
      }
      if (fact === 'Item pending') {
        journal.set(reqId, { state: 'queued', fact, id: 'f-pend' });
        const err = new OperationError('write_pending', 'still publishing', 'wait');
        err.writeError = 'write_pending';
        err.writeRequest = { request_id: reqId, state: 'queued', retry_after_ms: 1000, created_at: new Date().toISOString(), updated_at: new Date().toISOString() } as any;
        throw err;
      }
      if (fact === 'Item transient fence' && !transientFailedOnce) {
        transientFailedOnce = true;
        // Transient refusal leaves NO journal row (just like journal.ts:716 worktree_refreshing)
        throw new OperationError('worktree_refreshing', 'refreshing', 'retry');
      }
      const id = 'f-' + stored.length;
      journal.set(reqId, { state: 'committed', fact, id });
      stored.push({ fact, id });
      return { status: 'saved', id, state: 'committed' };
    };

    const items = [
      { fact: 'Item saved', provenance: 't' },
      { fact: 'Item pending', provenance: 't' },
      { fact: 'Item transient fence', provenance: 't' },
    ];
    const rootId = 'MixedBatch-Case-99';
    const first = await runRememberBatch(
      { isCallable: () => false } as any,
      { items, request_id: rootId },
      single,
      (code, msg, sug) => new OperationError(code, msg, sug),
    );
    expect(first.saved).toBe(1);
    expect(first.pending).toBe(1);
    expect(first.failed).toBe(1);
    const nextStr = String(first.next ?? '');
    expect(nextStr).not.toContain('get_write_request');
    expect(nextStr).toContain(rootId);
    // MUST NOT tell caller to BOTH send failed items in a new call with a new request_id AND replay original batch!
    expect(nextStr).not.toContain('then send only the failed items in a new remember call with a new request_id');
    expect(nextStr.toLowerCase()).toContain('reconcile');

    // Follow the ONE coherent instruction (replay exact batch with exact rootId) -> every item lands EXACTLY ONCE!
    const replay = await runRememberBatch(
      { isCallable: () => false } as any,
      { items, request_id: rootId },
      single,
      (code, msg, sug) => new OperationError(code, msg, sug),
    );
    expect(replay.saved).toBe(3);
    expect(replay.failed).toBe(0);
    expect(stored.filter(s => s.fact === 'Item saved').length).toBe(1);
    expect(stored.filter(s => s.fact === 'Item pending').length).toBe(1);
    expect(stored.filter(s => s.fact === 'Item transient fence').length).toBe(1);
  });

  test('R2-4: core bridge after tools/list never suggests applied: true (which the same bridge rejects as param_not_on_surface)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-r2-4-'));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    try {
      const rid = randomUUID();
      await withEnv({ GBRAIN_HOME: home, GBRAIN_SURFACE: undefined }, () => startRemoteStdioBridge(bridgeCfg, {
        installFatalHandlers: false, mcpStdio: false, eofDrainMs: 0, surface: 'core',
        transport: () => serverSide,
        lifecycle: { stdin: Object.assign(new EventEmitter(), { isTTY: true }) as never, signals: new EventEmitter() as never, log: () => {}, exit: () => {}, getParentPid: () => 1, probeWatchdog: () => false },
        list: (async () => fullTools) as never,
        forward: (async (_c: unknown, name: string) => {
          if (name === 'get_write_request') {
            return { content: [{ type: 'text', text: JSON.stringify({ request_id: rid, state: 'committed' }) }] } as CallToolResult;
          }
          return {
            isError: true,
            content: [{
              type: 'text',
              text: JSON.stringify({
                error: 'write_pending', code: 'write_pending', retryable: true,
                suggestion: 'Poll get_write_request with applied: true.',
                fix: { mcp: { tool: 'get_write_request', arguments: { request_id: rid } }, next: 'run' },
                write_request: { request_id: rid, state: 'queued', retry_after_ms: 1000, created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
              }),
            }],
          } as CallToolResult;
        }) as never,
      }));
      const client = new Client({ name: 'r2-4-client', version: '1' }, { capabilities: {} });
      await client.connect(clientSide);
      // Populate hostNames first — the exact condition where the old isCallable ignored args!
      await client.listTools();

      const pend = await client.callTool({ name: 'put_page', arguments: { slug: 'notes/x', content: '# X', request_id: rid } }) as CallToolResult;
      const pendEnv = JSON.parse((pend.content[0] as { text: string }).text);
      expect(pendEnv.suggestion).toContain('get_write_request');
      expect(pendEnv.suggestion).not.toContain('applied: true');

      // Verify applied: true IS rejected by core bridge, while plain get_write_request succeeds!
      const badApplied = await client.callTool({ name: 'get_write_request', arguments: { request_id: rid, applied: true } }) as CallToolResult;
      expect(badApplied.isError).toBe(true);
      expect(JSON.parse((badApplied.content[0] as { text: string }).text).code).toBe('param_not_on_surface');
      const okReceipt = await client.callTool({ name: 'get_write_request', arguments: { request_id: rid } }) as CallToolResult;
      expect(okReceipt.isError).not.toBe(true);
      await client.close().catch(() => {});
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('R2-5: verbs bridge over full host rewrites remember-batch pending next retaining exact case-sensitive root ID and omitting redacted keys', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-r2-5-'));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    try {
      await withEnv({ GBRAIN_HOME: home, GBRAIN_SURFACE: undefined }, () => startRemoteStdioBridge(bridgeCfg, {
        installFatalHandlers: false, mcpStdio: false, eofDrainMs: 0, surface: 'verbs',
        transport: () => serverSide,
        lifecycle: { stdin: Object.assign(new EventEmitter(), { isTTY: true }) as never, signals: new EventEmitter() as never, log: () => {}, exit: () => {}, getParentPid: () => 1, probeWatchdog: () => false },
        list: (async () => fullTools) as never,
        forward: (async (_c: unknown, _name: string, args: Record<string, unknown>) => {
          const root = String(args.request_id);
          const mixed = (args.items as Array<{ fact: string }>).length > 1;
          // Mirror real dispatch.ts:1470,1204 toolErrorResult framing: mixed failed+pending batches carry status:'error' AND isError:true!
          return {
            ...(mixed ? { isError: true } : {}),
            content: [{
              type: 'text',
              text: JSON.stringify({
                ...(mixed ? { status: 'error', error: 'worktree_refreshing', code: 'worktree_refreshing', message: '1 of 2 item(s) failed; 0 saved, 1 pending.' } : {}),
                protocol_version: 1,
                request_id: parseWriteRequestId(root),
                client_request_id: root,
                items: [
                  { index: 0, request_id: childRequestId(root, 0), status: 'pending', state: 'queued', retry_after_ms: 1000 },
                  ...(mixed ? [{ index: 1, request_id: childRequestId(root, 1), status: 'failed', error: { code: 'worktree_refreshing', message: 'refreshing' } }] : []),
                ],
                saved: 0,
                failed: mixed ? 1 : 0,
                pending: 1,
                partial: mixed,
                next: mixed
                  ? 'Fix each failed item as its error says, then send only the failed items in a new remember call with a new request_id (do not resend saved or pending items). Pending items are accepted and still publishing: poll get_write_request with each pending item\'s request_id; do not send them again.'
                  : 'Pending items are accepted and still publishing: poll get_write_request with each pending item\'s request_id; do not send them again.',
              }),
            }],
          } as CallToolResult;
        }) as never,
      }));
      const client = new Client({ name: 'r2-5-client', version: '1' }, { capabilities: {} });
      await client.connect(clientSide);
      await client.listTools();

      // Case-sensitive root ID preserved verbatim (child derivation is case-sensitive!)
      expect(childRequestId('BatchCase-42', 0)).not.toBe(childRequestId('batchcase-42', 0));
      const r1 = await client.callTool({ name: 'remember', arguments: { items: [{ fact: 'F1', provenance: 't' }], request_id: 'BatchCase-42' } }) as CallToolResult;
      const b1 = JSON.parse((r1.content[0] as { text: string }).text);
      expect(b1.next).not.toContain('get_write_request');
      expect(b1.next).toContain('BatchCase-42');

      // Realistic mixed failed+pending (isError: true, status: 'error') on verbs bridge: preserves error flag + exact root ID, coherent reconcile-first path, no get_write_request
      const r2 = await client.callTool({ name: 'remember', arguments: { items: [{ fact: 'F1', provenance: 't' }, { fact: 'F2', provenance: 't' }], request_id: 'BatchMixed-7' } }) as CallToolResult;
      expect(r2.isError).toBe(true);
      const b2 = JSON.parse((r2.content[0] as { text: string }).text);
      expect(b2.status).toBe('error');
      expect(b2.next).not.toContain('get_write_request');
      expect(b2.next).not.toContain('then send only the failed items in a new remember call with a new request_id');
      expect(b2.next).toContain('BatchMixed-7');
      expect(b2.next.toLowerCase()).toContain('reconcile');

      // Secret-bearing root ID on verbs bridge (both pending-only and mixed isError:true): never exposes secret or redacted wrong key in rewritten next
      const r3 = await client.callTool({ name: 'remember', arguments: { items: [{ fact: 'F1', provenance: 't' }], request_id: 'https://user:s3cret@example.test/b?seq=5' } }) as CallToolResult;
      const b3 = JSON.parse((r3.content[0] as { text: string }).text);
      expect(b3.next).not.toContain('get_write_request');
      expect(b3.next).not.toContain('s3cret');
      expect(b3.next).not.toContain('?seq=5');
      expect(b3.next).not.toContain('https://example.test/b');

      const r4 = await client.callTool({ name: 'remember', arguments: { items: [{ fact: 'F1', provenance: 't' }, { fact: 'F2', provenance: 't' }], request_id: 'https://user:s3cret@example.test/bm?seq=8' } }) as CallToolResult;
      expect(r4.isError).toBe(true);
      const b4 = JSON.parse((r4.content[0] as { text: string }).text);
      expect(b4.status).toBe('error');
      expect(b4.next).not.toContain('get_write_request');
      expect(b4.next).not.toContain('s3cret');
      expect(b4.next).not.toContain('?seq=8');
      expect(b4.next).not.toContain('https://example.test/bm');
      await client.close().catch(() => {});
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('R2-eof-drain: stdin EOF drain-expired logs use safe equivalent recovery identity and never emit sensitive raw IDs or unjournaled batch roots', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-r2-eof-'));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const logs: string[] = [];
    const exits: number[] = [];
    const stdin = Object.assign(new EventEmitter(), { isTTY: false });
    let releaseCalls!: () => void;
    const gate = new Promise<void>(r => { releaseCalls = r; });
    try {
      await withEnv({ GBRAIN_HOME: home, GBRAIN_SURFACE: undefined }, () => startRemoteStdioBridge(bridgeCfg, {
        installFatalHandlers: false, mcpStdio: false, eofDrainMs: 25, surface: 'full',
        transport: () => serverSide,
        lifecycle: { stdin: stdin as never, signals: new EventEmitter() as never, log: (m: string) => { logs.push(m); }, exit: (c?: number) => { exits.push(c ?? 0); }, getParentPid: () => 1, probeWatchdog: () => false },
        list: (async () => fullTools) as never,
        forward: (async () => { await gate; return { content: [{ type: 'text', text: '{}' }] } as CallToolResult; }) as never,
      }));
      const client = new Client({ name: 'r2-eof-client', version: '1' }, { capabilities: {} });
      await client.connect(clientSide);
      await client.listTools();

      const p1 = client.callTool({ name: 'append_page', arguments: { slug: 'notes/eof', text: 'x', request_id: 'https://example.test/event?seq=42' } }).catch(() => {});
      const p2 = client.callTool({ name: 'remember', arguments: { items: [{ fact: 'EOF batch', provenance: 't' }], request_id: 'EofBatch-Case-9' } }).catch(() => {});
      const p3 = client.callTool({ name: 'put_pages', arguments: { pages: [{ slug: 'notes/p', content: '# P' }], request_id: 'EofPages-Case-3' } }).catch(() => {});
      const p4 = client.callTool({ name: 'put_skill', arguments: { name: 's', pack_id: 'p', expected_revision: null, files: [], request_id: 'https://user:s3cret@example.test/skill?k=1' } }).catch(() => {});
      // Let all 4 calls enter in-flight writes map before triggering EOF
      // gstack-timing-ok: yields event loop so in-memory transport delivers the 4 calls into the bridge writes map before stdin EOF
      await new Promise(r => setTimeout(r, 30));
      stdin.emit('end');
      // gstack-timing-ok: bounded wait for 25ms eofDrainMs expiration to invoke onDrainExpired
      await new Promise(r => setTimeout(r, 120));
      releaseCalls();
      await Promise.allSettled([p1, p2, p3, p4]);
      await client.close().catch(() => {});

      const joined = logs.join('\n');
      expect(joined).toContain('code=write_outcome_unknown');
      // 1. append_page secret-query ID: never raw ?seq=42 or stripped wrong URL; emits canonical journal UUID
      expect(joined).not.toContain('?seq=42');
      expect(joined).not.toContain('https://example.test/event');
      expect(joined).toContain(parseWriteRequestId('https://example.test/event?seq=42')!);
      // 2. remember(items): never gbrain write-request on unjournaled batch root; uses recorded child UUID
      expect(joined).not.toContain('gbrain write-request -- EofBatch-Case-9');
      expect(joined).toContain(childRequestId('EofBatch-Case-9', 0));
      // 3. put_pages: never gbrain write-request on unjournaled batch root; uses put_pages or child UUID
      expect(joined).not.toContain('gbrain write-request -- EofPages-Case-3');
      expect(joined).toContain(pageBatchChildRequestId(parseWriteRequestId('EofPages-Case-3')!, 0));
      // 4. put_skill secret-bearing non-UUID: never leaks s3cret, ?k=1, or stripped wrong URL
      expect(joined).not.toContain('s3cret');
      expect(joined).not.toContain('?k=1');
      expect(joined).not.toContain('https://example.test/skill');
    } finally {
      releaseCalls();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('R2-6: lost reply to put_pages and remember(items) points at executable batch/child receipt lookups, never get_write_request on unjournaled batch root', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-r2-6-'));
    try {
      const auth = await makeR2Auth('6', 'r2-6-src');
      const dCfg = { engine: 'pglite', embedding: { provider: 'none' }, sources: { 'r2-6-src': { type: 'database' } }, persistence: { enabled: true } } as unknown as GBrainConfig;
      const callReal = async (tool: string, args: Record<string, unknown>) => parseRes(await dispatchToolCall(r2Engine, tool, args, {
        remote: true, transport: 'http', auth, sourceId: 'r2-6-src', config: dCfg, surface: 'full', allowedOps: allowedOpNames(operations, 'full'),
      }));

      // Start full bridge that executes real write then throws lost-reply RemoteMcpError
      const [fClientSide, fServerSide] = InMemoryTransport.createLinkedPair();
      await withEnv({ GBRAIN_HOME: home, GBRAIN_SURFACE: undefined }, () => startRemoteStdioBridge(bridgeCfg, {
        installFatalHandlers: false, mcpStdio: false, eofDrainMs: 0, surface: 'full',
        transport: () => fServerSide,
        lifecycle: { stdin: Object.assign(new EventEmitter(), { isTTY: true }) as never, signals: new EventEmitter() as never, log: () => {}, exit: () => {}, getParentPid: () => 1, probeWatchdog: () => false },
        list: (async () => fullTools) as never,
        forward: (async (_c: unknown, name: string, args: Record<string, unknown>) => {
          const committed = await callReal(name, args);
          expect(committed.isError).toBe(false);
          throw new RemoteMcpError('network', 'socket reset after batch commit', {
            mcp_url: 'https://brain.example/mcp', kind: 'unreachable', request_id: args.request_id as string, submission_status: 'unknown',
          });
        }) as never,
      }));
      const fClient = new Client({ name: 'r2-6-full', version: '1' }, { capabilities: {} });
      await fClient.connect(fClientSide);
      await fClient.listTools();

      // 6a: put_pages lost reply -> fix.mcp is put_pages {request_id}, NOT get_write_request on batch root!
      const pbId = 'PagesBatch-Case-1';
      const pbLost = await fClient.callTool({
        name: 'put_pages',
        arguments: { request_id: pbId, pages: [{ slug: 'notes/r2-batch-a', content: '---\ntitle: A\ntype: note\n---\n\nBody A.\n' }] },
      }) as CallToolResult;
      const pbEnv = JSON.parse((pbLost.content[0] as { text: string }).text);
      expect(pbEnv.code).toBe('write_outcome_unknown');
      expect(pbEnv.fix?.mcp).toEqual({ tool: 'put_pages', arguments: { request_id: pbId } });
      expect(pbEnv.child_request_ids).toEqual([pageBatchChildRequestId(parseWriteRequestId(pbId)!, 0)]);
      // Prove batch root fails get_write_request while fix.mcp succeeds!
      const rootMiss = await callReal('get_write_request', { request_id: pbId });
      expect(rootMiss.isError).toBe(true);
      expect(rootMiss.body.code).toBe('not_found');
      const pbLookup = await callReal(pbEnv.fix.mcp.tool, pbEnv.fix.mcp.arguments);
      expect(pbLookup.isError).toBe(false);
      expect(pbLookup.body.state).toBe('committed');

      // 6b: put_pages with URL-secret request_id -> zero secret exposure, canonical UUID in put_pages lookup succeeds!
      const pbSecretId = 'https://user:s3cret@example.test/pb?seq=9';
      const pbSecretCanon = parseWriteRequestId(pbSecretId)!;
      const pbSecretLost = await fClient.callTool({
        name: 'put_pages',
        arguments: { request_id: pbSecretId, pages: [{ slug: 'notes/r2-batch-s', content: '---\ntitle: S\ntype: note\n---\n\nBody S.\n' }] },
      }) as CallToolResult;
      const pbSecretText = (pbSecretLost.content[0] as { text: string }).text;
      const pbSecretEnv = JSON.parse(pbSecretText);
      expect(pbSecretText).not.toContain('s3cret');
      expect(pbSecretText).not.toContain('?seq=9');
      expect(pbSecretText).not.toContain('https://example.test/pb');
      expect(pbSecretEnv.fix?.mcp).toEqual({ tool: 'put_pages', arguments: { request_id: pbSecretCanon } });
      const pbSecretLookup = await callReal(pbSecretEnv.fix.mcp.tool, pbSecretEnv.fix.mcp.arguments);
      expect(pbSecretLookup.isError).toBe(false);
      expect(pbSecretLookup.body.state).toBe('committed');

      // 6c: remember(items) lost reply on full -> fix.mcp checks ACTUAL recorded child ID, NOT batch root!
      const remBatchId = 'RememberBatch-Case-7';
      const remChild0 = childRequestId(remBatchId, 0);
      const remChild1 = childRequestId(remBatchId, 1);
      const remLost = await fClient.callTool({
        name: 'remember',
        arguments: { request_id: remBatchId, provenance: 'r2-6', items: [{ fact: 'R2 batch fact alpha' }, { fact: 'R2 batch fact beta' }] },
      }) as CallToolResult;
      const remEnv = JSON.parse((remLost.content[0] as { text: string }).text);
      expect(remEnv.code).toBe('write_outcome_unknown');
      expect(remEnv.child_request_ids).toEqual([remChild0, remChild1]);
      expect(remEnv.fix?.mcp).toEqual({ tool: 'get_write_request', arguments: { request_id: remChild0 } });
      const remRootMiss = await callReal('get_write_request', { request_id: remBatchId });
      expect(remRootMiss.isError).toBe(true);
      const remChildHit = await callReal(remEnv.fix.mcp.tool, remEnv.fix.mcp.arguments);
      expect(remChildHit.isError).toBe(false);
      expect(remChildHit.body.state).toBe('committed');

      // 6d: remember(items) with URL-secret request_id -> zero secrets, no redacted root, actual child UUIDs derived from exact original spelling!
      const remSecretId = 'https://user:s3cret@example.test/rb?seq=11';
      const remSecretChild0 = childRequestId(remSecretId, 0);
      const remSecretLost = await fClient.callTool({
        name: 'remember',
        arguments: { request_id: remSecretId, provenance: 'r2-6-s', items: [{ fact: 'R2 secret batch fact' }] },
      }) as CallToolResult;
      const remSecretText = (remSecretLost.content[0] as { text: string }).text;
      const remSecretEnv = JSON.parse(remSecretText);
      expect(remSecretText).not.toContain('s3cret');
      expect(remSecretText).not.toContain('?seq=11');
      expect(remSecretText).not.toContain('https://example.test/rb');
      expect(remSecretEnv.request_id).toBeUndefined();
      expect(remSecretEnv.child_request_ids).toEqual([remSecretChild0]);
      expect(remSecretEnv.fix?.mcp).toEqual({ tool: 'get_write_request', arguments: { request_id: remSecretChild0 } });
      const remSecretHit = await callReal(remSecretEnv.fix.mcp.tool, remSecretEnv.fix.mcp.arguments);
      expect(remSecretHit.isError).toBe(false);
      expect(remSecretHit.body.state).toBe('committed');

      // Private replay with original unmodified request_id commits zero duplicates!
      const remReplay = await callReal('remember', { request_id: remSecretId, provenance: 'r2-6-s', items: [{ fact: 'R2 secret batch fact' }] });
      expect(remReplay.isError).toBe(false);
      const cnt = await r2Engine.executeRaw<{ n: string }>("SELECT COUNT(*)::text AS n FROM facts WHERE fact = 'R2 secret batch fact'");
      expect(Number(cnt[0]?.n ?? 0)).toBe(1);

      await fClient.close().catch(() => {});
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);

  test('R2-strict-wait_ms: verifies strict_params schema vs server dispatch on narrowed surfaces and keeps guidance aligned without expanding surfaces', async () => {
    // Ground truth under strictParams: true (additionalProperties: false):
    // - verbs does NOT run starterParams, so remember/forget DO list wait_ms in strict schema;
    // - core/starter run starterParams, so put_page lists wait_ms while remember/forget/edit_page/capture/add_timeline_entry omit wait_ms from strict schema (client-side strict validators reject unlisted wait_ms there, while server-side dispatch accepts it via STARTER_CALLABLE_PARAMS);
    // - full lists wait_ms on all 6 ops.
    const strictBySurface = (surface: McpSurface) => new Map(
      buildToolDefs(filterOpsForSurface(operations, surface), { strictParams: true }).map(d => [d.name, d]),
    );
    const verbsStrict = strictBySurface('verbs');
    const coreStrict = strictBySurface('core');
    const starterStrict = strictBySurface('starter');
    const fullStrict = strictBySurface('full');

    expect(verbsStrict.get('remember')!.inputSchema.additionalProperties).toBe(false);
    expect('wait_ms' in verbsStrict.get('remember')!.inputSchema.properties).toBe(true);
    expect('wait_ms' in verbsStrict.get('forget')!.inputSchema.properties).toBe(true);
    expect('wait_ms' in coreStrict.get('put_page')!.inputSchema.properties).toBe(true);
    expect('wait_ms' in coreStrict.get('remember')!.inputSchema.properties).toBe(false);
    expect('wait_ms' in coreStrict.get('edit_page')!.inputSchema.properties).toBe(false);
    expect('wait_ms' in starterStrict.get('put_page')!.inputSchema.properties).toBe(true);
    expect('wait_ms' in starterStrict.get('remember')!.inputSchema.properties).toBe(false);
    expect('wait_ms' in starterStrict.get('capture')!.inputSchema.properties).toBe(false);
    for (const opName of ['put_page', 'edit_page', 'capture', 'add_timeline_entry', 'remember', 'forget'] as const) {
      expect('wait_ms' in fullStrict.get(opName)!.inputSchema.properties).toBe(true);
    }

    // Server-side dispatch with mcp.strict_params='reject' accepts wait_ms on core remember (via STARTER_CALLABLE_PARAMS) while rejecting unknown params
    const auth = await makeR2Auth('sp', 'sp-src');
    const strictCfg = { engine: 'pglite', embedding: { provider: 'none' }, mcp: { strict_params: 'reject' }, sources: { 'sp-src': { type: 'database' } }, persistence: { enabled: true } } as unknown as GBrainConfig;
    const okWait = parseRes(await dispatchToolCall(r2Engine, 'remember', { fact: 'Strict server wait ok', provenance: 'sp', request_id: 'sp-wait-1', wait_ms: 5_000 }, {
      remote: true, transport: 'http', auth, sourceId: 'sp-src', config: strictCfg, surface: 'core', allowedOps: allowedOpNames(operations, 'core'),
    }));
    expect(okWait.isError).toBe(false);
    const badUnknown = parseRes(await dispatchToolCall(r2Engine, 'remember', { fact: 'Strict bad', provenance: 'sp', bogus_param: 1 }, {
      remote: true, transport: 'http', auth, sourceId: 'sp-src', config: strictCfg, surface: 'core', allowedOps: allowedOpNames(operations, 'core'),
    }));
    expect(badUnknown.isError).toBe(true);
    expect(badUnknown.body.error).toBe('invalid_params');

    // Guidance MUST qualify wait_ms as conditional ("where listed" / "if listed") on narrowed surfaces instead of expanding surfaces or bypassing strict_params
    const verbsOps = new Set(filterOpsForSurface(operations, 'verbs').map(o => o.name));
    const coreOps = new Set(filterOpsForSurface(operations, 'core').map(o => o.name));
    const starterOps = new Set(filterOpsForSurface(operations, 'starter').map(o => o.name));
    const remVerbsDesc = renderToolDescription('remember', operationsByName['remember']!.description, n => verbsOps.has(n));
    const fgtVerbsDesc = renderToolDescription('forget', operationsByName['forget']!.description, n => verbsOps.has(n));
    expect(remVerbsDesc).toContain('if listed');
    expect(fgtVerbsDesc).toContain('if listed');

    for (const opsSet of [coreOps, starterOps]) {
      const instr = buildMcpInstructions({ tools: { callable: n => opsSet.has(n) } });
      const writing = instr.split('\n').find(l => l.includes('Writing:')) ?? '';
      expect(writing).toContain('where listed');
    }
  }, 60_000);
});

