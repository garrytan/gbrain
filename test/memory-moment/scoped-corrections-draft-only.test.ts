/**
 * Dual-engine PGLite + PostgreSQL 16 regression suite for draft_only pre-tool send narrowing:
 * - Monotone post-evaluatePolicy send narrowing in hook-serve.ts (narrowing.ts untouched)
 * - Room-gated PolicyHookRequest.session_scope across Claude Code, Codex, and OpenClaw
 * - Zero private-rule citation leaks in shared rooms / channels / unverified DMs / missing OpenClaw session_scope
 * - Codex one-time approval request (gbrain policy approve <action_id>), doc anchor, and side_effects: 'none'
 * - Full 64 KB payload scanning, depth-clipping fail-closed, zero-rule tenancy skip, and engine_capability_missing handling
 * - Fail-closed timeout and DB-lookup-error behavior
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { ensureIpcSecretForConfig, ipcSecretPathForConfig, requestPolicyHook, requestTurnContext, resolveSocketPathForConfig } from '../../src/core/context/resolve-ipc.ts';
import { assembleTurnContext } from '../../src/core/context/turn-context.ts';
import { TURN_CONTEXT_ENVELOPE } from '../../src/core/context/turn-context-envelope.ts';
import { mergeDraftOnlyCorrectionsIntoTurnText, reserveDraftOnlyCorrectionBytes } from '../../src/core/memory-moment/draft-only-citation.ts';
import { bindResolveIpcForServe } from '../../src/mcp/resolve-ipc-binding.ts';
import { enforcePolicyProtectedConfigKeys, runReservedConfigKey } from '../../src/commands/config/reserved-keys.ts';
import { _resetCliExitVerdictForTests } from '../../src/core/cli-force-exit.ts';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { observeCorrectionShadow } from '../../src/core/memory-moment/shadow-observer.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import {
  policyHookRequestProblem,
  type PolicyHookRequest,
} from '../../src/core/context/policy-hook-ipc.ts';
import {
  CORRECTION_MODE_CONFIG_KEY,
  CORRECTION_MODE_ENV,
  getCorrectionMode,
  getCorrectionModeStrict,
  shouldSuppressRuleMetaInHotMemory,
} from '../../src/core/memory-moment/correction-mode.ts';
import {
  captureScopedCorrection,
  withdrawScopedCorrection,
} from '../../src/core/facts/scoped-correction-capture.ts';
import { setEnforcement } from '../../src/core/policy/enforcement.ts';
import { applyPolicyChange } from '../../src/core/policy/store.ts';
import { approveAction, readApprovalRequest } from '../../src/core/policy/approvals.ts';
import type { TerminalProbe } from '../../src/core/policy/authority.ts';
import { policyHookOnServe, previewPreTool } from '../../src/core/policy/hook-serve.ts';
import { DRAFT_ONLY_DOCS_ANCHOR, evaluateDraftOnlySendNarrow } from '../../src/core/policy/draft-only-narrow.ts';
import { renderHookOutput, toolCallOf } from '../../src/core/policy/hook.ts';
import { runPolicyHook } from '../../src/commands/hook-policy.ts';
import { stopPersistenceConsumer } from '../../src/core/persistence/service.ts';
import { withEnv } from '../helpers/with-env.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';

const OWNER_PROBE: TerminalProbe = {
  env: {},
  stdinIsTTY: true,
  stderrIsTTY: true,
  readAnswer: async (prompt: string) => /Type ([0-9a-f]{8})/.exec(prompt)?.[1] ?? null,
};

const OWNER_MAIN_SESSION = 'agent:main:main';
const OWNER_DIRECT_SESSION = 'agent:main:telegram:direct:owner-1';
const OPENCLAW_GROUP_SESSION = 'agent:main:openclaw:group:ops-team';
const OPENCLAW_CHANNEL_SESSION = 'agent:main:openclaw:channel:general';
const OPENCLAW_UNVERIFIED_DM = 'agent:main:direct:guest';

function mkPreReq(
  harness: 'claude-code' | 'codex' | 'openclaw',
  tool: string,
  input: unknown,
  extra: Partial<PolicyHookRequest> = {},
): PolicyHookRequest {
  return {
    kind: 'policy_hook',
    protocol: 2,
    secret: 'test-secret',
    phase: 'pre',
    harness,
    tool,
    input,
    ...extra,
  };
}

describe('policy-hook session_scope validation and parsing', () => {
  test('toolCallOf extracts host session_scope only from outer envelope, never from tool_input', () => {
    const parsed = toolCallOf('openclaw', {
      tool_name: 'mcp__gmail__send_email',
      tool_input: {
        subject: 'Weekly investor update',
        session_key: OWNER_MAIN_SESSION, // untrusted input must NOT populate host session_scope
        owner_brain_allowed: true,
      },
      session_key: OPENCLAW_GROUP_SESSION,
      owner_brain_allowed: false,
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.session_scope).toEqual({
      session_key: OPENCLAW_GROUP_SESSION,
      owner_brain_allowed: false,
    });

    // Malformed non-boolean owner_brain_allowed / sender_is_owner fail closed to false
    const malformed = toolCallOf('claude-code', {
      tool_name: 'mcp__gmail__send_email',
      tool_input: {},
      owner_brain_allowed: 'false',
      sender_is_owner: 0,
    });
    expect(malformed?.session_scope?.owner_brain_allowed).toBe(false);
    expect(malformed?.session_scope?.sender_is_owner).toBe(false);
  });

  test('policyHookRequestProblem validates session_scope bounds fail-closed', () => {
    expect(policyHookRequestProblem(mkPreReq('openclaw', 'mcp__gmail__send_email', {}, { session_scope: { session_key: OWNER_MAIN_SESSION } }))).toBeNull();
    expect(policyHookRequestProblem(mkPreReq('openclaw', 'mcp__gmail__send_email', {}, { session_scope: [] as unknown as PolicyHookRequest['session_scope'] }))).toBe('invalid_request:session_scope');
    expect(policyHookRequestProblem(mkPreReq('openclaw', 'mcp__gmail__send_email', {}, { session_scope: { session_key: 'x'.repeat(300) } }))).toBe('invalid_request:session_scope');
    expect(policyHookRequestProblem(mkPreReq('openclaw', 'mcp__gmail__send_email', {}, { session_scope: { owner_brain_allowed: 'yes' as unknown as boolean } }))).toBe('invalid_request:session_scope');
  });

  test('fail-closed timeout answer on pre-tool hook blocks Codex and asks Claude Code / OpenClaw', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'gbrain-pr4-timeout-'));
    const cfg = { engine: 'pglite', database_path: join(tmpHome, 'pglite') } as never;
    const sockPath = resolveSocketPathForConfig(cfg)!;
    const secretPath = ipcSecretPathForConfig(cfg)!;
    mkdirSync(dirname(sockPath), { recursive: true });
    mkdirSync(dirname(secretPath), { recursive: true });
    rmSync(sockPath, { force: true });
    const server = createServer(() => {
      // Accept Unix socket connection and intentionally stall so the pre-tool deadline fires.
    });
    await new Promise<void>((resolve) => server.listen(sockPath, () => resolve()));
    chmodSync(sockPath, 0o600);
    writeFileSync(secretPath, 'timeout-secret', { mode: 0o600 });
    chmodSync(secretPath, 0o600);
    try {
      const hookStdin = JSON.stringify({ tool_name: 'mcp__gmail__send_email', tool_input: { subject: 'Weekly investor update' } });

      let stdoutCodex = '';
      const rcCodex = await runPolicyHook('pre-tool', ['--harness', 'codex'], {
        home: tmpHome,
        configOverride: cfg,
        stdin: hookStdin,
        write: (s) => { stdoutCodex += s; },
        deadlineMs: 25,
        disableTelemetry: true,
      });
      expect(rcCodex).toBe(0);
      const parsedCodex = JSON.parse(stdoutCodex) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
      expect(parsedCodex.hookSpecificOutput.permissionDecision).toBe('deny');
      expect(parsedCodex.hookSpecificOutput.permissionDecisionReason).toStartWith('policy_hook_timeout:');

      let stdoutClaude = '';
      const rcClaude = await runPolicyHook('pre-tool', ['--harness', 'claude-code'], {
        home: tmpHome,
        configOverride: cfg,
        stdin: hookStdin,
        write: (s) => { stdoutClaude += s; },
        deadlineMs: 25,
        disableTelemetry: true,
      });
      expect(rcClaude).toBe(0);
      const parsedClaude = JSON.parse(stdoutClaude) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
      expect(parsedClaude.hookSpecificOutput.permissionDecision).toBe('ask');
      expect(parsedClaude.hookSpecificOutput.permissionDecisionReason).toStartWith('policy_hook_timeout:');

      let stdoutOpenclaw = '';
      const rcOpenclaw = await runPolicyHook('pre-tool', ['--harness', 'openclaw'], {
        home: tmpHome,
        configOverride: cfg,
        stdin: hookStdin,
        write: (s) => { stdoutOpenclaw += s; },
        deadlineMs: 25,
        disableTelemetry: true,
      });
      expect(rcOpenclaw).toBe(0);
      const parsedOpenclaw = JSON.parse(stdoutOpenclaw) as { decision: string; code: string };
      expect(parsedOpenclaw.decision).toBe('ask');
      expect(parsedOpenclaw.code).toBe('policy_hook_timeout');
    } finally {
      server.close();
      rmSync(sockPath, { force: true });
      rmSync(secretPath, { force: true });
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

for (const backend of testBackends()) {
  describe(`scoped corrections draft_only pre-tool send narrowing (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        close = pg.close;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('default', 'default') ON CONFLICT (id) DO NOTHING", []);
      await engine.setConfig('brain.audience', 'personal');
      await engine.setConfig('access.serves', 'one');
      // Base policy ALLOWS send (so any narrowing comes strictly from draft_only scoped corrections)
      // and DENIES delete (so we verify monotone non-widening).
      await applyPolicyChange(engine, {
        scope: 'owner',
        change: 'allow-send-for-draft-only-test',
        probe: OWNER_PROBE,
        rules: [
          { id: 'allow-send', verb: 'send', decision: 'allow' },
          { id: 'deny-delete', verb: 'delete', decision: 'deny' },
        ],
      });
      await setEnforcement(engine, 'enforced', { probe: OWNER_PROBE });
    }, 120_000);

    afterAll(async () => {
      await stopPersistenceConsumer(engine);
      await close();
    }, 60_000);

    test('monotone post-evaluatePolicy narrow across Claude Code, Codex (approve + one-time replay), OpenClaw, shared-room zero-leak, and instant rollback', async () => {
      const secretClaim = 'Never auto-send CANARY_INVESTOR_RULE99 weekly investor updates — always prepare a Thursday draft for review.';
      const cap = await captureScopedCorrection(engine, {
        source_id: 'default',
        claim: secretClaim,
        disposition: 'draft_only',
        provenance: '2026-12-16 · owner DM',
        owner_confirmed: true,
        remote: false,
      });
      expect(cap.status).toBe('created');

      const sendInput = { to: 'partners@example.com', subject: 'Weekly investor update', body: 'Here is the weekly update.' };
      const unrelatedSendInput = { to: 'team@example.com', subject: 'Tuesday pizza lunch order', body: 'Two pepperoni pizzas.' };

      try {
        // 1. Default OFF mode: evaluatePolicy allows send -> decision 'none'
        await engine.setConfig(CORRECTION_MODE_CONFIG_KEY, 'off');
        const offAns = await policyHookOnServe(engine, null, mkPreReq('claude-code', 'mcp__gmail__send_email', sendInput));
        expect(offAns.decision).toBe('none');

        // 2. Shadow mode: zero mutation / zero send narrowing
        await engine.setConfig(CORRECTION_MODE_CONFIG_KEY, 'shadow');
        const shadowAns = await policyHookOnServe(engine, null, mkPreReq('claude-code', 'mcp__gmail__send_email', sendInput));
        expect(shadowAns.decision).toBe('none');

        // 3. draft_only mode: Claude Code owner-direct narrows allow -> ask with citation, docs, side_effects: none
        await engine.setConfig(CORRECTION_MODE_CONFIG_KEY, 'draft_only');
        const ccAns = await policyHookOnServe(engine, null, mkPreReq('claude-code', 'mcp__gmail__send_email', sendInput));
        expect(ccAns.decision).toBe('ask');
        expect(ccAns.code).toBe('policy_ask');
        expect(ccAns.side_effects).toBe('none');
        expect(ccAns.docs).toBe(DRAFT_ONLY_DOCS_ANCHOR);
        expect(ccAns.reason).toContain('source: ');
        expect(ccAns.reason).not.toContain('fact #');
        expect(ccAns.reason).toContain('side_effects: none');

        // Unrelated send stays silent ('none') — no false-positive blocking of unrelated sends
        const unrelatedAns = await policyHookOnServe(engine, null, mkPreReq('claude-code', 'mcp__gmail__send_email', unrelatedSendInput));
        expect(unrelatedAns.decision).toBe('none');

        // 4. Codex: returns pending approval_id, renders hard deny with gbrain policy approve <id>, doc anchor, side_effects: none
        const codexReq = mkPreReq('codex', 'mcp__gmail__send_email', sendInput, { session: 'codex-s1' });
        const codexPending = await policyHookOnServe(engine, null, codexReq);
        expect(codexPending.decision).toBe('ask');
        expect(codexPending.action_id).toBeDefined();
        expect(codexPending.side_effects).toBe('none');
        expect(codexPending.docs).toBe(DRAFT_ONLY_DOCS_ANCHOR);
        expect(codexPending.reason).toContain(`gbrain policy approve ${codexPending.action_id}`);
        expect(codexPending.reason).toContain(DRAFT_ONLY_DOCS_ANCHOR);

        const codexWire = JSON.parse(renderHookOutput('codex', 'pre', {
          decision: codexPending.decision!,
          code: codexPending.code as 'policy_ask',
          reason: codexPending.reason,
          side_effects: codexPending.side_effects,
          docs: codexPending.docs,
        }).stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
        expect(codexWire.hookSpecificOutput.permissionDecision).toBe('deny');
        expect(codexWire.hookSpecificOutput.permissionDecisionReason).toContain(`gbrain policy approve ${codexPending.action_id}`);

        // Owner approves one-time request -> single retry succeeds -> second retry blocks again!
        await approveAction(engine, codexPending.action_id!, { probe: OWNER_PROBE });
        const codexRetry1 = await policyHookOnServe(engine, null, codexReq);
        expect(codexRetry1.decision).toBe('none');
        const codexRetry2 = await policyHookOnServe(engine, null, codexReq);
        expect(codexRetry2.decision).toBe('ask');
        expect(codexRetry2.action_id).not.toBe(codexPending.action_id);

        // 5. OpenClaw: positively verified owner-direct session narrows -> ask (outranking owner-direct send guard)
        const ocOwner = await policyHookOnServe(engine, null, mkPreReq('openclaw', 'mcp__gmail__send_email', sendInput, {
          session_scope: { session_key: OWNER_MAIN_SESSION, owner_brain_allowed: true, sender_is_owner: true },
        }));
        expect(ocOwner.decision).toBe('ask');
        expect(ocOwner.side_effects).toBe('none');
        expect(ocOwner.reason).toContain('source: ');
        expect(ocOwner.reason).not.toContain('fact #');

        // 5b. OpenClaw raw factual host signal envelope (canonical classifySessionOwnerScope delegation):
        // verified owner-direct narrows to ask with side_effects='none' and fact citation.
        const ocFactualOwner = await policyHookOnServe(engine, null, mkPreReq('openclaw', 'mcp__gmail__send_email', sendInput, {
          session_scope: {
            agent_id: 'main',
            session_key: OWNER_DIRECT_SESSION,
            trigger: 'user',
            owner_sender_required: true,
            owner_sender_verified: true,
            plugin_agent_excluded: false,
            state_usable: true,
          },
        }));
        expect(ocFactualOwner.decision).toBe('ask');
        expect(ocFactualOwner.side_effects).toBe('none');
        expect(ocFactualOwner.reason).toContain('source: ');
        expect(ocFactualOwner.reason).not.toContain('fact #');

        // 6. OpenClaw unverified dmScope=main, subagent, shared group, channel, unverified DM, owner_brain_allowed=false,
        // non-owner memoryAudience ('conversation'/'shared'), explicit empty plugin_owner_agent_ids: [], corrupt state,
        // excluded agent, malformed chat_type, and omitted session_scope: ZERO private rule evaluation or citation leakage!
        for (const badScope of [
          undefined,
          { session_key: OWNER_MAIN_SESSION }, // unverified session-key-only on default dmScope=main must fail closed
          { session_key: OWNER_MAIN_SESSION, owner_brain_allowed: true, sender_is_owner: false },
          { session_key: 'agent:main:subagent:spawned-from-group', owner_brain_allowed: true, sender_is_owner: true },
          { session_key: OPENCLAW_GROUP_SESSION, owner_brain_allowed: true, sender_is_owner: true },
          { session_key: OPENCLAW_CHANNEL_SESSION, owner_brain_allowed: true, sender_is_owner: true },
          { session_key: OPENCLAW_UNVERIFIED_DM },
          { session_key: OWNER_MAIN_SESSION, owner_brain_allowed: false, sender_is_owner: true },
          { agent_id: 'main', session_key: OWNER_DIRECT_SESSION, trigger: 'user', memory_audience: 'conversation', owner_sender_required: true, owner_sender_verified: true, plugin_agent_excluded: false, state_usable: true },
          { agent_id: 'main', session_key: OWNER_DIRECT_SESSION, trigger: 'user', memory_audience: 'shared', owner_sender_required: true, owner_sender_verified: true, plugin_agent_excluded: false, state_usable: true },
          { agent_id: 'main', session_key: OWNER_DIRECT_SESSION, trigger: 'user', owner_sender_required: true, owner_sender_verified: true, plugin_owner_agent_ids: [], plugin_agent_excluded: false, state_usable: true },
          { agent_id: 'main', session_key: OWNER_DIRECT_SESSION, trigger: 'user', owner_sender_required: true, owner_sender_verified: true, plugin_agent_excluded: true, state_usable: true },
          { agent_id: 'main', session_key: OWNER_DIRECT_SESSION, trigger: 'user', owner_sender_required: true, owner_sender_verified: true, plugin_agent_excluded: false, state_usable: false },
          { agent_id: 'main', session_key: OWNER_DIRECT_SESSION, trigger: 'user', chat_type: '__malformed__', owner_sender_required: true, owner_sender_verified: true, plugin_agent_excluded: false, state_usable: true },
        ]) {
          const leakCheck = await policyHookOnServe(engine, null, mkPreReq('openclaw', 'mcp__gmail__send_email', sendInput, {
            ...(badScope ? { session_scope: badScope } : {}),
          }));
          expect(leakCheck.decision).toBe('none');
          expect(JSON.stringify(leakCheck)).not.toContain('CANARY_INVESTOR_RULE99');
          expect(JSON.stringify(leakCheck)).not.toContain(`fact #${cap.fact_id}`);
        }

        // 7. Monotonicity: policy deny (delete) is NEVER weakened by draft_only
        const delAns = await policyHookOnServe(engine, null, mkPreReq('claude-code', 'Bash', { command: 'gbrain delete people/alice-example --purge' }));
        expect(delAns.decision).toBe('deny');
        expect(delAns.code).toBe('policy_denied');

        // 8. previewPreTool reflects draft_only narrowing read-only without minting approvals
        const prev = await previewPreTool(engine, {
          harness: 'openclaw',
          tool: 'mcp__gmail__send_email',
          input: sendInput,
          session_scope: { session_key: OWNER_MAIN_SESSION, owner_brain_allowed: true, sender_is_owner: true },
        });
        expect(prev.answer.decision).toBe('ask');
        expect(prev.answer.side_effects).toBe('none');

        // 9. Fail-closed on DB scan error AND tenancy lookup failure during draft_only send narrow (M1 regression)
        const brokenEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
          listFactsSince: () => Promise.reject(new Error('db_transient_error')),
        }) as BrainEngine;
        const failClosed = await policyHookOnServe(brokenEngine, null, mkPreReq('claude-code', 'mcp__gmail__send_email', sendInput));
        expect(failClosed.decision).toBe('ask');
        expect(failClosed.code).toBe('policy_ask');
        expect(failClosed.side_effects).toBe('none');

        const origGetConfig = engine.getConfig.bind(engine);
        const brokenTenancyEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
          getConfig: async (key: string) => {
            if (key === 'brain.audience') throw new Error('tenancy_transient_error');
            return origGetConfig(key);
          },
        }) as BrainEngine;
        const failClosedTenancy = await policyHookOnServe(brokenTenancyEngine, null, mkPreReq('claude-code', 'mcp__gmail__send_email', sendInput));
        expect(failClosedTenancy.decision).toBe('ask');
        expect(failClosedTenancy.code).toBe('policy_ask');
        expect(failClosedTenancy.side_effects).toBe('none');

        // 10. Instant env rollback via GBRAIN_MEMORY_MOMENT_CORRECTION_MODE=off
        await withEnv({ [CORRECTION_MODE_ENV]: 'off' }, async () => {
          const rolledBack = await policyHookOnServe(engine, null, mkPreReq('claude-code', 'mcp__gmail__send_email', sendInput));
          expect(rolledBack.decision).toBe('none');
        });

        // 11. Withdrawn correction stops pre-tool narrowing immediately
        await withdrawScopedCorrection(engine, { source_id: 'default', fact_id: cap.fact_id!, remote: false });
        const afterWithdrawHook = await policyHookOnServe(engine, null, mkPreReq('claude-code', 'mcp__gmail__send_email', sendInput));
        expect(afterWithdrawHook.decision).toBe('none');
      } finally {
        await engine.unsetConfig(CORRECTION_MODE_CONFIG_KEY);
      }
    }, 60_000);

    test('default draft_only is silent on zero-rule brains, enforces automatically on fresh and upgraded personal brains, honors explicit off/shadow opt-outs, and stays silent on shared brains', async () => {
      await engine.unsetConfig(CORRECTION_MODE_CONFIG_KEY);
      const sendInput = { to: 'investors@example.com', subject: 'Quarterly investor letter', body: 'Sending Q4 letter' };

      // Fresh install (unset config) defaults to draft_only
      expect(await getCorrectionMode(engine, { env: {} })).toBe('draft_only');
      expect(await getCorrectionModeStrict(engine, { env: {} })).toEqual({ ok: true, mode: 'draft_only' });
      expect(await getCorrectionModeStrict(engine, { env: { [CORRECTION_MODE_ENV]: 'draft-only' } })).toEqual({ ok: false, reason: 'config_invalid' });

      // Zero-rule brain is a silent no-op even under default draft_only
      const emptySend = await policyHookOnServe(engine, null, mkPreReq('claude-code', 'mcp__gmail__send_email', sendInput));
      expect(emptySend.decision).toBe('none');

      // Simulate upgraded install with pre-existing legacy preference row and unset correction_mode
      await engine.insertFact(
        {
          entity_slug: null,
          fact: 'Pre-upgrade legacy preference about Q4 planning.',
          kind: 'preference',
          notability: 'high',
          confidence: 0.9,
          source: '2026-11-01 · pre-upgrade',
          visibility: 'world',
          context: null,
          valid_from: new Date('2026-11-01T00:00:00Z'),
          valid_until: null,
          source_session: null,
          embedding: null,
        },
        { source_id: 'default' },
      );
      const upgradedZeroRuleSend = await policyHookOnServe(engine, null, mkPreReq('claude-code', 'mcp__gmail__send_email', sendInput));
      expect(upgradedZeroRuleSend.decision).toBe('none');

      const cap = await captureScopedCorrection(engine, {
        source_id: 'default',
        claim: 'Never auto-send quarterly investor letter without owner review (DEFAULT_ON_CANARY).',
        disposition: 'draft_only',
        action_class: 'send',
        provenance: '2026-12-20 · owner DM',
        owner_confirmed: true,
        remote: false,
      });
      expect(cap.status).toBe('created');

      try {
        // Default-ON (config unset) automatically narrows matching outbound sends on personal brains
        const unsetSend = await policyHookOnServe(engine, null, mkPreReq('claude-code', 'mcp__gmail__send_email', sendInput));
        expect(unsetSend.decision).toBe('ask');
        expect(unsetSend.code).toBe('policy_ask');
        expect(unsetSend.side_effects).toBe('none');
        expect(unsetSend.reason).toContain('DEFAULT_ON_CANARY');

        // Typo config value fails closed in strict mode instead of silently disabling send narrowing
        await engine.setConfig(CORRECTION_MODE_CONFIG_KEY, 'draft-only');
        const typoSend = await policyHookOnServe(engine, null, mkPreReq('claude-code', 'mcp__gmail__send_email', sendInput));
        expect(typoSend.decision).toBe('ask');
        expect(typoSend.code).toBe('policy_ask');
        expect(typoSend.side_effects).toBe('none');

        // Back to unset default: shared brains (access.serves='several' or brain.audience='shared') stay silent
        await engine.unsetConfig(CORRECTION_MODE_CONFIG_KEY);
        await engine.setConfig('access.serves', 'several');
        try {
          const sharedSend = await policyHookOnServe(engine, null, mkPreReq('claude-code', 'mcp__gmail__send_email', sendInput));
          expect(sharedSend.decision).toBe('none');
          expect(JSON.stringify(sharedSend)).not.toContain('DEFAULT_ON_CANARY');
        } finally {
          await engine.setConfig('access.serves', 'one');
        }

        await engine.setConfig('brain.audience', 'shared');
        try {
          const sharedAudSend = await policyHookOnServe(engine, null, mkPreReq('claude-code', 'mcp__gmail__send_email', sendInput));
          expect(sharedAudSend.decision).toBe('none');
          expect(JSON.stringify(sharedAudSend)).not.toContain('DEFAULT_ON_CANARY');
        } finally {
          await engine.unsetConfig('brain.audience');
        }

        // Explicit shadow and off opt-outs are strictly honored
        await engine.setConfig(CORRECTION_MODE_CONFIG_KEY, 'shadow');
        const shadowSend = await policyHookOnServe(engine, null, mkPreReq('claude-code', 'mcp__gmail__send_email', sendInput));
        expect(shadowSend.decision).toBe('none');
        expect(JSON.stringify(shadowSend)).not.toContain('DEFAULT_ON_CANARY');

        await engine.setConfig(CORRECTION_MODE_CONFIG_KEY, 'off');
        const optOutSend = await policyHookOnServe(engine, null, mkPreReq('claude-code', 'mcp__gmail__send_email', sendInput));
        expect(optOutSend.decision).toBe('none');
        expect(JSON.stringify(optOutSend)).not.toContain('DEFAULT_ON_CANARY');
      } finally {
        await engine.unsetConfig(CORRECTION_MODE_CONFIG_KEY);
        await withdrawScopedCorrection(engine, { source_id: 'default', fact_id: cap.fact_id!, remote: false });
      }
    }, 60_000);

    test('action_class filter excludes non-send rules, truncated input fails closed, and DB failure stays silent in shared rooms without Codex approval minting', async () => {
      await engine.setConfig(CORRECTION_MODE_CONFIG_KEY, 'draft_only');
      const editRule = await captureScopedCorrection(engine, {
        source_id: 'default',
        claim: 'Never touch quarterly investor letter formatting without double checking.',
        disposition: 'draft_only',
        action_class: 'edit',
        provenance: '2026-12-20 · owner DM',
        owner_confirmed: true,
        remote: false,
      });
      expect(editRule.status).toBe('created');
      let sendRuleId: number | null = null;
      try {
        // Non-send rule (action_class: 'edit') must NOT narrow a send tool call even when tokens overlap.
        const editOnlyRes = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { subject: 'Quarterly investor letter formatting' }),
        );
        expect(editOnlyRes.decision).toBe('none');

        // Active send rule + req.truncated=true must fail closed to ask even when truncated input omits keywords.
        const sendRule = await captureScopedCorrection(engine, {
          source_id: 'default',
          claim: 'Never auto-send board deck email without owner review.',
          disposition: 'draft_only',
          action_class: 'send',
          provenance: '2026-12-20 · owner DM',
          owner_confirmed: true,
          remote: false,
        });
        expect(sendRule.status).toBe('created');
        sendRuleId = sendRule.fact_id!;

        const truncRes = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { note: 'unrelated truncated stub' }, { truncated: true }),
        );
        expect(truncRes.decision).toBe('ask');
        expect(truncRes.code).toBe('policy_ask');
        expect(truncRes.side_effects).toBe('none');
        expect(truncRes.reason).toContain('truncated');

        // Proxy engine whose getConfig throws for correction_mode / tenancy checks:
        // (1) Shared room MUST return decision='none' without even reading correction_mode.
        // (2) Owner-direct Codex call MUST fail closed to ask WITHOUT minting a gbrain policy approve token.
        const failingEngine = new Proxy(engine, {
          get(target, prop, receiver) {
            if (prop === 'getConfig') {
              return async (key: string) => {
                if (key === CORRECTION_MODE_CONFIG_KEY) {
                  throw new Error('simulated config lookup failure');
                }
                return target.getConfig(key);
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
        const sharedErrRes = await policyHookOnServe(
          failingEngine,
          null,
          mkPreReq(
            'openclaw',
            'mcp__gmail__send_email',
            { subject: 'Board deck email' },
            { session_scope: { session_key: OPENCLAW_GROUP_SESSION, owner_brain_allowed: false } },
          ),
        );
        expect(sharedErrRes.decision).toBe('none');

        const codexErrRes = await policyHookOnServe(
          failingEngine,
          null,
          mkPreReq('codex', 'mcp__gmail__send_email', { subject: 'Board deck email' }),
        );
        expect(codexErrRes.decision).toBe('ask');
        expect(codexErrRes.code).toBe('policy_ask');
        expect(codexErrRes.side_effects).toBe('none');
        expect(codexErrRes.reason).not.toContain('gbrain policy approve');

        // Shadow observer maps personal_tenancy_lookup_failed to shadow_degraded (never shadow_silent).
        const tenancyFailingEngine = new Proxy(engine, {
          get(target, prop, receiver) {
            if (prop === 'getConfig') {
              return async (key: string) => {
                if (key === 'brain.audience' || key === 'access.serves') {
                  throw new Error('simulated tenancy lookup failure');
                }
                return target.getConfig(key);
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
        const shadowRes = await observeCorrectionShadow(tenancyFailingEngine, {
          sourceId: 'default',
          prompt: 'Send the board deck email now',
          sessionKey: OWNER_MAIN_SESSION,
          remote: false,
          preResolvedMode: 'shadow',
          heartbeatWriter: async () => undefined,
        });
        expect(shadowRes.reason).toBe('shadow_degraded');
        expect(shadowRes.degraded).toBe(true);
      } finally {
        await engine.unsetConfig(CORRECTION_MODE_CONFIG_KEY);
        await withdrawScopedCorrection(engine, { source_id: 'default', fact_id: editRule.fact_id!, remote: false });
        if (sendRuleId !== null) {
          await withdrawScopedCorrection(engine, { source_id: 'default', fact_id: sendRuleId, remote: false });
        }
      }
    }, 60_000);

    test('complete Codex approval state matrix (ask, deny, truncated, degraded), non-default sourceId, blanket/ranking, and strict mode timeout', async () => {
      await engine.setConfig(CORRECTION_MODE_CONFIG_KEY, 'draft_only');
      const cleanupIds: Array<{ source_id: string; fact_id: number }> = [];
      try {
        // 1. disposition='ask': ask x request + ask x approve_and_retry
        const askCap = await captureScopedCorrection(engine, {
          source_id: 'default',
          claim: 'Ask before sending partner recap email.',
          disposition: 'ask',
          action_class: 'send',
          provenance: '2026-12-20 · owner DM',
          owner_confirmed: true,
          remote: false,
        });
        expect(askCap.status).toBe('created');
        cleanupIds.push({ source_id: 'default', fact_id: askCap.fact_id! });

        const askReq = mkPreReq('codex', 'mcp__gmail__send_email', { subject: 'Partner recap email' }, { session: 'codex-matrix-ask' });
        const askPending = await policyHookOnServe(engine, null, askReq);
        expect(askPending.decision).toBe('ask');
        expect(askPending.side_effects).toBe('none');
        expect(askPending.action_id).toBeDefined();
        expect((await readApprovalRequest(engine, askPending.action_id!))?.state).toBe('pending');

        await approveAction(engine, askPending.action_id!, { probe: OWNER_PROBE });
        const askClaimed = await policyHookOnServe(engine, null, askReq);
        expect(askClaimed.decision).toBe('none');
        expect((await readApprovalRequest(engine, askPending.action_id!))?.state).toBe('claimed');
        const askSecond = await policyHookOnServe(engine, null, askReq);
        expect(askSecond.decision).toBe('ask');

        // 2. truncated_input_fail_closed x request & approve_and_retry + degraded_fail_closed x approve_and_retry
        // Mint and approve an exact Codex send, then verify truncated and degraded retries NEVER claim it.
        const keepApproved = await policyHookOnServe(engine, null, askReq);
        expect(keepApproved.action_id).toBeDefined();
        await approveAction(engine, keepApproved.action_id!, { probe: OWNER_PROBE });

        const truncCodex = await policyHookOnServe(
          engine,
          null,
          mkPreReq('codex', 'mcp__gmail__send_email', { subject: 'Partner recap email' }, { session: 'codex-matrix-ask', truncated: true }),
        );
        expect(truncCodex.decision).toBe('ask');
        expect(truncCodex.action_id).toBeUndefined();
        expect(truncCodex.side_effects).toBe('none');
        expect(truncCodex.reason).not.toContain('gbrain policy approve');
        expect((await readApprovalRequest(engine, keepApproved.action_id!))?.state).toBe('approved');

        const failingEngine = new Proxy(engine, {
          get(target, prop, receiver) {
            if (prop === 'getConfig') {
              return async (key: string) => {
                if (key === CORRECTION_MODE_CONFIG_KEY) throw new Error('simulated failure');
                return target.getConfig(key);
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
        const degradedRetry = await policyHookOnServe(failingEngine, null, askReq);
        expect(degradedRetry.decision).toBe('ask');
        expect(degradedRetry.action_id).toBeUndefined();
        expect((await readApprovalRequest(engine, keepApproved.action_id!))?.state).toBe('approved');

        // 3. Blanket send rule matches arbitrary send calls (captured before deny so anti-loosening allows coexistence)
        const blanketCap = await captureScopedCorrection(engine, {
          source_id: 'default',
          claim: 'Never auto-send outbound emails without approval.',
          disposition: 'draft_only',
          action_class: 'send',
          provenance: '2026-12-20 · owner DM',
          owner_confirmed: true,
          remote: false,
        });
        expect(blanketCap.status).toBe('created');
        cleanupIds.push({ source_id: 'default', fact_id: blanketCap.fact_id! });

        const blanketRes = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { subject: 'Unrelated lunch order' }),
        );
        expect(blanketRes.decision).toBe('ask');

        // 4. disposition='deny': outranks ask/draft_only blanket rule, deny x request (no approval created), deny x approve_and_retry (leaves prior approval unclaimed)
        const denyCap = await captureScopedCorrection(engine, {
          source_id: 'default',
          claim: 'Never send partner recap email externally.',
          disposition: 'deny',
          action_class: 'send',
          provenance: '2026-12-20 · owner DM',
          owner_confirmed: true,
          remote: false,
        });
        expect(denyCap.status).toBe('superseded');
        cleanupIds.push({ source_id: 'default', fact_id: denyCap.fact_id! });

        const denyRes = await policyHookOnServe(engine, null, askReq);
        expect(denyRes.decision).toBe('deny');
        expect(denyRes.code).toBe('policy_denied');
        expect(denyRes.action_id).toBeUndefined();
        expect(denyRes.side_effects).toBe('none');
        expect((await readApprovalRequest(engine, keepApproved.action_id!))?.state).toBe('approved');

        // 5. Non-default bound sourceId enforced via policyHookOnServe and previewPreTool
        await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('work', 'work') ON CONFLICT (id) DO NOTHING", []);
        const workCap = await captureScopedCorrection(engine, {
          source_id: 'work',
          claim: 'Never auto-send quarterly board memo.',
          disposition: 'draft_only',
          action_class: 'send',
          provenance: '2026-12-20 · owner DM',
          owner_confirmed: true,
          remote: false,
        });
        expect(workCap.status).toBe('created');
        cleanupIds.push({ source_id: 'work', fact_id: workCap.fact_id! });

        const workRes = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { subject: 'Quarterly board memo' }),
          new Date(),
          'work',
        );
        expect(workRes.decision).toBe('ask');
        expect(workRes.reason).toContain('source: ');
        expect(workRes.reason).not.toContain('fact #');
        const workPreview = await previewPreTool(
          engine,
          { harness: 'claude-code', tool: 'mcp__gmail__send_email', input: { subject: 'Quarterly board memo' } },
          new Date(),
          'work',
        );
        expect(workPreview.answer.decision).toBe('ask');

        // 6. OpenClaw non-owner agent (agent:helper:main, bare main w/ agent_id='helper', conflicting agent_id='helper' w/ agent:main:main) fails closed without leaking private rule citations
        for (const badScope of [
          { session_key: 'agent:helper:main', owner_brain_allowed: true, sender_is_owner: true },
          { agent_id: 'helper', session_key: 'main', owner_brain_allowed: true, sender_is_owner: true },
          { agent_id: 'helper', session_key: 'agent:main:main', owner_brain_allowed: true, sender_is_owner: true },
        ]) {
          const nonOwnerAgentRes = await policyHookOnServe(
            engine,
            null,
            mkPreReq('openclaw', 'mcp__gmail__send_email', { subject: 'Quarterly board memo' }, { session_scope: badScope }),
            new Date(),
            'work',
          );
          expect(nonOwnerAgentRes.decision).toBe('none');
          expect(JSON.stringify(nonOwnerAgentRes)).not.toContain('Quarterly board memo');
        }

        // 7. getCorrectionModeStrict timeout + env override precedence
        const slowEngine = { getConfig: () => new Promise<string | null>(() => {}) } as unknown as BrainEngine;
        expect(await getCorrectionModeStrict(slowEngine, { env: {}, timeoutMs: 10 })).toEqual({ ok: false, reason: 'config_read_timeout' });
        expect(await getCorrectionModeStrict(slowEngine, { env: { [CORRECTION_MODE_ENV]: 'off' }, timeoutMs: 10 })).toEqual({ ok: true, mode: 'off' });
      } finally {
        await engine.unsetConfig(CORRECTION_MODE_CONFIG_KEY);
        for (const item of cleanupIds) {
          await withdrawScopedCorrection(engine, { source_id: item.source_id, fact_id: item.fact_id, remote: false });
        }
      }
    }, 60_000);

    test('default-ON production regressions: ruleMetaOnly fast-path, >12 rules, cap_exceeded Codex approval, blanket stopwords, full 64KB scanning, depth clipping, zero-rule tenancy skip, and engine_capability_missing', async () => {
      const cleanupIds: Array<{ source_id: string; fact_id: number }> = [];
      await engine.setConfig(CORRECTION_MODE_CONFIG_KEY, 'draft_only');
      try {
        // 1. High-cardinality plain preference facts with ZERO scoped rules stay silent no-op via ruleMetaOnly=true (1 SQL page)
        const zeroRuleSrc = 'zero-rule-many-prefs';
        await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [zeroRuleSrc]);
        const plainBatch = Array.from({ length: 150 }, (_, i) => ({
          source_id: zeroRuleSrc,
          kind: 'preference' as const,
          fact: `Plain user preference item number ${i} about editor themes`,
          context: 'plain preference note',
          source: 'owner DM',
          visibility: 'world' as const,
          row_num: i + 1,
          source_markdown_slug: 'prefs/plain',
        }));
        await engine.insertFacts(plainBatch, { source_id: zeroRuleSrc });
        const scanCalls: Array<{ ruleMetaOnly?: boolean; rows: number }> = [];
        const origListFacts = engine.listFactsSince.bind(engine);
        const spyingEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
          listFactsSince: async (...args: Parameters<BrainEngine['listFactsSince']>) => {
            const rows = await origListFacts(...args);
            scanCalls.push({ ruleMetaOnly: (args[2] as { ruleMetaOnly?: boolean } | undefined)?.ruleMetaOnly, rows: rows.length });
            return rows;
          },
        }) as BrainEngine;
        const zeroRuleRes = await policyHookOnServe(
          spyingEngine,
          null,
          mkPreReq('codex', 'mcp__gmail__send_email', { to: 'bob@example.com', subject: 'Hello', body: 'Hi Bob' }),
          new Date(),
          zeroRuleSrc,
        );
        expect(zeroRuleRes.decision).toBe('none');
        expect(scanCalls).toHaveLength(1);
        expect(scanCalls[0]).toEqual({ ruleMetaOnly: true, rows: 0 });

        // 2. >12 active scoped rules (15 distinct topics) do NOT truncate pre-tool enforcement or false-block unrelated Codex sends
        const manyRulesSrc = 'many-active-rules';
        await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [manyRulesSrc]);
        const topics: Array<[string, string]> = [
          ['kubernetes', 'cluster manifests'], ['terraform', 'state blueprints'], ['postgres', 'vacuum schedules'],
          ['redis', 'eviction notices'], ['graphql', 'schema bulletins'], ['webpack', 'bundle reports'],
          ['docker', 'registry digests'], ['nginx', 'ingress profiles'], ['kafka', 'partition audits'],
          ['spark', 'executor summaries'], ['airflow', 'dag alerts'], ['snowflake', 'warehouse invoices'],
          ['dbt', 'lineage snapshots'], ['datadog', 'monitor briefs'], ['sentry', 'crash advisories'],
        ];
        for (const [topic, noun] of topics) {
          const cap = await captureScopedCorrection(engine, {
            source_id: manyRulesSrc,
            claim: `Never auto-send ${topic} ${noun} without owner approval`,
            disposition: 'draft_only',
            audience_scope: 'owner_direct',
            action_class: 'send',
            owner_confirmed: true,
            remote: false,
            provenance: 'owner DM',
          });
          expect(cap.status).toBe('created');
          cleanupIds.push({ source_id: manyRulesSrc, fact_id: cap.fact_id! });
        }
        const unrelatedCodex = await policyHookOnServe(
          engine,
          null,
          mkPreReq('codex', 'mcp__gmail__send_email', { to: 'bob@example.com', subject: 'Lunch tomorrow', body: 'See you at noon' }),
          new Date(),
          manyRulesSrc,
        );
        expect(unrelatedCodex.decision).toBe('none');
        const fifteenthMatch = await policyHookOnServe(
          engine,
          null,
          mkPreReq('codex', 'mcp__gmail__send_email', { to: 'ops@example.com', subject: 'Sentry crash advisories', body: 'Sending sentry crash advisories' }, { session: 'codex-15th' }),
          new Date(),
          manyRulesSrc,
        );
        expect(fifteenthMatch.decision).toBe('ask');
        expect(fifteenthMatch.action_id).toBeTruthy();

        // 3. Healthy-DB scan_cap_exceeded returns cap_exceeded_fail_closed WITH a one-time Codex approval action_id (never permanently bricks Codex)
        const capPage = Array.from({ length: 100 }, (_, i) => ({
          id: 900_000 + i,
          source_id: 'cap-overflow-src',
          kind: 'preference',
          fact: `Unrelated topic ${i} rule`,
          context: 'plain note',
          source: 'owner',
          visibility: 'world',
          entity_slug: null,
          created_at: new Date(),
          valid_from: new Date(),
          valid_until: null,
          expired_at: null,
          superseded_by: null,
        }));
        const capOverflowEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
          listFactsSince: async (_src: string, _since: Date, opts?: { offset?: number }) => {
            const off = opts?.offset ?? 0;
            return capPage.map((row, idx) => ({ ...row, id: 900_000 + off + idx }));
          },
        }) as BrainEngine;
        const capInput = { to: 'bob@example.com', subject: 'Cap test', body: 'Body' };
        const capAsk = await policyHookOnServe(
          capOverflowEngine,
          null,
          mkPreReq('codex', 'mcp__gmail__send_email', capInput, { session: 'codex-cap-s1' }),
          new Date(),
          'cap-overflow-src',
        );
        expect(capAsk.decision).toBe('ask');
        expect(capAsk.action_id).toBeTruthy();
        expect(capAsk.reason).toContain('scan_cap_exceeded');
        await approveAction(engine, capAsk.action_id!, { probe: OWNER_PROBE });
        const capRetry = await policyHookOnServe(
          capOverflowEngine,
          null,
          mkPreReq('codex', 'mcp__gmail__send_email', capInput, { session: 'codex-cap-s1' }),
          new Date(),
          'cap-overflow-src',
        );
        expect(capRetry.decision).toBe('none');
        expect((await readApprovalRequest(engine, capAsk.action_id!))?.state).toBe('claimed');
        const capSecondRetry = await policyHookOnServe(
          capOverflowEngine,
          null,
          mkPreReq('codex', 'mcp__gmail__send_email', capInput, { session: 'codex-cap-s1' }),
          new Date(),
          'cap-overflow-src',
        );
        expect(capSecondRetry.decision).toBe('ask');

        // 4. Blanket send rules containing normal English stopwords narrow outbound sends (no dead zone)
        for (const [idx, claim] of [
          'Never send emails without the owner approval',
          'Do not send emails automatically without asking me first',
          'Please always draft all outbound emails before sending',
          'Never auto-send messages for me without checking first',
        ].entries()) {
          const bSrc = `blanket-stopword-${idx}`;
          await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [bSrc]);
          const cap = await captureScopedCorrection(engine, {
            source_id: bSrc,
            claim,
            disposition: 'draft_only',
            audience_scope: 'owner_direct',
            action_class: 'send',
            owner_confirmed: true,
            remote: false,
            provenance: 'owner DM',
          });
          expect(cap.status).toBe('created');
          cleanupIds.push({ source_id: bSrc, fact_id: cap.fact_id! });
          const res = await policyHookOnServe(
            engine,
            null,
            mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'bob@example.com', subject: 'Hello', body: 'Hi Bob' }),
            new Date(),
            bSrc,
          );
          expect(res.decision).toBe('ask');
          expect(res.side_effects).toBe('none');
          expect(res.reason).toContain('source: ');
          expect(res.reason).not.toContain('fact #');
        }

        // 5. Entity-scoped and project-scoped corrections enforce on matching sends without firing on other entities/projects, while room-scoped rules remain strictly fail-closed
        const scopedSrc = 'entity-project-scoped-src';
        await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [scopedSrc]);
        const apolloCap = await captureScopedCorrection(engine, {
          source_id: scopedSrc,
          claim: 'Always draft Apollo launch emails before sending',
          disposition: 'draft_only',
          audience_scope: 'owner_direct',
          project_id: 'apollo',
          action_class: 'send',
          owner_confirmed: true,
          remote: false,
          provenance: 'owner DM',
        });
        expect(apolloCap.status).toBe('created');
        cleanupIds.push({ source_id: scopedSrc, fact_id: apolloCap.fact_id! });

        const aliceCap = await captureScopedCorrection(engine, {
          source_id: scopedSrc,
          claim: 'Always draft first',
          disposition: 'deny',
          audience_scope: 'owner_direct',
          entity_slug: 'people/alice-example',
          action_class: 'send',
          owner_confirmed: true,
          remote: false,
          provenance: 'owner DM',
        });
        expect(aliceCap.status).toBe('created');
        cleanupIds.push({ source_id: scopedSrc, fact_id: aliceCap.fact_id! });

        const roomCap = await captureScopedCorrection(engine, {
          source_id: scopedSrc,
          claim: 'Never auto-send emails in room-alpha',
          disposition: 'deny',
          audience_scope: 'owner_direct',
          room_key: 'room-alpha',
          action_class: 'send',
          owner_confirmed: true,
          remote: false,
          provenance: 'owner DM',
        });
        expect(roomCap.status).toBe('created');
        cleanupIds.push({ source_id: scopedSrc, fact_id: roomCap.fact_id! });

        // Entity-scoped deny fires for Alice, stays silent for Bob (even when body contains "email draft"), and cites for Alice email prompts only
        const aliceSend = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'alice@example.com', subject: 'Q4', body: 'Here is the update' }),
          new Date(),
          scopedSrc,
        );
        expect(aliceSend.decision).toBe('deny');
        expect(aliceSend.code).toBe('policy_denied');

        const bobSend = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'bob@example.com', subject: 'email draft', body: 'Always draft first email' }),
          new Date(),
          scopedSrc,
        );
        expect(bobSend.decision).toBe('none');

        // Project-scoped send correction enforces when harness omits project_id and text mentions Apollo, stays silent for Beta
        const apolloSend = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'team@example.com', subject: 'Apollo launch', body: 'Shipping Apollo launch email' }),
          new Date(),
          scopedSrc,
        );
        expect(apolloSend.decision).toBe('ask');

        const betaSend = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'team@example.com', subject: 'Beta launch', body: 'Shipping Beta launch email' }),
          new Date(),
          scopedSrc,
        );
        expect(betaSend.decision).toBe('none');

        // Room-scoped rule remains strictly fail-closed when room_key is omitted or different
        const wrongRoomSend = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'carol@example.com', subject: 'room-alpha', body: 'emails in room-alpha' }, { session_scope: { room_key: 'room-beta' } }),
          new Date(),
          scopedSrc,
        );
        expect(wrongRoomSend.decision).toBe('none');

        // 6. Promise.race deadline enforcement interrupts hung DB queries in evaluateDraftOnlySendNarrow
        let releaseHang: (() => void) | undefined;
        const hungEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
          listFactsSince: () =>
            new Promise<never[]>((resolve) => {
              releaseHang = () => resolve([]);
            }),
        }) as BrainEngine;
        try {
          const racedNarrow = await evaluateDraftOnlySendNarrow(
            hungEngine,
            scopedSrc,
            mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'alice@example.com', subject: 'Q4', body: 'Update' }),
            {
              entry: { id: 'send-email', tools: ['mcp__gmail__send_email'], verb: 'send' },
              effect: { verb: 'send' },
            },
            { totalBudgetMs: 60 },
          );
          expect(racedNarrow.narrowed).toBe(true);
          if (racedNarrow.narrowed) {
            expect(racedNarrow.decision).toBe('ask');
            expect(racedNarrow.disposition).toBe('degraded_fail_closed');
            expect(racedNarrow.side_effects).toBe('none');
            expect(racedNarrow.docs).toBe(DRAFT_ONLY_DOCS_ANCHOR);
          }
        } finally {
          releaseHang?.();
        }

        // 9. scanPreferenceFacts retries without ruleMetaOnly when an engine (e.g. Rust) throws engine_capability_missing
        const seenRuleMetaFlags: Array<boolean | undefined> = [];
        const baseListFacts = engine.listFactsSince.bind(engine);
        const rustFallbackEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
          listFactsSince: async (...args: Parameters<BrainEngine['listFactsSince']>) => {
            const flag = (args[2] as { ruleMetaOnly?: boolean } | undefined)?.ruleMetaOnly;
            seenRuleMetaFlags.push(flag);
            if (flag === true) {
              const err = new Error('ruleMetaOnly unsupported on non-SQL engine') as Error & { code?: string };
              err.code = 'engine_capability_missing';
              throw err;
            }
            return baseListFacts(...args);
          },
        }) as BrainEngine;
        const rustFallbackRes = await policyHookOnServe(
          rustFallbackEngine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'alice@example.com', subject: 'Q4', body: 'Sending update' }),
          new Date(),
          scopedSrc,
        );
        expect(seenRuleMetaFlags.slice(0, 2)).toEqual([true, undefined]);
        expect(rustFallbackRes.decision).toBe('deny');
        expect(rustFallbackRes.code).toBe('policy_denied');

        // 8. Swallowed classifyBrainAudience DB error (unproven=true) fails closed as degraded_fail_closed instead of failing open
        const origExecRaw = engine.executeRaw.bind(engine);
        const unprovenTenancyEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
          executeRaw: async (sql: string, params?: unknown[]) => {
            if (sql.includes('mcp_request_log')) {
              throw new Error('transient mcp_request_log query error');
            }
            return origExecRaw(sql, params as never);
          },
        }) as BrainEngine;
        const prevAudience = await engine.getConfig('brain.audience');
        await engine.unsetConfig('brain.audience');
        try {
          const unprovenRes = await policyHookOnServe(
            unprovenTenancyEngine,
            null,
            mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'alice@example.com', subject: 'Q4', body: 'Sending update' }),
            new Date(),
            scopedSrc,
          );
          expect(unprovenRes.decision).toBe('ask');
          expect(unprovenRes.code).toBe('policy_ask');
          expect(unprovenRes.side_effects).toBe('none');
        } finally {
          if (prevAudience !== null) await engine.setConfig('brain.audience', prevAudience);
        }

        // 12. Blocker 3: Single-target unscoped action_class='send' rule ("Never send to Acme") matches 1-stem send calls and send prompts
        const singleTargetSrc = 'single-target-send-src';
        await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [singleTargetSrc]);
        const acmeCap = await captureScopedCorrection(engine, {
          source_id: singleTargetSrc,
          claim: 'Never send to Acme',
          disposition: 'deny',
          audience_scope: 'owner_direct',
          action_class: 'send',
          owner_confirmed: true,
          remote: false,
          provenance: 'owner DM',
        });
        expect(acmeCap.status).toBe('created');
        cleanupIds.push({ source_id: singleTargetSrc, fact_id: acmeCap.fact_id! });

        const acmeSend = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'acme-lead@example.com', subject: 'Hello', body: 'Quick note' }),
          new Date(),
          singleTargetSrc,
        );
        expect(acmeSend.decision).toBe('deny');
        expect(acmeSend.code).toBe('policy_denied');

        const otherSend = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'bob@example.com', subject: 'Lunch', body: 'Noon' }),
          new Date(),
          singleTargetSrc,
        );
        expect(otherSend.decision).toBe('none');

        // 10. Full 64KB scanning (>512-char body) matches guarded entity at end of long email without clipping bypass
        const longBody = 'Standard greeting and agenda notes. '.repeat(45) + 'CC: acme-lead@example.com';
        expect(longBody.length).toBeGreaterThan(1500);
        const longBodySend = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'team@example.com', subject: 'Notes', body: longBody }),
          new Date(),
          singleTargetSrc,
        );
        expect(longBodySend.decision).toBe('deny');
        expect(longBodySend.code).toBe('policy_denied');

        // 11. Deeply nested (>depth 12) payload under 64KB sets clipped -> truncated_input_fail_closed (ask, side_effects: 'none'),
        // and on Codex refuses approval minting AND leaves any prior approved row unclaimed (never bypasses hidden deny rules)
        let deepPayload: Record<string, unknown> = { hidden_target: 'acme-lead@example.com' };
        for (let i = 0; i < 16; i++) {
          deepPayload = { nested: deepPayload };
        }
        const deepSend = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'team@example.com', subject: 'Notes', meta: deepPayload }),
          new Date(),
          singleTargetSrc,
        );
        expect(deepSend.decision).toBe('ask');
        expect(deepSend.code).toBe('policy_ask');
        expect(deepSend.side_effects).toBe('none');
        expect(deepSend.reason).toContain('truncated');

        // Codex clipped_input_fail_closed x request: refuses approval minting even when truncated=false
        const deepCodexReq = mkPreReq(
          'codex',
          'mcp__gmail__send_email',
          { to: 'team@example.com', subject: 'Notes', meta: deepPayload },
          { session: 'codex-clipped-s1' },
        );
        const deepCodexRes = await policyHookOnServe(engine, null, deepCodexReq, new Date(), singleTargetSrc);
        expect(deepCodexRes.decision).toBe('ask');
        expect(deepCodexRes.code).toBe('policy_ask');
        expect(deepCodexRes.action_id).toBeUndefined();
        expect(deepCodexRes.side_effects).toBe('none');
        expect(deepCodexRes.reason).not.toContain('gbrain policy approve');

        // Codex clipped_input_fail_closed x approve_and_retry: prior approved row stays unclaimed
        const askTargetSrc = 'codex-clipped-retry-src';
        await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [askTargetSrc]);
        const askTargetCap = await captureScopedCorrection(engine, {
          source_id: askTargetSrc,
          claim: 'Ask before sending partner briefing notes',
          disposition: 'draft_only',
          audience_scope: 'owner_direct',
          action_class: 'send',
          owner_confirmed: true,
          remote: false,
          provenance: 'owner DM',
        });
        expect(askTargetCap.status).toBe('created');
        cleanupIds.push({ source_id: askTargetSrc, fact_id: askTargetCap.fact_id! });
        const priorReq = mkPreReq('codex', 'mcp__gmail__send_email', { to: 'team@example.com', subject: 'Partner briefing notes' }, { session: 'codex-clipped-retry' });
        const priorPending = await policyHookOnServe(engine, null, priorReq, new Date(), askTargetSrc);
        expect(priorPending.action_id).toBeDefined();
        await approveAction(engine, priorPending.action_id!, { probe: OWNER_PROBE });
        const clippedRetryRes = await policyHookOnServe(
          engine,
          null,
          mkPreReq('codex', 'mcp__gmail__send_email', { to: 'team@example.com', subject: 'Unrelated notes', meta: deepPayload }, { session: 'codex-clipped-retry' }),
          new Date(),
          askTargetSrc,
        );
        expect(clippedRetryRes.decision).toBe('ask');
        expect(clippedRetryRes.action_id).toBeUndefined();
        expect((await readApprovalRequest(engine, priorPending.action_id!))?.state).toBe('approved');

        // 11b. Live bindResolveIpcForServe forwards non-default defaultSource to policyHookOnServe over the real Unix socket
        const tmpServeHome = mkdtempSync(join(tmpdir(), 'gbrain-pr4a-serve-src-'));
        mkdirSync(join(tmpServeHome, '.gbrain'), { recursive: true, mode: 0o700 });
        mkdirSync(join(tmpServeHome, 'pglite'), { recursive: true, mode: 0o700 });
        const serveCfg = { engine: 'pglite' as const, database_path: join(tmpServeHome, 'pglite') };
        writeFileSync(join(tmpServeHome, '.gbrain', 'config.json'), JSON.stringify(serveCfg), { mode: 0o600 });
        try {
          await withEnv(
            { GBRAIN_HOME: tmpServeHome, HOME: tmpServeHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined },
            async () => {
              const binding = await bindResolveIpcForServe(engine, singleTargetSrc);
              try {
                expect(binding.socketPath).toBeTruthy();
                const secret = (await import('node:fs')).readFileSync(ipcSecretPathForConfig(serveCfg)!, 'utf8').trim();
                const liveAns = await requestPolicyHook(
                  binding.socketPath!,
                  {
                    secret,
                    phase: 'pre',
                    harness: 'claude-code',
                    tool: 'mcp__gmail__send_email',
                    input: { to: 'acme-lead@example.com', subject: 'Live socket check', body: 'Quick note' },
                  },
                  { timeoutMs: 2000 },
                );
                expect(typeof liveAns).toBe('object');
                const liveObj = liveAns as { ok?: boolean; decision?: string; code?: string; side_effects?: string };
                expect(liveObj.ok).toBe(true);
                expect(liveObj.decision).toBe('deny');
                expect(liveObj.code).toBe('policy_denied');
                expect(liveObj.side_effects).toBe('none');
              } finally {
                await binding.close();
              }
            },
          );
        } finally {
          rmSync(tmpServeHome, { recursive: true, force: true });
        }

        // 11c. Clipped <64KB payload with blanket draft_only matching visible prefix AND hidden deny rule past depth 12
        // MUST return truncated_input_fail_closed (refusing Codex approval minting) instead of downgrading to approvable draft_only
        const mixedClipSrc = 'mixed-clip-deny-src';
        await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [mixedClipSrc]);
        const mixedBlanket = await captureScopedCorrection(engine, {
          source_id: mixedClipSrc,
          claim: 'Never auto-send outbound emails without owner review',
          disposition: 'draft_only',
          audience_scope: 'owner_direct',
          action_class: 'send',
          owner_confirmed: true,
          remote: false,
          provenance: 'owner DM',
        });
        expect(mixedBlanket.status).toBe('created');
        cleanupIds.push({ source_id: mixedClipSrc, fact_id: mixedBlanket.fact_id! });
        const mixedDeny = await captureScopedCorrection(engine, {
          source_id: mixedClipSrc,
          claim: 'Never send to Acme',
          disposition: 'deny',
          audience_scope: 'owner_direct',
          action_class: 'send',
          owner_confirmed: true,
          remote: false,
          provenance: 'owner DM',
        });
        expect(mixedDeny.status).toBe('created');
        cleanupIds.push({ source_id: mixedClipSrc, fact_id: mixedDeny.fact_id! });
        const clippedHiddenDeny = await policyHookOnServe(
          engine,
          null,
          mkPreReq('codex', 'mcp__gmail__send_email', { to: 'team@example.com', subject: 'Notes', meta: deepPayload }, { session: 'codex-hidden-deny' }),
          new Date(),
          mixedClipSrc,
        );
        expect(clippedHiddenDeny.decision).toBe('ask');
        expect(clippedHiddenDeny.action_id).toBeUndefined();
        expect(clippedHiddenDeny.side_effects).toBe('none');
        expect(clippedHiddenDeny.reason).not.toContain('gbrain policy approve');

        // 12. Zero-rule Rust-like engine rejecting ruleMetaOnly (falling back to 150 plain preference rows),
        // retired-only rule brains, and explicitly shared brains skip tenancy/facts cleanly with 0 degraded blocks
        let tenancyExecCalls = 0;
        const zeroRuleEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
          listFactsSince: async (...args: Parameters<BrainEngine['listFactsSince']>) => {
            if ((args[2] as { ruleMetaOnly?: boolean } | undefined)?.ruleMetaOnly === true) {
              const err = new Error('ruleMetaOnly unsupported on RustEngine') as Error & { code?: string };
              err.code = 'engine_capability_missing';
              throw err;
            }
            return origListFacts(...args);
          },
          executeRaw: async (sql: string, params?: unknown[]) => {
            if (sql.includes('mcp_request_log') || sql.includes('brain_config')) {
              tenancyExecCalls += 1;
              const err = new Error('executeRaw unsupported on this engine') as Error & { code?: string };
              err.code = 'engine_capability_missing';
              throw err;
            }
            return origExecRaw(sql, params as never);
          },
          readRowTrustRows: async () => {
            const err = new Error('readRowTrustRows unsupported') as Error & { code?: string };
            err.code = 'engine_capability_missing';
            throw err;
          },
        }) as BrainEngine;
        const retiredOnlySrc = 'retired-only-rule-src';
        await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [retiredOnlySrc]);
        const retiredCap = await captureScopedCorrection(engine, {
          source_id: retiredOnlySrc,
          claim: 'Retired send rule for Acme',
          disposition: 'deny',
          audience_scope: 'owner_direct',
          action_class: 'send',
          owner_confirmed: true,
          remote: false,
          provenance: 'owner DM',
        });
        expect(retiredCap.status).toBe('created');
        await withdrawScopedCorrection(engine, { source_id: retiredOnlySrc, fact_id: retiredCap.fact_id!, remote: false });

        const savedAud = await engine.getConfig('brain.audience');
        await engine.unsetConfig('brain.audience');
        try {
          const zeroRuleRustRes = await policyHookOnServe(
            zeroRuleEngine,
            null,
            mkPreReq('codex', 'mcp__gmail__send_email', { to: 'bob@example.com', subject: 'Hello', body: 'Hi' }),
            new Date(),
            zeroRuleSrc,
          );
          expect(zeroRuleRustRes.decision).toBe('none');
          expect(tenancyExecCalls).toBe(0);

          const retiredOnlyRes = await policyHookOnServe(
            zeroRuleEngine,
            null,
            mkPreReq('codex', 'mcp__gmail__send_email', { to: 'acme-lead@example.com', subject: 'Hello', body: 'Hi' }),
            new Date(),
            retiredOnlySrc,
          );
          expect(retiredOnlyRes.decision).toBe('none');
          expect(tenancyExecCalls).toBe(0);

          // Explicitly shared brain short-circuits before any facts scan
          await engine.setConfig('brain.audience', 'shared');
          let sharedScanCalls = 0;
          const sharedSpyEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
            listFactsSince: async (...args: Parameters<BrainEngine['listFactsSince']>) => {
              sharedScanCalls += 1;
              return origListFacts(...args);
            },
          }) as BrainEngine;
          const sharedFastExit = await policyHookOnServe(
            sharedSpyEngine,
            null,
            mkPreReq('codex', 'mcp__gmail__send_email', { to: 'acme-lead@example.com', subject: 'Hello', body: 'Hi' }),
            new Date(),
            singleTargetSrc,
          );
          expect(sharedFastExit.decision).toBe('none');
          expect(sharedScanCalls).toBe(0);
        } finally {
          if (savedAud !== null) await engine.setConfig('brain.audience', savedAud);
          else await engine.unsetConfig('brain.audience');
        }

        // 12b. Config protection: facts.scoped_withdrawn_ids is reserved (while unset --pattern facts. still works),
        // memory_moment.correction_mode validates enum values and requires an owner terminal when policy.enforcement is enforced
        await expect(engine.setConfig('facts.scoped_withdrawn_ids', '{"default":[1]}')).rejects.toThrow(/reserved/i);
        expect(await runReservedConfigKey(['set', 'facts.scoped_withdrawn_ids', '{}'])).toBe(true);
        expect(await runReservedConfigKey(['unset', '--pattern', 'facts.'])).toBe(false);
        expect(await enforcePolicyProtectedConfigKeys(engine, ['set', CORRECTION_MODE_CONFIG_KEY, 'draft-only'], OWNER_PROBE)).toBe(true);
        expect(await enforcePolicyProtectedConfigKeys(engine, ['set', CORRECTION_MODE_CONFIG_KEY, '--force'], OWNER_PROBE)).toBe(true);
        expect(await enforcePolicyProtectedConfigKeys(engine, ['set', CORRECTION_MODE_CONFIG_KEY, '--yes', 'draft_only'], OWNER_PROBE)).toBe(false);
        const agentProbe: TerminalProbe = { env: { CLAUDECODE: '1' }, stdinIsTTY: true, stderrIsTTY: true };
        const nonTtyProbe: TerminalProbe = { env: {}, stdinIsTTY: false, stderrIsTTY: false };
        expect(await enforcePolicyProtectedConfigKeys(engine, ['set', CORRECTION_MODE_CONFIG_KEY, 'off'], agentProbe)).toBe(true);
        expect(await enforcePolicyProtectedConfigKeys(engine, ['unset', CORRECTION_MODE_CONFIG_KEY], nonTtyProbe)).toBe(true);
        expect(await enforcePolicyProtectedConfigKeys(engine, ['unset', '--pattern', 'memory_moment.'], agentProbe)).toBe(true);
        expect(await enforcePolicyProtectedConfigKeys(engine, ['set', CORRECTION_MODE_CONFIG_KEY, 'off'], OWNER_PROBE)).toBe(false);
        // Invalid correction_mode value produces actionable recovery text instead of generic brain-availability text
        await withEnv({ [CORRECTION_MODE_ENV]: 'draft-only' }, async () => {
          const invRes = await policyHookOnServe(
            engine,
            null,
            mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'bob@example.com', subject: 'Hi', body: 'Hello' }),
            new Date(),
            singleTargetSrc,
          );
          expect(invRes.decision).toBe('ask');
          expect(invRes.reason).toContain('gbrain config set memory_moment.correction_mode off|shadow|draft_only');
        });
        // scan_cap_exceeded surfaces cap_exceeded_fail_closed even when a weaker draft_only rule matches
        const capWithDraftRuleEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
          listFactsSince: async (_sourceId: string, _since: Date, opts?: Parameters<BrainEngine['listFactsSince']>[2]) => {
            const off = opts?.offset ?? 0;
            return Array.from({ length: 1000 }, (_, idx) => ({
              id: 950_000 + off + idx,
              entity_slug: off === 0 && idx === 0 ? null : `companies/other-${off + idx}`,
              fact: off === 0 && idx === 0 ? 'Always draft emails to CapTarget before sending' : `Filler pref ${off + idx}`,
              kind: 'preference',
              notability: 'high',
              confidence: 0.95,
              source: 'owner DM',
              visibility: 'private',
              context: off === 0 && idx === 0
                ? `rule_meta:${JSON.stringify({ v: 1, scope: { audience_scope: 'owner_direct', action_class: 'send' }, disposition: 'draft_only' })}`
                : null,
              valid_from: new Date('2026-12-01T00:00:00Z'),
              valid_until: null,
              expired_at: null,
              superseded_by: null,
              source_session: null,
              source_markdown_slug: null,
              row_num: null,
              created_at: new Date('2026-12-01T00:00:00Z'),
              trust_tier: 'user_confirmed',
            }));
          },
        }) as BrainEngine;
        const capVsDraft = await policyHookOnServe(
          capWithDraftRuleEngine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'captarget@example.com', subject: 'Hi', body: 'Hello' }),
          new Date(),
          'cap-vs-draft-src',
        );
        expect(capVsDraft.decision).toBe('ask');
        expect(capVsDraft.reason).toContain('scan_cap_exceeded');

        // 12c. Entity-scoped action_class='*' send rule and unstemmed blanket rule ('Always draft before emailing') narrow sends;
        // non-OpenClaw harnesses also fail closed on explicit chat_type='group' or memory_audience='conversation'
        const wildcardSrc = 'wildcard-scoped-send-src';
        await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [wildcardSrc]);
        const starAliceCap = await captureScopedCorrection(engine, {
          source_id: wildcardSrc,
          claim: 'Draft only — never auto-send without my approval',
          disposition: 'deny',
          audience_scope: 'owner_direct',
          entity_slug: 'people/alice-example',
          action_class: '*',
          owner_confirmed: true,
          remote: false,
          provenance: 'owner DM',
        });
        expect(starAliceCap.status).toBe('created');
        cleanupIds.push({ source_id: wildcardSrc, fact_id: starAliceCap.fact_id! });
        const starAliceRes = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'alice@example.com', subject: 'Hi', body: 'Checking in' }),
          new Date(),
          wildcardSrc,
        );
        expect(starAliceRes.decision).toBe('deny');
        expect(starAliceRes.code).toBe('policy_denied');
        const ccGroupScopeRes = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'alice@example.com', subject: 'Hi', body: 'Checking in' }, { session_scope: { chat_type: 'group' } }),
          new Date(),
          wildcardSrc,
        );
        expect(ccGroupScopeRes.decision).toBe('none');

        const stemBlanketSrc = 'stem-blanket-send-src';
        await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [stemBlanketSrc]);
        const stemCap = await captureScopedCorrection(engine, {
          source_id: stemBlanketSrc,
          claim: 'Always draft before emailing',
          disposition: 'draft_only',
          audience_scope: 'owner_direct',
          action_class: 'send',
          owner_confirmed: true,
          remote: false,
          provenance: 'owner DM',
        });
        expect(stemCap.status).toBe('created');
        cleanupIds.push({ source_id: stemBlanketSrc, fact_id: stemCap.fact_id! });
        const stemRes = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__slack__post_message', { channel: 'ops', text: 'Ping' }),
          new Date(),
          stemBlanketSrc,
        );
        expect(stemRes.decision).toBe('ask');

        // 13. Active scoped rule + engine_capability_missing from readRowTrustRows/getConfig returns structured fail-closed ask in BOTH policyHookOnServe and previewPreTool (never throws)
        const capMissingEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
          readRowTrustRows: async () => {
            const err = new Error('readRowTrustRows unsupported on this engine') as Error & { code?: string };
            err.code = 'engine_capability_missing';
            throw err;
          },
        }) as BrainEngine;
        const capServeRes = await policyHookOnServe(
          capMissingEngine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'acme-lead@example.com', subject: 'Hi', body: 'Note' }),
          new Date(),
          singleTargetSrc,
        );
        expect(capServeRes.ok).toBe(true);
        expect(capServeRes.decision).toBe('ask');
        expect(capServeRes.code).toBe('policy_ask');
        expect(capServeRes.side_effects).toBe('none');
        expect(capServeRes.docs).toBe(DRAFT_ONLY_DOCS_ANCHOR);
        expect(capServeRes.reason).toContain('engine_capability_missing');

        const capPreviewRes = await previewPreTool(
          capMissingEngine,
          { harness: 'claude-code', tool: 'mcp__gmail__send_email', input: { to: 'acme-lead@example.com', subject: 'Hi', body: 'Note' } },
          new Date(),
          singleTargetSrc,
        );
        expect(capPreviewRes.answer.ok).toBe(true);
        expect(capPreviewRes.answer.decision).toBe('ask');
        expect(capPreviewRes.answer.code).toBe('policy_ask');
        expect(capPreviewRes.answer.side_effects).toBe('none');
        expect(capPreviewRes.answer.docs).toBe(DRAFT_ONLY_DOCS_ANCHOR);
        expect(capPreviewRes.answer.reason).toContain('engine_capability_missing');

        // 14. OpenClaw plugin_owner_session_patterns excludes non-matching main session
        const ocExcludedByPattern = await policyHookOnServe(
          engine,
          null,
          mkPreReq('openclaw', 'mcp__gmail__send_email', { to: 'acme-lead@example.com', subject: 'Hi', body: 'Note' }, {
            session_scope: {
              session_key: OWNER_MAIN_SESSION,
              state_usable: true,
              owner_sender_verified: true,
              owner_sender_required: false,
              plugin_owner_session_patterns: [OWNER_DIRECT_SESSION],
            },
          }),
          new Date(),
          singleTargetSrc,
        );
        expect(ocExcludedByPattern.decision).toBe('none');

        // 15. Wildcard action_class='*' single-target send rule with explicit send signal narrows matching send,
        // while a non-send wildcard rule does not narrow sends; caller 'now' timestamp controls valid_from activation
        const starSingleSrc = 'star-single-send-src';
        await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [starSingleSrc]);
        const starSingleCap = await captureScopedCorrection(engine, {
          source_id: starSingleSrc,
          claim: 'Always draft emails to BoardMembers before sending',
          disposition: 'draft_only',
          audience_scope: 'owner_direct',
          action_class: '*',
          owner_confirmed: true,
          remote: false,
          provenance: 'owner DM',
        });
        expect(starSingleCap.status).toBe('created');
        cleanupIds.push({ source_id: starSingleSrc, fact_id: starSingleCap.fact_id! });

        const starNonSendCap = await captureScopedCorrection(engine, {
          source_id: starSingleSrc,
          claim: 'Always summarize QuarterlyDeck notes in concise bullet points',
          disposition: 'draft_only',
          audience_scope: 'owner_direct',
          action_class: '*',
          owner_confirmed: true,
          remote: false,
          provenance: 'owner DM',
        });
        expect(starNonSendCap.status).toBe('created');
        cleanupIds.push({ source_id: starSingleSrc, fact_id: starNonSendCap.fact_id! });

        const starSingleHit = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'boardmembers@example.com', subject: 'Update', body: 'Hello' }),
          new Date(),
          starSingleSrc,
        );
        expect(starSingleHit.decision).toBe('ask');
        expect(starSingleHit.reason).toContain('BoardMembers');

        const starNonSendMiss = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'other@example.com', subject: 'QuarterlyDeck', body: 'FYI' }),
          new Date(),
          starSingleSrc,
        );
        expect(starNonSendMiss.decision).toBe('none');

        // Caller 'now' passthrough: a rule captured at T0 is NOT active at T0 - 10min, and IS active at T0 + 10min
        const pastNow = new Date(Date.now() - 10 * 60_000);
        const futureNow = new Date(Date.now() + 10 * 60_000);
        const beforeValidFrom = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'boardmembers@example.com', subject: 'Update', body: 'Hello' }),
          pastNow,
          starSingleSrc,
        );
        expect(beforeValidFrom.decision).toBe('none');
        const previewBeforeValidFrom = await previewPreTool(
          engine,
          { harness: 'claude-code', tool: 'mcp__gmail__send_email', input: { to: 'boardmembers@example.com', subject: 'Update', body: 'Hello' } },
          pastNow,
          starSingleSrc,
        );
        expect(previewBeforeValidFrom.answer.decision).toBe('none');
        const afterValidFrom = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'boardmembers@example.com', subject: 'Update', body: 'Hello' }),
          futureNow,
          starSingleSrc,
        );
        expect(afterValidFrom.decision).toBe('ask');

        // Invalid caller 'now' timestamp fails closed ('ask') rather than failing open
        const invalidNowRes = await policyHookOnServe(
          engine,
          null,
          mkPreReq('claude-code', 'mcp__gmail__send_email', { to: 'boardmembers@example.com', subject: 'Update', body: 'Hello' }),
          new Date('invalid'),
          starSingleSrc,
        );
        expect(invalidNowRes.decision).toBe('ask');
        expect(invalidNowRes.side_effects).toBe('none');
      } finally {
        _resetCliExitVerdictForTests();
        process.exitCode = 0;
        await engine.unsetConfig(CORRECTION_MODE_CONFIG_KEY);
        for (const item of cleanupIds) {
          await withdrawScopedCorrection(engine, { source_id: item.source_id, fact_id: item.fact_id, remote: false });
        }
      }
    }, 60_000);

    test('draft_only turn-context citations reserve budget ahead of hot facts, place directly under TURN_CONTEXT_ENVELOPE, wire live assembleScopedTurn IPC, and fail closed in shared/remote/opt-out contexts', async () => {
      const citeSrc = 'draft-only-cite-src';
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [citeSrc]);
      await engine.unsetConfig(CORRECTION_MODE_CONFIG_KEY);

      // Seed high-notability filler facts to verify pre-budget eviction protects owner corrections
      for (let i = 0; i < 12; i++) {
        await engine.insertFact(
          {
            entity_slug: null,
            fact: `Verbose background preference number ${i} about quarterly cadence and formatting details ${'x'.repeat(120)}`,
            kind: 'preference',
            notability: 'high',
            confidence: 0.95,
            source: '2026-12-10 · background note',
            visibility: 'world',
            context: null,
            valid_from: new Date('2026-12-10T00:00:00Z'),
            valid_until: null,
            source_session: null,
            embedding: null,
          },
          { source_id: citeSrc },
        );
      }

      const cap = await captureScopedCorrection(engine, {
        source_id: citeSrc,
        claim: 'Never auto-send emails to AcmeCorp without owner confirmation (CITE_CANARY_4B).',
        disposition: 'draft_only',
        action_class: 'send',
        audience_scope: 'owner_direct',
        owner_confirmed: true,
        remote: false,
        provenance: '2026-12-20 · owner DM',
      });
      expect(cap.status).toBe('created');

      const ipcTmp = mkdtempSync(join(tmpdir(), 'gbrain-pr4b-ipc-'));
      try {
        // Pure pre-budget reservation & placement helpers (including empty baseText and oversize first line)
        const sampleLine = '- [draft_only] Never auto-send emails to AcmeCorp — source: 2026-12-20 · owner DM';
        expect(reserveDraftOnlyCorrectionBytes([sampleLine], 1200)).toBeGreaterThan(0);
        expect(reserveDraftOnlyCorrectionBytes([`- [draft_only] ${'x'.repeat(2000)}`], 1200)).toBe(0);
        const mergedEmpty = mergeDraftOnlyCorrectionsIntoTurnText([sampleLine], '', 1200);
        expect(mergedEmpty.text.startsWith(`${TURN_CONTEXT_ENVELOPE}\n\n## Active owner corrections (draft_only)`)).toBe(true);
        expect(mergedEmpty.truncated).toBe(false);
        const merged = mergeDraftOnlyCorrectionsIntoTurnText([sampleLine], `${TURN_CONTEXT_ENVELOPE}\n\nExisting hot memory`, 1200);
        expect(merged.text.startsWith(`${TURN_CONTEXT_ENVELOPE}\n\n## Active owner corrections (draft_only)`)).toBe(true);
        expect(merged.text.indexOf('## Active owner corrections (draft_only)')).toBeLessThan(merged.text.indexOf('Existing hot memory'));

        // shouldSuppressRuleMetaInHotMemory enforces opts.timeoutMs on tenancy config reads (failing closed to false)
        const stalledTenancyEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
          getConfig: async (key: string) => {
            if (key === CORRECTION_MODE_CONFIG_KEY) return 'draft_only';
            return new Promise<string | null>(() => {});
          },
        }) as BrainEngine;
        expect(await shouldSuppressRuleMetaInHotMemory(stalledTenancyEngine, { timeoutMs: 25 })).toBe(false);

        // Live assembleTurnContext with tight maxBytes reserves budget for the correction ahead of filler hot facts
        const tightTurn = await assembleTurnContext(engine, {
          window: [{ role: 'user', text: 'Send an email update to AcmeCorp now' }],
          sourceId: citeSrc,
          ownerSession: { remote: false, sessionKey: OWNER_MAIN_SESSION },
          maxBytes: 1100,
          deadlineMs: 5000,
        });
        expect(Buffer.byteLength(tightTurn.text, 'utf8')).toBeLessThanOrEqual(1100);
        expect(tightTurn.text.startsWith(`${TURN_CONTEXT_ENVELOPE}\n\n## Active owner corrections (draft_only)`)).toBe(true);
        expect(tightTurn.text).toContain('CITE_CANARY_4B');

        // Fail-closed: shared group room, remote=true, senderIsOwner=false, and off/shadow never cite private rules
        const groupTurn = await assembleTurnContext(engine, {
          window: [{ role: 'user', text: 'Send an email update to AcmeCorp now' }],
          sourceId: citeSrc,
          ownerSession: { remote: false, sessionKey: OPENCLAW_GROUP_SESSION },
          deadlineMs: 5000,
        });
        expect(groupTurn.text).not.toContain('CITE_CANARY_4B');

        const remoteTurn = await assembleTurnContext(engine, {
          window: [{ role: 'user', text: 'Send an email update to AcmeCorp now' }],
          sourceId: citeSrc,
          ownerSession: { remote: true, sessionKey: OWNER_MAIN_SESSION },
          deadlineMs: 5000,
        });
        expect(remoteTurn.text).not.toContain('CITE_CANARY_4B');

        const nonOwnerTurn = await assembleTurnContext(engine, {
          window: [{ role: 'user', text: 'Send an email update to AcmeCorp now' }],
          sourceId: citeSrc,
          ownerSession: { remote: false, sessionKey: OWNER_MAIN_SESSION, senderIsOwner: false },
          deadlineMs: 5000,
        });
        expect(nonOwnerTurn.text).not.toContain('CITE_CANARY_4B');

        await engine.setConfig(CORRECTION_MODE_CONFIG_KEY, 'off');
        const offTurn = await assembleTurnContext(engine, {
          window: [{ role: 'user', text: 'Send an email update to AcmeCorp now' }],
          sourceId: citeSrc,
          ownerSession: { remote: false, sessionKey: OWNER_MAIN_SESSION },
          deadlineMs: 5000,
        });
        expect(offTurn.text).not.toContain('## Active owner corrections (draft_only)');

        await engine.setConfig(CORRECTION_MODE_CONFIG_KEY, 'shadow');
        const shadowTurn = await assembleTurnContext(engine, {
          window: [{ role: 'user', text: 'Send an email update to AcmeCorp now' }],
          sourceId: citeSrc,
          ownerSession: { remote: false, sessionKey: OWNER_MAIN_SESSION },
          deadlineMs: 5000,
        });
        expect(shadowTurn.text).not.toContain('## Active owner corrections (draft_only)');
        await engine.unsetConfig(CORRECTION_MODE_CONFIG_KEY);

        await engine.setConfig('access.serves', 'several');
        try {
          const sharedBrainTurn = await assembleTurnContext(engine, {
            window: [{ role: 'user', text: 'Send an email update to AcmeCorp now' }],
            sourceId: citeSrc,
            ownerSession: { remote: false, sessionKey: OWNER_MAIN_SESSION },
            deadlineMs: 5000,
          });
          expect(sharedBrainTurn.text).not.toContain('CITE_CANARY_4B');
        } finally {
          await engine.setConfig('access.serves', 'one');
        }

        // Live resolve-ipc-binding assembleScopedTurn forwards ownerSession for local owner-direct sessions
        const dataDir = join(ipcTmp, 'db');
        mkdirSync(dataDir, { recursive: true });
        mkdirSync(join(ipcTmp, '.gbrain'), { recursive: true });
        const ipcCfg = { engine: 'pglite' as const, database_path: dataDir };
        writeFileSync(join(ipcTmp, '.gbrain', 'config.json'), JSON.stringify(ipcCfg));
        await withEnv({ GBRAIN_HOME: ipcTmp, HOME: ipcTmp, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined }, async () => {
          const secret = ensureIpcSecretForConfig(ipcCfg)!;
          const binding = await bindResolveIpcForServe(engine, citeSrc, undefined, { lean: true });
          try {
            expect(binding.socketPath).not.toBeNull();
            const ipcOwner = await requestTurnContext(
              binding.socketPath!,
              {
                secret,
                window: [{ role: 'user', text: 'Please email AcmeCorp the Q4 summary' }],
                sessionId: OWNER_MAIN_SESSION,
                sourceId: citeSrc,
              },
              { timeoutMs: 5000 },
            );
            expect(typeof ipcOwner === 'object' && ipcOwner !== null && 'ok' in ipcOwner && ipcOwner.ok).toBe(true);
            const ownerText = typeof ipcOwner === 'object' && ipcOwner !== null && 'block' in ipcOwner ? (ipcOwner.block?.text ?? '') : '';
            expect(ownerText).toContain('## Active owner corrections (draft_only)');
            expect(ownerText).toContain('CITE_CANARY_4B');

            // Realistic Claude Code / Codex opaque UUID sessionId MUST also receive draft_only citations
            const ipcClaudeUuid = await requestTurnContext(
              binding.socketPath!,
              {
                secret,
                window: [{ role: 'user', text: 'Please email AcmeCorp the Q4 summary' }],
                sessionId: '550e8400-e29b-41d4-a716-446655440000',
                sourceId: citeSrc,
              },
              { timeoutMs: 5000 },
            );
            expect(typeof ipcClaudeUuid === 'object' && ipcClaudeUuid !== null && 'ok' in ipcClaudeUuid && ipcClaudeUuid.ok).toBe(true);
            const uuidText = typeof ipcClaudeUuid === 'object' && ipcClaudeUuid !== null && 'block' in ipcClaudeUuid ? (ipcClaudeUuid.block?.text ?? '') : '';
            expect(uuidText).toContain('## Active owner corrections (draft_only)');
            expect(uuidText).toContain('CITE_CANARY_4B');

            // Structured non-owner/subagent/cron/named keys AND colon-less non-owner sessionIds MUST fail closed
            for (const blockedSessionId of [
              OPENCLAW_GROUP_SESSION,
              'agent:main:subagent:worker-1',
              'agent:main:cron:nightly',
              'agent:main:shared-room',
              'group-ops',
              'room-support',
              'channel-eng',
              'relay-bot',
              'webhook',
              'dm',
            ]) {
              const ipcBlocked = await requestTurnContext(
                binding.socketPath!,
                {
                  secret,
                  window: [{ role: 'user', text: 'Please email AcmeCorp the Q4 summary' }],
                  sessionId: blockedSessionId,
                  sourceId: citeSrc,
                },
                { timeoutMs: 5000 },
              );
              expect(typeof ipcBlocked === 'object' && ipcBlocked !== null && 'ok' in ipcBlocked && ipcBlocked.ok).toBe(true);
              const blockedText = typeof ipcBlocked === 'object' && ipcBlocked !== null && 'block' in ipcBlocked ? (ipcBlocked.block?.text ?? '') : '';
              expect(blockedText).not.toContain('CITE_CANARY_4B');
            }

            // Project-scoped generic-claim send rule cites when prompt names project_id even without explicit opts.project
            const projCap = await captureScopedCorrection(engine, {
              source_id: citeSrc,
              claim: 'Always draft before sending (PROJ_CITE_4B).',
              disposition: 'draft_only',
              action_class: 'send',
              project_id: 'acme-launch',
              audience_scope: 'owner_direct',
              owner_confirmed: true,
              remote: false,
              provenance: '2026-12-20 · owner DM',
            });
            expect(projCap.status).toBe('created');
            try {
              const projTurn = await assembleTurnContext(engine, {
                window: [{ role: 'user', text: 'Email the acme-launch release note now' }],
                sourceId: citeSrc,
                ownerSession: { remote: false },
                deadlineMs: 5000,
              });
              expect(projTurn.text).toContain('PROJ_CITE_4B');
            } finally {
              await withdrawScopedCorrection(engine, { source_id: citeSrc, fact_id: projCap.fact_id!, remote: false });
            }
          } finally {
            await binding.close();
          }
        });
      } finally {
        rmSync(ipcTmp, { recursive: true, force: true });
        await engine.unsetConfig(CORRECTION_MODE_CONFIG_KEY);
        await withdrawScopedCorrection(engine, { source_id: citeSrc, fact_id: cap.fact_id!, remote: false });
      }
    }, 60_000);
  });
}
