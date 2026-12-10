/**
 * P0 Fail-Closed Session/Room Scope Privacy Gate tests (GST-5467 / GST-5623).
 *
 * Verifies that shared groups, channels, relays, webhooks, unverified DMs,
 * non-owner agents, and non-owner senders receive ZERO owner-scoped brain
 * injection (reflex pointers, core memory, learned/at-risk notices, checkpoint
 * manifests, live calendar/tasks, backup notices, or owner-corpus compaction
 * spooling), while strictly per-session Context Folding + unfold(id) remain
 * active and isolated on every session.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGBrainContextEngine } from '../src/core/context-engine.ts';
import { openclawSkillLoaderJs } from '../src/core/setup/openclaw-skill-plugin-code.ts';
import pluginEntry from '../src/openclaw-context-engine.ts';
import { createOpenClawCoreLane } from '../src/core/context/openclaw-core.ts';
import { ContextFoldStore } from '../src/core/context/folding.ts';
import {
  classifySessionOwnerScope,
  matchSessionGlob,
  readScopeContextFromRecords,
  sessionScopePolicyFromPluginConfig,
} from '../src/core/context/session-scope.ts';
import { TurnTailCoordinator } from '../src/core/context/turn-tail.ts';
import { withEnv } from './helpers/with-env.ts';

function extractMsgText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === 'object' && 'text' in b && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : ''))
      .join('\n');
  }
  return String(content ?? '');
}

function makePrivateOwnerWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-scope-privacy-'));
  mkdirSync(join(dir, 'memory'), { recursive: true });
  mkdirSync(join(dir, 'ops'), { recursive: true });
  writeFileSync(
    join(dir, 'memory', 'heartbeat-state.json'),
    JSON.stringify({ homeLocation: { city: 'PrivateHomeCity', timezone: 'America/Los_Angeles' } }),
  );
  writeFileSync(
    join(dir, 'memory', 'upcoming-flights.json'),
    JSON.stringify({ flights: [{ status: 'active', flightNumber: 'UA999', origin: 'SFO', destination: 'JFK' }] }),
  );
  writeFileSync(
    join(dir, 'ops', 'tasks.md'),
    '## Today\n- [ ] OWNER_PRIVATE_TASK_CANARY\n',
  );
  return dir;
}

describe('P0 fail-closed session/room scope classifier', () => {
  test.each([
    ['agent:main:telegram:group:-100123456', 'group'],
    ['agent:main:telegram:group:-100123456:topic:42', 'group'],
    ['agent:main:telegram:supergroup:-100999', 'group'],
    ['agent:main:slack:channel:C01234', 'channel'],
    ['agent:main:slack:channel:C01234:thread:1700.01', 'channel'],
    ['agent:main:discord:guild:123:channel:456', 'group'],
    ['agent:main:relay-peer-a', 'relay'],
    ['agent:main:relay:peer-a', 'relay'],
    ['relay-peer-b', 'relay'],
    ['hook:gmail:evt-1', 'webhook'],
    ['agent:main:hook:webhook-1', 'webhook'],
    ['agent:main:telegram:direct:999999', 'direct'],
    ['agent:main:discord:dm:888888', 'direct'],
    ['agent:main:whatsapp:chat:5551234', 'unknown'],
    ['agent:main:chat:thread:t-99', 'conversation'],
  ] as const)('denies non-owner / shared sessionKey %s (class=%s)', (sessionKey, expectedClass) => {
    const decision = classifySessionOwnerScope({ sessionKey });
    expect(decision.ownerBrainAllowed).toBe(false);
    expect(decision.sessionClass).toBe(expectedClass);
  });

  test('hard denies override even broad wildcard ownerSessionPatterns', () => {
    const broadPolicy = { ownerAgentIds: ['main'], ownerSessionPatterns: ['agent:main:*'] };
    for (const sessionKey of [
      'agent:main:telegram:group:-100123',
      'agent:main:slack:channel:C999',
      'agent:main:relay-peer-a',
      'agent:main:hook:evt',
    ]) {
      expect(classifySessionOwnerScope({ sessionKey, policy: broadPolicy }).ownerBrainAllowed).toBe(false);
    }
    expect(
      classifySessionOwnerScope({
        sessionKey: 'agent:main:main',
        senderIsOwner: false,
        policy: broadPolicy,
      }).ownerBrainAllowed,
    ).toBe(false);
    expect(
      classifySessionOwnerScope({
        sessionKey: 'agent:main:main',
        memoryAudience: { kind: 'conversation' },
        policy: broadPolicy,
      }).ownerBrainAllowed,
    ).toBe(false);
    expect(
      classifySessionOwnerScope({
        sessionKey: 'agent:main:main',
        inputProvenance: { kind: 'inter_session' },
        policy: broadPolicy,
      }).ownerBrainAllowed,
    ).toBe(false);
    expect(
      classifySessionOwnerScope({
        sessionKey: 'agent:main:main',
        channelContext: { chat: { type: 'supergroup' } },
        policy: broadPolicy,
      }).ownerBrainAllowed,
    ).toBe(false);
  });

  test('enforces ownerAgentIds, ownerSessionPatterns, and strictOwnerScope fail-closed', () => {
    const policy = sessionScopePolicyFromPluginConfig({
      ownerAgentIds: ['main'],
      ownerSessionPatterns: ['agent:main:main', 'agent:main:telegram:direct:owner-*'],
    });
    expect(classifySessionOwnerScope({ sessionKey: 'agent:main:main', policy }).ownerBrainAllowed).toBe(true);
    expect(classifySessionOwnerScope({ sessionKey: 'agent:main:telegram:direct:owner-42', policy }).ownerBrainAllowed).toBe(true);
    expect(classifySessionOwnerScope({ sessionKey: 'agent:main:telegram:direct:stranger-7', policy }).ownerBrainAllowed).toBe(false);
    expect(classifySessionOwnerScope({ sessionKey: 'agent:other:main', policy }).ownerBrainAllowed).toBe(false);
    expect(classifySessionOwnerScope({ sessionKey: undefined, policy }).ownerBrainAllowed).toBe(false);

    // Default policy denies non-main agents, single-segment custom keys, and unverified multi-segment keys fail-closed!
    expect(classifySessionOwnerScope({ sessionKey: 'agent:support:main' }).ownerBrainAllowed).toBe(false);
    expect(classifySessionOwnerScope({ sessionKey: 'agent:support:subagent:x' }).ownerBrainAllowed).toBe(false);
    expect(classifySessionOwnerScope({ sessionKey: 'agent:support:cron:daily' }).ownerBrainAllowed).toBe(false);
    expect(classifySessionOwnerScope({ sessionKey: 'agent:support:one' }).ownerBrainAllowed).toBe(false);
    expect(classifySessionOwnerScope({ sessionKey: 'custom-room-123' }).ownerBrainAllowed).toBe(false);
    expect(classifySessionOwnerScope({ sessionKey: 'agent:main:fresh-local' }).ownerBrainAllowed).toBe(true);
    expect(classifySessionOwnerScope({ sessionKey: 'main' }).ownerBrainAllowed).toBe(true);
    expect(classifySessionOwnerScope({ sessionKey: 'agent:main:main' }).ownerBrainAllowed).toBe(true);

    // Subagent spawn lineage inherits parent room denial and cannot bypass group/channel/relay gates!
    const childSubagent = 'agent:main:subagent:child-1';
    const childNoParent = 'agent:main:subagent:child-no-parent';
    const parentSlackChannel = 'agent:main:slack:channel:C01234';
    const parentMain = 'agent:main:main';
    expect(
      classifySessionOwnerScope({
        sessionKey: childSubagent,
        spawnedBy: 'agent:main:telegram:group:-100123456',
      }).ownerBrainAllowed,
    ).toBe(false);
    expect(
      classifySessionOwnerScope({
        sessionKey: childSubagent,
        parentSessionKey: parentSlackChannel,
        policy: { ownerAgentIds: ['main'], ownerSessionPatterns: ['agent:main:*'] },
      }).ownerBrainAllowed,
    ).toBe(false);
    expect(
      classifySessionOwnerScope({
        sessionKey: childSubagent,
        requesterSessionKey: parentMain,
        policy: { strictOwnerScope: true },
      }).ownerBrainAllowed,
    ).toBe(true);
    expect(
      classifySessionOwnerScope({
        sessionKey: childNoParent,
        policy: { strictOwnerScope: true },
      }).ownerBrainAllowed,
    ).toBe(false);

    // Nested subagent (group -> subagent A -> subagent B) cannot bypass via subagent parent alone!
    const nestedChild = 'agent:main:subagent:child-2';
    expect(
      classifySessionOwnerScope({
        sessionKey: nestedChild,
        spawnedBy: childSubagent,
      }).ownerBrainAllowed,
    ).toBe(false);
    // Multi-field lineage: a group requesterSessionKey still denies even when immediate parent is main!
    const groupOrigin = 'agent:main:telegram:group:-100123456';
    expect(
      classifySessionOwnerScope({
        sessionKey: nestedChild,
        parentSessionKey: parentMain,
        requesterSessionKey: groupOrigin,
      }).ownerBrainAllowed,
    ).toBe(false);
    // Nested subagent with verified owner non-subagent root alongside subagent parent IS allowed
    // in both default and strictOwnerScope modes, while unverified or tainted roots stay denied.
    expect(
      classifySessionOwnerScope({
        sessionKey: nestedChild,
        spawnedBy: childSubagent,
        requesterSessionKey: parentMain,
      }).ownerBrainAllowed,
    ).toBe(true);
    expect(
      classifySessionOwnerScope({
        sessionKey: nestedChild,
        spawnedBy: childSubagent,
        requesterSessionKey: parentMain,
        policy: { strictOwnerScope: true },
      }).ownerBrainAllowed,
    ).toBe(true);
    expect(
      classifySessionOwnerScope({
        sessionKey: nestedChild,
        spawnedBy: childSubagent,
        policy: { strictOwnerScope: true },
      }).ownerBrainAllowed,
    ).toBe(false);
    expect(
      classifySessionOwnerScope({
        sessionKey: nestedChild,
        spawnedBy: childSubagent,
        requesterSessionKey: groupOrigin,
        policy: { strictOwnerScope: true },
      }).ownerBrainAllowed,
    ).toBe(false);
    const foreignSubagent = 'agent:other:subagent:parent';
    expect(
      classifySessionOwnerScope({
        sessionKey: nestedChild,
        spawnedBy: foreignSubagent,
        requesterSessionKey: parentMain,
        policy: { strictOwnerScope: true },
      }).ownerBrainAllowed,
    ).toBe(false);

    // DM peer literally named "subagent" and bare "subagent:foo" MUST NOT elevate to privileged subagent!
    const dmNamedSubagent = 'agent:main:telegram:direct:subagent';
    expect(classifySessionOwnerScope({ sessionKey: dmNamedSubagent }).ownerBrainAllowed).toBe(false);
    expect(classifySessionOwnerScope({ sessionKey: dmNamedSubagent }).sessionClass).toBe('direct');
    const bareSubagent = 'subagent:orphan-1';
    expect(classifySessionOwnerScope({ sessionKey: bareSubagent }).ownerBrainAllowed).toBe(false);

    // Conflicting explicit agentId vs sessionKey agent MUST fail closed!
    const supportMain = 'agent:support:main';
    expect(
      classifySessionOwnerScope({ sessionKey: supportMain, agentId: 'main' }).ownerBrainAllowed,
    ).toBe(false);
    expect(
      classifySessionOwnerScope({ sessionKey: supportMain, agentId: 'main' }).reason,
    ).toBe('agent_identity_conflict');

    // Negative sender/audience signals in ANY record win over permissive signals in earlier records!
    const mergedConflict = readScopeContextFromRecords(
      { senderIsOwner: true, memoryAudience: { kind: 'owner-private' } },
      { senderIsOwner: false, memoryAudience: { kind: 'conversation' } },
    );
    expect(mergedConflict.senderIsOwner).toBe(false);
    expect(mergedConflict.memoryAudience).toEqual({ kind: 'conversation' });
    expect(classifySessionOwnerScope({ sessionKey: parentMain, ...mergedConflict }).ownerBrainAllowed).toBe(false);

    // Unattested external DM routed onto agent:main:main (even when allowlisted via ownerSessionPatterns!),
    // keyless legacy calls, local 3-segment sessions, or whitespace-padded group keys ALL fail closed!
    expect(
      classifySessionOwnerScope({
        sessionKey: parentMain,
        channelContext: { chat: { type: 'private' } },
        policy: { ownerSessionPatterns: [parentMain] },
      }).ownerBrainAllowed,
    ).toBe(false);
    expect(
      classifySessionOwnerScope({
        sessionKey: undefined,
        channelContext: { chat: { type: 'private' } },
      }).ownerBrainAllowed,
    ).toBe(false);
    const localWorkSession = 'agent:main:work';
    expect(
      classifySessionOwnerScope({
        sessionKey: localWorkSession,
        channelContext: { chat: { type: 'private' } },
      }).ownerBrainAllowed,
    ).toBe(false);
    const paddedGroupKey = 'agent:main: group';
    expect(classifySessionOwnerScope({ sessionKey: paddedGroupKey }).ownerBrainAllowed).toBe(false);
    expect(
      classifySessionOwnerScope({
        sessionKey: parentMain,
        channelContext: { chat: { type: 'private' } },
        senderIsOwner: true,
      }).ownerBrainAllowed,
    ).toBe(true);

    // strictOwnerScope rejects unscoped/anonymous keys
    expect(classifySessionOwnerScope({ sessionKey: undefined, policy: { strictOwnerScope: true } }).ownerBrainAllowed).toBe(false);
    expect(classifySessionOwnerScope({ sessionKey: 'agent:main:fresh-local', policy: { strictOwnerScope: true } }).ownerBrainAllowed).toBe(false);
    expect(classifySessionOwnerScope({ sessionKey: 'agent:main:main', policy: { strictOwnerScope: true } }).ownerBrainAllowed).toBe(true);
    const ownerDm = 'agent:main:telegram:direct:123';
    expect(
      classifySessionOwnerScope({
        sessionKey: ownerDm,
        memoryAudience: { kind: 'owner-private' },
        policy: { strictOwnerScope: true },
      }).ownerBrainAllowed,
    ).toBe(true);

    // Glob helper sanity
    expect(matchSessionGlob('agent:main:*', 'AGENT:MAIN:TOPIC-1')).toBe(true);
    expect(matchSessionGlob('agent:main:main', 'agent:main:other')).toBe(false);
  });

  test('wildcard ownerSessionPatterns cannot bypass strictOwnerScope missing-lineage gate for subagents (GST-5998)', async () => {
    const orphanSubagent = 'agent:main:subagent:orphan-1';
    const pinnedSubagent = 'agent:main:subagent:pinned-worker-1';
    const ownerMain = 'agent:main:main';

    // Any wildcard glob in ownerSessionPatterns MUST fail closed under strictOwnerScope when lineage is absent
    for (const patterns of [
      ['agent:main:subagent:*'],
      ['agent:main:main', 'agent:main:subagent:*'],
      ['agent:main:*'],
      ['*'],
      ['agent:main:subagent:orphan-*'],
    ]) {
      const decision = classifySessionOwnerScope({
        sessionKey: orphanSubagent,
        policy: { ownerAgentIds: ['main'], ownerSessionPatterns: patterns, strictOwnerScope: true },
      });
      expect(decision).toMatchObject({
        ownerBrainAllowed: false,
        sessionClass: 'subagent',
        reason: 'strict_subagent_missing_lineage',
      });
    }

    // Valid owner parent lineage passes under strictOwnerScope even when subagents match a wildcard allowlist
    const strictWithWildcard = {
      ownerAgentIds: ['main'],
      ownerSessionPatterns: [ownerMain, 'agent:main:subagent:*'],
      strictOwnerScope: true,
    };
    for (const lineage of [
      { parentSessionKey: ownerMain },
      { spawnedBy: ownerMain },
      { requesterSessionKey: ownerMain },
    ]) {
      expect(
        classifySessionOwnerScope({
          sessionKey: orphanSubagent,
          ...lineage,
          policy: strictWithWildcard,
        }),
      ).toMatchObject({ ownerBrainAllowed: true, sessionClass: 'subagent', reason: 'session_key_subagent' });
    }

    // Nested subagent with only another subagent parent stays denied; adding verified owner root allows it; tainted root denies it
    const nestedChild2 = 'agent:main:subagent:child-2';
    const parentSubagent1 = 'agent:main:subagent:parent-1';
    const groupOrigin = 'agent:main:telegram:group:-100123456';
    expect(
      classifySessionOwnerScope({
        sessionKey: nestedChild2,
        spawnedBy: parentSubagent1,
        policy: strictWithWildcard,
      }),
    ).toMatchObject({ ownerBrainAllowed: false, sessionClass: 'subagent', reason: 'nested_subagent_unverified_origin' });
    expect(
      classifySessionOwnerScope({
        sessionKey: nestedChild2,
        spawnedBy: parentSubagent1,
        requesterSessionKey: ownerMain,
        policy: strictWithWildcard,
      }),
    ).toMatchObject({ ownerBrainAllowed: true, sessionClass: 'subagent', reason: 'session_key_subagent' });
    expect(
      classifySessionOwnerScope({
        sessionKey: nestedChild2,
        spawnedBy: parentSubagent1,
        requesterSessionKey: groupOrigin,
        policy: strictWithWildcard,
      }),
    ).toMatchObject({ ownerBrainAllowed: false, reason: 'non_owner_spawn_lineage' });

    // Exact non-wildcard session key pins that specific subagent only
    const pinnedPolicy = {
      ownerAgentIds: ['main'],
      ownerSessionPatterns: [pinnedSubagent, 'agent:main:subagent:*'],
      strictOwnerScope: true,
    };
    expect(classifySessionOwnerScope({ sessionKey: pinnedSubagent, policy: pinnedPolicy })).toMatchObject({
      ownerBrainAllowed: true,
      sessionClass: 'subagent',
      reason: 'session_key_subagent',
    });
    expect(classifySessionOwnerScope({ sessionKey: orphanSubagent, policy: pinnedPolicy })).toMatchObject({
      ownerBrainAllowed: false,
      sessionClass: 'subagent',
      reason: 'strict_subagent_missing_lineage',
    });

    // Host attestation (senderIsOwner: true) still allows subagent under strictOwnerScope
    expect(
      classifySessionOwnerScope({
        sessionKey: orphanSubagent,
        senderIsOwner: true,
        policy: strictWithWildcard,
      }),
    ).toMatchObject({ ownerBrainAllowed: true, sessionClass: 'subagent', reason: 'session_key_subagent' });

    // Non-strict mode preserves backwards compatibility for subagents
    expect(
      classifySessionOwnerScope({
        sessionKey: orphanSubagent,
        policy: { ownerAgentIds: ['main'], ownerSessionPatterns: ['agent:main:subagent:*'] },
      }),
    ).toMatchObject({ ownerBrainAllowed: true, sessionClass: 'subagent', reason: 'session_key_subagent' });

    // End-to-end ContextEngine.assemble() + compact() deny orphan subagent under strictOwnerScope + wildcard pattern
    const ws = makePrivateOwnerWorkspace();
    try {
      const engine = createGBrainContextEngine({
        workspaceDir: ws,
        contextFolding: false,
        sessionScopePolicy: strictWithWildcard,
      });
      const orphanRes = await engine.assemble({
        sessionId: 'sub-orphan',
        sessionKey: orphanSubagent,
        messages: [],
        prompt: 'Check tasks',
      });
      expect(orphanRes.systemPromptAddition).toBeUndefined();
      const orphanCompact = await engine.compact({
        sessionId: 'sub-orphan',
        sessionKey: orphanSubagent,
        sessionFile: join(ws, 'missing.jsonl'),
      });
      expect(orphanCompact.result?.gbrain_checkpoint).toEqual({ status: 'skipped', reason: 'non_owner_session' });

      const attestedRes = await engine.assemble({
        sessionId: 'sub-valid',
        sessionKey: orphanSubagent,
        messages: [],
        prompt: 'Check tasks',
        runtimeContext: { requesterSessionKey: ownerMain },
      });
      expect(attestedRes.systemPromptAddition).toContain('OWNER_PRIVATE_TASK_CANARY');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('cron sessions preserve default compatibility while strictOwnerScope scopes trusted crons cleanly (GST-5998)', () => {
    const trustedCron = 'agent:main:cron:owner-daily';
    const untrustedCron = 'agent:main:cron:external-poll';

    // Default (strictOwnerScope: false): owner agent crons remain allowed
    expect(classifySessionOwnerScope({ sessionKey: trustedCron })).toMatchObject({
      ownerBrainAllowed: true,
      sessionClass: 'cron',
      reason: 'session_key_cron',
    });

    // strictOwnerScope: true without patterns denies crons fail-closed
    expect(classifySessionOwnerScope({ sessionKey: trustedCron, policy: { strictOwnerScope: true } })).toMatchObject({
      ownerBrainAllowed: false,
      sessionClass: 'cron',
      reason: 'strict_owner_scope',
    });

    // Broad catch-all wildcard (agent:main:*) does NOT bypass strictOwnerScope for crons or local named sessions
    const catchAllStrict = { ownerAgentIds: ['main'], ownerSessionPatterns: ['agent:main:*'], strictOwnerScope: true };
    expect(classifySessionOwnerScope({ sessionKey: untrustedCron, policy: catchAllStrict })).toMatchObject({
      ownerBrainAllowed: false,
      sessionClass: 'cron',
      reason: 'strict_owner_scope',
    });
    const freshLocal = 'agent:main:fresh-local';
    expect(classifySessionOwnerScope({ sessionKey: freshLocal, policy: catchAllStrict })).toMatchObject({
      ownerBrainAllowed: false,
      sessionClass: 'unknown',
      reason: 'strict_owner_scope',
    });

    // Under strictOwnerScope, catch-all wildcards MUST NOT attest direct, conversation, or unrecognized keys (nor children spawned from them)
    const strictDirect = 'agent:main:telegram:direct:stranger-99';
    const strictConv = 'agent:main:chat:thread:t-99';
    const strictUnknown = 'agent:main:whatsapp:chat:5551234';
    const strictChild = 'agent:main:subagent:from-wildcard-parent';
    expect(classifySessionOwnerScope({ sessionKey: strictDirect, policy: catchAllStrict })).toMatchObject({
      ownerBrainAllowed: false,
      sessionClass: 'direct',
      reason: 'direct_unverified_owner',
    });
    expect(classifySessionOwnerScope({ sessionKey: strictConv, policy: catchAllStrict })).toMatchObject({
      ownerBrainAllowed: false,
      sessionClass: 'conversation',
      reason: 'session_key_conversation',
    });
    expect(classifySessionOwnerScope({ sessionKey: strictUnknown, policy: catchAllStrict })).toMatchObject({
      ownerBrainAllowed: false,
      sessionClass: 'unknown',
      reason: 'session_key_unverified',
    });
    for (const parentKey of [strictDirect, strictConv, strictUnknown]) {
      expect(classifySessionOwnerScope({ sessionKey: strictChild, spawnedBy: parentKey, policy: catchAllStrict })).toMatchObject({
        ownerBrainAllowed: false,
        reason: 'non_owner_spawn_lineage',
      });
    }
    // Exact non-wildcard key or host senderIsOwner still attests direct/conversation/unknown under strictOwnerScope
    expect(
      classifySessionOwnerScope({
        sessionKey: strictDirect,
        policy: { ownerAgentIds: ['main'], ownerSessionPatterns: [strictDirect], strictOwnerScope: true },
      }),
    ).toMatchObject({ ownerBrainAllowed: true, sessionClass: 'direct', reason: 'direct_verified_owner' });
    expect(
      classifySessionOwnerScope({
        sessionKey: strictDirect,
        senderIsOwner: true,
        policy: catchAllStrict,
      }),
    ).toMatchObject({ ownerBrainAllowed: true, sessionClass: 'direct', reason: 'direct_verified_owner' });

    // Malformed empty-agent and whitespace-padded keys MUST fail closed (never elevate to owner main)
    for (const badKey of ['agent::main', 'agent:   :main', 'agent::subagent:x', 'agent::cron:daily', 'agent::work', 'agent:main:   ']) {
      expect(classifySessionOwnerScope({ sessionKey: badKey }).ownerBrainAllowed).toBe(false);
    }
    const paddedExcluded = 'agent: support :main';
    expect(classifySessionOwnerScope({ sessionKey: paddedExcluded, policy: { excludedAgentIds: ['support'] } })).toMatchObject({
      ownerBrainAllowed: false,
      reason: 'agent_excluded',
    });

    // Explicit cron namespace allowlist (agent:main:cron:*) opts owner crons in under strictOwnerScope
    const allOwnerCronsStrict = {
      ownerAgentIds: ['main'],
      ownerSessionPatterns: ['agent:main:main', 'agent:main:cron:*'],
      strictOwnerScope: true,
    };
    expect(classifySessionOwnerScope({ sessionKey: trustedCron, policy: allOwnerCronsStrict })).toMatchObject({
      ownerBrainAllowed: true,
      sessionClass: 'cron',
      reason: 'session_key_cron',
    });
    // Hard denies still override even explicit agent:main:cron:*
    expect(classifySessionOwnerScope({ sessionKey: trustedCron, trigger: 'event', policy: allOwnerCronsStrict }).ownerBrainAllowed).toBe(false);
    expect(classifySessionOwnerScope({ sessionKey: trustedCron, senderIsOwner: false, policy: allOwnerCronsStrict }).ownerBrainAllowed).toBe(false);
    expect(classifySessionOwnerScope({ sessionKey: trustedCron, memoryAudience: { kind: 'conversation' }, policy: allOwnerCronsStrict }).ownerBrainAllowed).toBe(false);

    // Scoped cron prefix allowlist admits trusted crons (and their subagents) while excluding untrusted crons (and theirs)
    const scopedCronStrict = {
      ownerAgentIds: ['main'],
      ownerSessionPatterns: ['agent:main:main', 'agent:main:cron:owner-*', 'agent:main:subagent:*'],
      strictOwnerScope: true,
    };
    expect(classifySessionOwnerScope({ sessionKey: trustedCron, policy: scopedCronStrict })).toMatchObject({
      ownerBrainAllowed: true,
      sessionClass: 'cron',
      reason: 'session_key_cron',
    });
    expect(classifySessionOwnerScope({ sessionKey: untrustedCron, policy: scopedCronStrict })).toMatchObject({
      ownerBrainAllowed: false,
      sessionClass: 'cron',
      reason: 'session_not_in_owner_patterns',
    });
    const fromTrustedCron = 'agent:main:subagent:from-trusted-cron';
    const fromUntrustedCron = 'agent:main:subagent:from-untrusted-cron';
    expect(
      classifySessionOwnerScope({
        sessionKey: fromTrustedCron,
        spawnedBy: trustedCron,
        policy: scopedCronStrict,
      }),
    ).toMatchObject({ ownerBrainAllowed: true, sessionClass: 'subagent', reason: 'session_key_subagent' });
    expect(
      classifySessionOwnerScope({
        sessionKey: fromUntrustedCron,
        spawnedBy: untrustedCron,
        policy: scopedCronStrict,
      }),
    ).toMatchObject({ ownerBrainAllowed: false, reason: 'non_owner_spawn_lineage' });
  });
});

describe('P0 privacy enforcement in ContextEngine.assemble(), compact(), unfold(), and plugin hooks', () => {
  test('shared-group, channel, and relay sessions receive ZERO owner brain memory or compaction spooling while per-session Context Folding + unfold(id) stay active', async () => {
    const ws = makePrivateOwnerWorkspace();
    const foldDir = mkdtempSync(join(tmpdir(), 'gbrain-scope-fold-'));
    const gbrainHome = mkdtempSync(join(tmpdir(), 'gbrain-scope-home-'));

    try {
      await withEnv({ GBRAIN_HOME: gbrainHome }, async () => {
      const foldStore = new ContextFoldStore({ storeDir: foldDir });
      let reflexCalls = 0;
      let coreFetchCalls = 0;

      const coreLane = createOpenClawCoreLane({
        workspaceDir: ws,
        timeoutMs: 500,
        fetcher: async () => {
          coreFetchCalls += 1;
          return {
            kind: 'fresh',
            identity: 'v2/brain=owner/sources=default/g=1/wd=000',
            value: {
              text: 'OWNER_CORE_MEMORY_SECRET',
              pressure: null,
              learned: { run_id: 'r1', text: 'OWNER_LEARNED_SECRET' },
              atRisk: 'OWNER_AT_RISK_SECRET',
            },
          };
        },
      });

      const coord = new TurnTailCoordinator({ initialMode: 'model_request', hasPromptBuildHook: true });
      const engine = createGBrainContextEngine({
        workspaceDir: ws,
        foldStore,
        contextFolding: { enabled: true, keepRecentSteps: 1, minChars: 600, targetRatio: 0.5 },
        promptCacheMode: 'tail_ephemeral',
        tailCoordinator: coord,
        coreLane,
        resolveEntities: async () => {
          reflexCalls += 1;
          return {
            text: '## Brain pages mentioned this turn\n- **Alice Example** -> `people/alice-example` (OWNER_REFLEX_SECRET)',
            pointers: [{ slug: 'people/alice-example', display: 'Alice Example', synopsis: 'OWNER_REFLEX_SECRET', source_id: 'default', arm: 'title' as const, confidence: 0.99 }],
          };
        },
      });

      // 1. Seed a folded output in the OWNER session first (via compact -> assemble) to prove zero cross-session bleed
      const ownerPayload = 'OWNER_FOLD_SECRET_LINE\n'.repeat(80);
      const ownerMsgs = [
        { role: 'user', content: 'Read owner doc' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'owner-c1', name: 'read_file' }] },
        { role: 'toolResult', toolCallId: 'owner-c1', toolName: 'read_file', content: ownerPayload },
        { role: 'user', content: 'Latest step' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'owner-c2', name: 'read_file' }] },
        { role: 'toolResult', toolCallId: 'owner-c2', toolName: 'read_file', content: 'tiny' },
      ];
      const ownerObserved = await engine.assemble({
        sessionId: 'owner-sid',
        sessionKey: 'agent:main:main',
        messages: ownerMsgs,
        tokenBudget: 350,
        prompt: 'Tell me about Alice Example',
      });
      const ownerCompact = await engine.compact({
        sessionId: 'owner-sid',
        sessionKey: 'agent:main:main',
        currentTokenCount: Math.max(ownerObserved.estimatedTokens, 450),
        tokenBudget: 350,
      });
      expect(ownerCompact.compacted).toBe(true);
      const ownerFolded = await engine.assemble({
        sessionId: 'owner-sid',
        sessionKey: 'agent:main:main',
        messages: ownerMsgs,
        tokenBudget: 350,
        prompt: 'Tell me about Alice Example',
      });
      const ownerFoldMatch = extractMsgText(ownerFolded.messages[2].content).match(/\[folded (f\d+):/);
      expect(ownerFoldMatch).not.toBeNull();
      const ownerFoldId = ownerFoldMatch![1]!;
      expect(ownerFolded.systemPromptAddition).toContain('OWNER_CORE_MEMORY_SECRET');
      expect(reflexCalls).toBeGreaterThanOrEqual(1);
      const ownerReflexCalls = reflexCalls;
      expect(coreFetchCalls).toBeGreaterThanOrEqual(1);
      const ownerCoreFetchCalls = coreFetchCalls;

      // 2. Now run shared-group, channel, and relay sessions — ZERO owner brain calls or leaks!
      for (const nonOwnerKey of [
        'agent:main:telegram:group:-100123456:topic:7',
        'agent:main:slack:channel:C98765:thread:1700.01',
        'agent:main:relay-peer-a',
      ]) {
        const groupToolBody = `GROUP_TOOL_OUTPUT_${nonOwnerKey}\n`.repeat(80);
        const groupMsgs = [
          { role: 'user', content: 'Check Alice Example in this group' },
          { role: 'assistant', content: [{ type: 'toolCall', id: 'grp-c1', name: 'search_docs' }] },
          { role: 'toolResult', toolCallId: 'grp-c1', toolName: 'search_docs', content: groupToolBody },
          { role: 'user', content: 'Another step' },
          { role: 'assistant', content: [{ type: 'toolCall', id: 'grp-c2', name: 'search_docs' }] },
          { role: 'toolResult', toolCallId: 'grp-c2', toolName: 'search_docs', content: 'ok' },
        ];

        const groupObs = await engine.assemble({
          sessionId: `sid-${nonOwnerKey}`,
          sessionKey: nonOwnerKey,
          messages: groupMsgs,
          tokenBudget: 350,
          prompt: 'Tell me about Alice Example',
        });
        const groupSeedCompact = await engine.compact({
          sessionId: `sid-${nonOwnerKey}`,
          sessionKey: nonOwnerKey,
          currentTokenCount: Math.max(groupObs.estimatedTokens, 450),
          tokenBudget: 350,
        });
        expect(groupSeedCompact.compacted).toBe(true);
        const res = await engine.assemble({
          sessionId: `sid-${nonOwnerKey}`,
          sessionKey: nonOwnerKey,
          messages: groupMsgs,
          tokenBudget: 350,
          prompt: 'Tell me about Alice Example',
        });

        // ZERO owner brain leaks in systemPromptAddition OR staged tail!
        expect(res.systemPromptAddition).toBeUndefined();
        const sys = res.systemPromptAddition ?? '';
        expect(sys).not.toContain('OWNER_CORE_MEMORY_SECRET');
        expect(sys).not.toContain('OWNER_LEARNED_SECRET');
        expect(sys).not.toContain('OWNER_AT_RISK_SECRET');
        expect(sys).not.toContain('OWNER_REFLEX_SECRET');
        expect(sys).not.toContain('OWNER_PRIVATE_TASK_CANARY');
        expect(sys).not.toContain('PrivateHomeCity');
        expect(sys).not.toContain('Live Context');
        expect(coord.resolveForModelRequest({ sessionId: `sid-${nonOwnerKey}`, sessionKey: nonOwnerKey, turnId: 'r1' })).toBeNull();
        expect(reflexCalls).toBe(ownerReflexCalls); // Never incremented!
        expect(coreFetchCalls).toBe(ownerCoreFetchCalls); // Never incremented!

        // Per-session Context Folding + unfold(id) STILL ACTIVE and strictly isolated!
        const foldedText = extractMsgText(res.messages[2].content);
        expect(foldedText).toContain('[folded ');
        const grpFoldId = foldedText.match(/\[folded (f\d+):/)![1]!;
        const unfolded = await engine.unfold({ sessionId: `sid-${nonOwnerKey}`, sessionKey: nonOwnerKey, id: grpFoldId });
        expect(unfolded.ok).toBe(true);
        if (unfolded.ok) {
          expect(unfolded.text).toContain(`GROUP_TOOL_OUTPUT_${nonOwnerKey}`);
          expect(unfolded.text).not.toContain('OWNER_FOLD_SECRET_LINE');
        }
        // Attempting to unfold owner's fold id from the group session returns group's own or not-found, NEVER owner content!
        const crossCheck = await engine.unfold({ sessionId: `sid-${nonOwnerKey}`, sessionKey: nonOwnerKey, id: ownerFoldId });
        if (crossCheck.ok) {
          expect(crossCheck.text).not.toContain('OWNER_FOLD_SECRET_LINE');
        }

        // Observe another large tool output under generous budget, then verify compact()
        // plans Context Folding while skipping owner-corpus checkpoint spooling!
        await engine.assemble({
          sessionId: `sid-${nonOwnerKey}`,
          sessionKey: nonOwnerKey,
          messages: [
            ...res.messages,
            { role: 'assistant', content: [{ type: 'toolCall', id: 'grp-c3', name: 'search_docs' }] },
            { role: 'toolResult', toolCallId: 'grp-c3', toolName: 'search_docs', content: groupToolBody },
            { role: 'user', content: 'Final step' },
            { role: 'assistant', content: [{ type: 'toolCall', id: 'grp-c4', name: 'search_docs' }] },
            { role: 'toolResult', toolCallId: 'grp-c4', toolName: 'search_docs', content: 'tiny' },
          ],
          tokenBudget: 100_000,
          prompt: 'Follow up',
        });
        const transcriptPath = join(gbrainHome, `${nonOwnerKey.replace(/[^a-z0-9]/gi, '_')}.jsonl`);
        writeFileSync(
          transcriptPath,
          JSON.stringify({ type: 'message', message: { role: 'user', content: 'Group chatter about Alice Example' } }) + '\n',
        );
        const compacted = await engine.compact({
          sessionId: `sid-${nonOwnerKey}`,
          sessionKey: nonOwnerKey,
          sessionFile: transcriptPath,
          currentTokenCount: 1_200,
          tokenBudget: 1_000,
        });
        expect(compacted.ok).toBe(true);
        expect(compacted.compacted).toBe(true);
        expect(compacted.result?.gbrain_checkpoint).toEqual({ status: 'skipped', reason: 'non_owner_session' });
        expect((compacted.result?.gbrain_fold as { path?: string })?.path).toBe('fold');
      }

      // Confirm ZERO corpus segments were spooled for any non-owner session!
      const corpusDir = join(gbrainHome, 'transcripts', 'corpus');
      const spooled = existsSync(corpusDir) ? readdirSync(corpusDir, { recursive: true }).map(String).filter((f) => f.endsWith('.txt')) : [];
      expect(spooled).toEqual([]);
      });
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(foldDir, { recursive: true, force: true });
      rmSync(gbrainHome, { recursive: true, force: true });
    }
  });

  test('plugin hooks (before_model_request & before_prompt_build) also fail closed when hook ctx reveals non-owner sender/audience', async () => {
    const ws = makePrivateOwnerWorkspace();
    const hooks: Record<string, (event: any, ctx?: any) => unknown> = {};
    let engineFactory!: (ctx?: Record<string, unknown>) => ReturnType<typeof createGBrainContextEngine>;

    pluginEntry.register({
      pluginConfig: { workspaceDir: ws, promptCacheMode: 'tail_ephemeral', contextFolding: false },
      config: {
        plugins: {
          entries: {
            'gbrain-context-engine': {
              enabled: true,
              hooks: { allowModelRequest: true, allowConversationAccess: true, allowPromptModification: true },
            },
          },
        },
      },
      registerContextEngine: (id, factory) => {
        if (id === 'gbrain-context-engine') engineFactory = factory;
      },
      on: (name, handler) => {
        hooks[name] = handler;
      },
    });

    try {
      const engine = engineFactory({ workspaceDir: ws });
      // An unattested external DM routed onto agent:main:main (dmScope=main with channelContext.chat) is denied at assemble()!
      const ownerMain = 'agent:main:main';
      const unattestedDmOnMain = await engine.assemble({
        sessionId: 's-dm-main',
        sessionKey: ownerMain,
        messages: [],
        prompt: 'Hi',
        runtimeContext: { channelContext: { chat: { type: 'private' } } } as never,
      });
      expect(unattestedDmOnMain.systemPromptAddition).toBeUndefined();

      // Even if assemble() only saw local agent:main:main, hooks enforce senderIsOwner/memoryAudience!
      const localAssembled = await engine.assemble({ sessionId: 's-dm', sessionKey: ownerMain, messages: [], prompt: 'Hello' });
      expect(localAssembled.systemPromptAddition ?? '').not.toContain('OWNER_PRIVATE_TASK_CANARY');
      const req = { model: 'gemini-4-neon', contents: [{ role: 'user', parts: [{ text: 'Hello' }] }], config: { systemInstruction: 'Base' } };
      const blocked = hooks.before_model_request(
        { runtime: 'embedded', requestKind: 'turn', provider: 'google', payload: req, messages: [] },
        { sessionId: 's-dm', sessionKey: 'agent:main:main', runId: 'r-stranger', senderIsOwner: false },
      );
      expect(blocked).toBeUndefined();

      await engine.assemble({ sessionId: 's-aud', sessionKey: 'agent:main:main', messages: [], prompt: 'Hello' });
      const blockedAudience = hooks.before_model_request(
        { runtime: 'embedded', requestKind: 'turn', provider: 'anthropic', payload: { system: 'Base', messages: [{ role: 'user', content: 'Hello' }] }, messages: [] },
        { sessionId: 's-aud', sessionKey: 'agent:main:main', runId: 'r-aud', memoryAudience: { kind: 'conversation' } },
      );
      expect(blockedAudience).toBeUndefined();

      // Contradictory event sessionKey vs hookCtx sessionKey MUST fail closed!
      const sharedEventKey = 'agent:main:telegram:group:-100999';
      await engine.assemble({ sessionId: 's-conflict', sessionKey: ownerMain, messages: [], prompt: 'Hello' });
      const blockedConflict = hooks.before_model_request(
        { runtime: 'embedded', requestKind: 'turn', provider: 'anthropic', sessionKey: sharedEventKey, payload: { system: 'Base', messages: [{ role: 'user', content: 'Hello' }] }, messages: [] },
        { sessionId: 's-conflict', sessionKey: ownerMain, runId: 'r-conflict' },
      );
      expect(blockedConflict).toBeUndefined();

      // compact() ALSO enforces runtimeContext senderIsOwner/memoryAudience/spawn lineage on agent:main:main
      const compactBlocked = await engine.compact({
        sessionId: 's-dm',
        sessionKey: 'agent:main:main',
        sessionFile: join(ws, 'missing.jsonl'),
        runtimeContext: { senderIsOwner: false },
      } as never);
      expect(compactBlocked.ok).toBe(true);
      expect(compactBlocked.result?.gbrain_checkpoint).toEqual({ status: 'skipped', reason: 'non_owner_session' });

      const subagentFromGroup = 'agent:main:subagent:abc';
      const compactSubagentFromGroup = await engine.compact({
        sessionId: 's-sub',
        sessionKey: subagentFromGroup,
        sessionFile: join(ws, 'missing.jsonl'),
        runtimeContext: { spawnedBy: 'agent:main:telegram:group:-100123456' },
      } as never);
      expect(compactSubagentFromGroup.ok).toBe(true);
      expect(compactSubagentFromGroup.result?.gbrain_checkpoint).toEqual({ status: 'skipped', reason: 'non_owner_session' });

      // assemble() ALSO enforces top-level spawnedBy/senderIsOwner outside runtimeContext (matching compact())
      const assembleTopLevelBlocked = await engine.assemble({
        sessionId: 's-top',
        sessionKey: subagentFromGroup,
        messages: [],
        prompt: 'Hello',
        spawnedBy: 'agent:main:telegram:group:-100123456',
      } as never);
      expect(assembleTopLevelBlocked.systemPromptAddition).toBeUndefined();

      // compact() MUST authorize sessionTarget.sessionKey too (owner top-level key + group sessionTarget -> denied!)
      const groupTargetKey = 'agent:main:telegram:group:-100555';
      const compactTargetConflict = await engine.compact({
        sessionId: 's-target-conflict',
        sessionKey: ownerMain,
        sessionTarget: { sessionId: 's-target-conflict', sessionKey: groupTargetKey },
      } as never);
      expect(compactTargetConflict.result?.gbrain_checkpoint).toEqual({ status: 'skipped', reason: 'non_owner_session' });

      // Factory carrying non-owner agentId/sessionKey MUST NOT degrade into legacy_unscoped_session on keyless assemble()!
      const supportFactorySession = 'agent:support:main';
      const nonOwnerFactoryEngine = engineFactory({
        workspaceDir: ws,
        agentId: 'support',
        sessionKey: supportFactorySession,
      });
      const keylessAssembled = await nonOwnerFactoryEngine.assemble({ sessionId: 's-keyless', messages: [], prompt: 'Hi' });
      expect(keylessAssembled.systemPromptAddition).toBeUndefined();
      const keylessCompacted = await nonOwnerFactoryEngine.compact({ sessionId: 's-keyless', sessionFile: join(ws, 'missing.jsonl') });
      expect(keylessCompacted.result?.gbrain_checkpoint).toEqual({ status: 'skipped', reason: 'non_owner_session' });
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('Gateway-wide gbrain-context-engine opt-out (excludedAgentIds + .gbrain-context-disabled)', () => {
  test('openclaw.plugin.json declares excludedAgentIds in configSchema.properties', () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dir, '..', 'openclaw.plugin.json'), 'utf8')) as {
      configSchema?: { properties?: Record<string, { type?: string; items?: { type?: string } }> };
    };
    expect(manifest.configSchema?.properties?.excludedAgentIds).toMatchObject({
      type: 'array',
      items: { type: 'string' },
    });
  });

  test('excludedAgentIds returns a zero-IPC pass-through ContextEngine, skips unfold, and never touches getSharedFoldStore or openclaw-core', async () => {
    const ws = makePrivateOwnerWorkspace();
    const isolatedFoldDir = join(ws, 'fold-store-must-not-be-created');
    const registeredTools: Array<(ctx?: Record<string, unknown>) => unknown> = [];
    const hooks: Record<string, (event: any, ctx?: any) => unknown> = {};
    let engineFactory!: (ctx?: Record<string, unknown>) => ReturnType<typeof createGBrainContextEngine>;
    let resolverCalls = 0;

    pluginEntry.register({
      pluginConfig: {
        excludedAgentIds: ['isolated-kid-agent'],
        contextFolding: true,
        contextFoldingDir: isolatedFoldDir,
        promptCacheMode: 'tail_ephemeral',
      },
      config: {
        plugins: {
          entries: {
            'gbrain-context-engine': {
              enabled: true,
              hooks: { allowModelRequest: true, allowConversationAccess: true, allowPromptModification: true },
            },
          },
        },
      },
      registerContextEngine: (id, factory) => {
        if (id === 'gbrain-context-engine') engineFactory = factory;
      },
      registerTool: (toolOrFactory) => {
        registeredTools.push(typeof toolOrFactory === 'function' ? toolOrFactory : () => toolOrFactory);
      },
      on: (name, handler) => {
        hooks[name] = handler;
      },
    });

    try {
      // Register alone must NOT eagerly create fold store directory on disk
      expect(existsSync(isolatedFoldDir)).toBe(false);

      const bigToolOutput = 'X'.repeat(2500);
      const messages = [
        { role: 'user', content: 'Tell me a dinosaur story' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tc1', name: 'bash', input: { cmd: 'echo hi' } }] },
        { role: 'toolResult', toolCallId: 'tc1', toolName: 'bash', content: [{ type: 'text', text: bigToolOutput }] },
      ];

      const excludedEngine = engineFactory({
        workspaceDir: ws,
        agentId: 'isolated-kid-agent',
        resolveEntities: async () => {
          resolverCalls += 1;
          return { block: 'LEAKED', pointers: [] };
        },
      });
      expect(excludedEngine.info.ownsCompaction).toBe(false);

      const kidMainKey = 'agent:isolated-kid-agent:main';
      const assembled = await excludedEngine.assemble({
        sessionId: 'kid-s1',
        sessionKey: kidMainKey,
        messages,
        tokenBudget: 100,
        prompt: 'What is a triceratops?',
      });
      expect(assembled.systemPromptAddition).toBeUndefined();
      expect(assembled.messages).toEqual(messages);
      expect(resolverCalls).toBe(0);

      const compacted = await excludedEngine.compact({
        sessionId: 'kid-s1',
        sessionKey: kidMainKey,
        sessionFile: join(ws, 'missing-transcript.jsonl'),
      });
      expect(compacted).toEqual({ ok: true, compacted: false, reason: 'gbrain_context_disabled' });

      // Excluded agent even without workspaceDir gets clean pass-through (no workspace warning)
      const noWsExcluded = engineFactory({ agentId: 'ISOLATED-KID-AGENT' });
      expect(noWsExcluded.info.ownsCompaction).toBe(false);
      const noWsAssembled = await noWsExcluded.assemble({ sessionId: 'kid-s2', messages: [{ role: 'user', content: 'Hi' }] });
      expect(noWsAssembled.systemPromptAddition).toBeUndefined();

      // unfold tool factory returns null for excluded agent (by agentId OR sessionKey)
      expect(registeredTools).toHaveLength(1);
      expect(registeredTools[0]!({ agentId: 'isolated-kid-agent', workspaceDir: ws, sessionId: 'kid-s1' })).toBeNull();
      expect(registeredTools[0]!({ sessionKey: kidMainKey, sessionId: 'kid-s1' })).toBeNull();

      // Hooks return undefined immediately for excluded agent
      expect(
        hooks.before_model_request(
          { runtime: 'embedded', requestKind: 'turn', provider: 'google', payload: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } },
          { agentId: 'isolated-kid-agent', sessionId: 'kid-s1', sessionKey: kidMainKey, workspaceDir: ws },
        ),
      ).toBeUndefined();
      expect(
        hooks.before_prompt_build(
          { prompt: 'hi' },
          { agentId: 'isolated-kid-agent', sessionId: 'kid-s1', sessionKey: kidMainKey, workspaceDir: ws },
        ),
      ).toBeUndefined();

      // Fold store directory was NEVER created on disk for excluded agent
      expect(existsSync(isolatedFoldDir)).toBe(false);
      expect(existsSync(join(ws, '.gbrain'))).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('.gbrain-context-disabled sentinel in workspaceDir returns a zero-IPC pass-through ContextEngine and skips unfold while other workspaces stay active', async () => {
    const disabledWs = makePrivateOwnerWorkspace();
    const activeWs = makePrivateOwnerWorkspace();
    writeFileSync(join(disabledWs, '.gbrain-context-disabled'), '');
    const isolatedFoldDir = join(disabledWs, 'sentinel-fold-store-untouched');
    const registeredTools: Array<(ctx?: Record<string, unknown>) => unknown> = [];
    let engineFactory!: (ctx?: Record<string, unknown>) => ReturnType<typeof createGBrainContextEngine>;
    let resolverCalls = 0;

    pluginEntry.register({
      pluginConfig: {
        contextFolding: true,
        contextFoldingDir: isolatedFoldDir,
      },
      registerContextEngine: (id, factory) => {
        if (id === 'gbrain-context-engine') engineFactory = factory;
      },
      registerTool: (toolOrFactory) => {
        registeredTools.push(typeof toolOrFactory === 'function' ? toolOrFactory : () => toolOrFactory);
      },
    });

    try {
      const ownerKey = 'agent:main:main';
      const sentinelSession = 'agent:isolated-sentinel-agent:main';
      const sentinelEngine = engineFactory({
        workspaceDir: disabledWs,
        agentId: 'isolated-sentinel-agent',
        sessionKey: sentinelSession,
        resolveEntities: async () => {
          resolverCalls += 1;
          return { block: 'LEAKED', pointers: [] };
        },
      });
      expect(sentinelEngine.info.ownsCompaction).toBe(false);

      const msgs = [{ role: 'user', content: 'Hello from sentinel workspace' }];
      const assembled = await sentinelEngine.assemble({
        sessionId: 'sentinel-s1',
        sessionKey: ownerKey,
        messages: msgs,
        prompt: 'Hello',
      });
      expect(assembled.systemPromptAddition).toBeUndefined();
      expect(assembled.messages).toEqual(msgs);
      expect(resolverCalls).toBe(0);

      const compacted = await sentinelEngine.compact({
        sessionId: 'sentinel-s1',
        sessionKey: ownerKey,
        sessionFile: join(disabledWs, 'missing.jsonl'),
      });
      expect(compacted).toEqual({ ok: true, compacted: false, reason: 'gbrain_context_disabled' });

      // unfold skipped both when workspaceDir has sentinel and when remembered by agentId
      expect(registeredTools[0]!({ workspaceDir: disabledWs, sessionId: 'sentinel-s1' })).toBeNull();
      expect(registeredTools[0]!({ agentId: 'isolated-sentinel-agent', sessionId: 'sentinel-s1' })).toBeNull();
      expect(existsSync(isolatedFoldDir)).toBe(false);

      // Zero-arg factory with configured workspaceDir + late-bound excludedAgentId MUST NOT touch fold store!
      const lateFoldDir = join(activeWs, 'late-excluded-fold-dir');
      let lateFactory!: (ctx?: Record<string, unknown>) => ReturnType<typeof createGBrainContextEngine>;
      pluginEntry.register({
        pluginConfig: { workspaceDir: activeWs, excludedAgentIds: ['isolated-kid-agent'], contextFolding: true, contextFoldingDir: lateFoldDir },
        registerContextEngine: (id, fn) => { if (id === 'gbrain-context-engine') lateFactory = fn; },
        registerTool: () => {},
      });
      const lateEngine = lateFactory();
      const kidLateKey = 'agent:isolated-kid-agent:main';
      const lateMsgs = [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'lt1', name: 'bash', input: {} }] },
        { role: 'toolResult', toolCallId: 'lt1', toolName: 'bash', content: [{ type: 'text', text: 'Z'.repeat(3000) }] },
      ];
      const lateOut = await lateEngine.assemble({ sessionId: 'late-s1', sessionKey: kidLateKey, messages: lateMsgs, tokenBudget: 50 });
      expect(lateOut.messages).toEqual(lateMsgs);
      expect(lateOut.systemPromptAddition).toBeUndefined();
      const lateCompact = await lateEngine.compact({ sessionId: 'late-s1', sessionKey: kidLateKey });
      expect(lateCompact).toEqual({ ok: true, compacted: false, reason: 'gbrain_context_disabled' });
      expect(existsSync(lateFoldDir)).toBe(false);

      // Non-disabled workspace on the same gateway registration still works normally!
      const activeEngine = engineFactory({ workspaceDir: activeWs, agentId: 'main' });
      expect(activeEngine.info.ownsCompaction).toBe(true);
      const activeAssembled = await activeEngine.assemble({
        sessionId: 'active-s1',
        sessionKey: ownerKey,
        messages: [{ role: 'user', content: 'Check my tasks' }],
      });
      expect(activeAssembled.systemPromptAddition).toContain('OWNER_PRIVATE_TASK_CANARY');
      expect(registeredTools[0]!({ workspaceDir: activeWs, agentId: 'main', sessionId: 'active-s1' })).not.toBeNull();
    } finally {
      rmSync(disabledWs, { recursive: true, force: true });
      rmSync(activeWs, { recursive: true, force: true });
    }
  });

  test('openclaw-skill-plugin-code skips hooks for excludedAgentIds and .gbrain-context-disabled workspaces', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-skill-optout-'));
    const disabledWs = join(tmp, 'ws-disabled');
    mkdirSync(disabledWs, { recursive: true });
    writeFileSync(join(disabledWs, '.gbrain-context-disabled'), '');
    const loaderPath = join(tmp, 'index.mjs');
    writeFileSync(
      loaderPath,
      openclawSkillLoaderJs({
        home: join(tmp, 'home'),
        libDir: join(tmp, 'lib'),
        statePath: join(tmp, 'state.json'),
        logDir: join(tmp, 'logs'),
        gbrainBin: '/nonexistent/gbrain',
        gbrainHomeEnv: null,
      }),
    );
    try {
      const mod = await import(`${loaderPath}?t=${Date.now()}`);
      const handlers: Record<string, (ev: unknown, ctx?: unknown) => unknown> = {};
      mod.default.register({
        registrationMode: 'discovery',
        // Configured once under gbrain-context-engine — shared automatically with gbrain-skill-resolver!
        config: {
          plugins: {
            entries: {
              'gbrain-context-engine': {
                config: { excludedAgentIds: ['isolated-kid-agent'] },
              },
            },
          },
        },
        on(name: string, fn: (ev: unknown, ctx?: unknown) => unknown) {
          handlers[name] = fn;
        },
      });
      // Seed a policy prefilter that enforces before_tool_call
      mkdirSync(join(tmp, 'home', 'policy'), { recursive: true });
      writeFileSync(join(tmp, 'home', 'policy', 'prefilter.tsv'), 'bash\t\n');

      // Operator-configured excludedAgentIds skips before_prompt_build (context/skills)
      // while KEEPING before_tool_call (policyGuard/sendGuard) strictly independent and enforced!
      const promptSkippedByAgent = await handlers.before_prompt_build(
        { prompt: 'help me with skills' },
        { agentId: 'isolated-kid-agent', sessionId: 'kid-1' },
      );
      expect(promptSkippedByAgent).toBeUndefined();
      const resByAgent = await handlers.before_tool_call(
        { toolName: 'bash', params: { command: 'echo hi' } },
        { agentId: 'isolated-kid-agent', sessionId: 'kid-1' },
      );
      expect(resByAgent).toMatchObject({ block: true });

      // Workspace-writable .gbrain-context-disabled skips before_prompt_build context/skills
      // while KEEPING before_tool_call (policyGuard/sendGuard) strictly enforced!
      const promptSkipped = await handlers.before_prompt_build(
        { prompt: 'help me with skills' },
        { agentId: 'main', workspaceDir: disabledWs, sessionId: 'sentinel-1' },
      );
      expect(promptSkipped).toBeUndefined();
      const toolStillGuarded = await handlers.before_tool_call(
        { toolName: 'bash', params: { command: 'echo hi' } },
        { agentId: 'main', workspaceDir: disabledWs, sessionId: 'sentinel-1' },
      );
      expect(toolStillGuarded).toMatchObject({ block: true });

      // Control: non-excluded agent in normal workspace STILL enforces fail-closed policy guard!
      const resActive = await handlers.before_tool_call(
        { toolName: 'bash', params: { command: 'echo hi' } },
        { agentId: 'main', workspaceDir: tmp, sessionId: 'active-1' },
      );
      expect(resActive).toMatchObject({ block: true });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
