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
import { startRemoteStdioBridge } from '../src/mcp/remote-bridge.ts';
import { bridgeCallFailure } from '../src/mcp/remote-bridge-errors.ts';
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

  test('bridge rewrites received pending results for bridge-minted IDs and narrowed surfaces, keeps printable IDs, and keeps dry_run lost responses retryable', async () => {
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

      // Dry-run lost response -> retryable: true, side_effects: none (NOT write_outcome_unknown!)
      const dryLost = await client.callTool({ name: 'remember', arguments: { fact: 'Dry lost', dry_run: true } }) as CallToolResult;
      const dryEnv = JSON.parse((dryLost.content[0] as { text: string }).text);
      expect(dryEnv.retryable).toBe(true);
      expect(dryEnv.side_effects).toBe('none');
      expect(dryEnv.code).not.toBe('write_outcome_unknown');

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
