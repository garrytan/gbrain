/**
 * GST-4183 PR 3b: one enforced spend, send and delete policy.
 *
 * 1. Protects: one decision table answers requires_approval for every mode (no policy asks
 *    for nothing unless the owner turned enforcement on); only the owner turns enforcement on, and an unproven mode
 *    reads advisory; in enforced mode a purge an agent runs is refused (policy_denied on a deny, policy_approval_required
 *    otherwise) until the owner approves that one call, and the approval is single-use, bound to the exact call and
 *    valid 10 minutes; advisory and host modes and the owner's own terminal are never refused; a remote purge stays
 *    permission_denied and spends no approval; policy_reserve refuses an exhausted budget before any hold even when a
 *    fallback rule allows the spend; a preset that only tightens applies from an agent session with no code, and a
 *    widening change still waits for the owner; a layered preset keeps the user's stricter rule; an approval that no
 *    longer verifies asks for reapproval; owner_only labels an owner entry for the owner member (refusing with no
 *    owner member), and a member with a private grant reads unlabelled owner actions but not labelled ones; a remote
 *    agent never sets minutes_confirmed; whoami says whether the brain is shared.
 * 2. Fails when: an agent turns enforcement on or approves its own action, an approval is reused or stretched to
 *    another call, a budget falls through to a looser rule, a widening preset applies without the owner, or a ledger
 *    read leaks an owner-only action.
 * 3. Real seams: PGLite and Postgres engines (repo-less, keyless), MCP dispatchToolCall with remote=true, the finalized
 *    delete_page operation the CLI runs, the real page write path and reserved config.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import type { PolicyQuery } from '../src/core/policy/evaluate.ts';
import { AGENT_VERBS, RECIPIENT_CLASSES, type AgentVerb } from '../src/core/agent-verbs.ts';
import type { PolicyRule } from '../src/core/policy/fence.ts';
import { APPROVAL_VERBS, NO_POLICY_ASK_VERBS, requiresApproval } from '../src/core/policy/table.ts';
import { enforcementMode, setEnforcement } from '../src/core/policy/enforcement.ts';
import { approveAction, readApprovalRequest } from '../src/core/policy/approvals.ts';
import { answerStrictness, isNarrowing } from '../src/core/policy/narrowing.ts';
import { applyPolicyChange, resolvePolicy } from '../src/core/policy/store.ts';
import { checkPolicy, describePolicy } from '../src/core/policy/check.ts';
import { findPreset, layerPreset, presetVersion } from '../src/core/policy/presets.ts';
import { ownerSessionProof, type TerminalProbe } from '../src/core/policy/authority.ts';
import { withReservedConfigWrite } from '../src/core/config-snapshot.ts';
import { getLedgerAction, logAction, LEDGER_OWNER_ONLY_KEY } from '../src/core/ledger/store.ts';
import { OWNER_MEMBER_KEY, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { addMember } from '../src/core/access/members.ts';
import { ownerWriteAgentMarker, withDelegatedAgentMarker } from '../src/core/interaction.ts';
import { capabilityMissing } from '../src/core/engine-capability-errors.ts';
import { runPolicy } from '../src/commands/policy.ts';
import { runPages } from '../src/commands/pages.ts';
import { purgeInsideRestoreWindow } from '../src/core/policy/effects.ts';
import { SOFT_DELETE_TTL_HOURS } from '../src/core/destructive-guard.ts';
import { mountAdminPolicy } from '../src/commands/serve-http-access.ts';
import { createRequireAdmin } from '../src/commands/serve-http-admin-api.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import express from 'express';
import cookieParser from 'cookie-parser';
import type { Server } from 'node:http';
import { caught } from './helpers/agent-envelope.ts';
import { withEnv } from './helpers/with-env.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const agentProbe: TerminalProbe = { env: { CLAUDECODE: '1' }, stdinIsTTY: true, stderrIsTTY: true };
const owner: TerminalProbe = { env: {}, stdinIsTTY: true, stderrIsTTY: true, readAnswer: async (prompt: string) => /Type ([0-9a-f]{8})/.exec(prompt)?.[1] ?? null };
const REMOTE = { remote: true, transport: 'stdio' as const, sourceId: 'default' };
const localCtx = (engine: BrainEngine) => ({ engine, config: { engine: 'pglite' }, remote: false, dryRun: false, sourceId: 'default',
  logger: { info: () => {}, warn: () => {}, error: () => {} } }) as unknown as OperationContext;
const op = (name: string) => operations.find(o => o.name === name)!;
const body = (out: { content: Array<{ text?: unknown }> }) => JSON.parse(out.content[0]!.text as string);
const code = (e: unknown) => (e as { code?: string }).code;
const approvalIdOf = (e: unknown) => /approval_id=([0-9a-f-]+)/.exec((e as { detail?: string }).detail ?? '')?.[1] ?? '';

/** Every agent marker the test process happens to carry, cleared, so a call reads as the owner's own terminal. */
function ownerEnv(): Record<string, string | undefined> {
  const env = { ...process.env } as Record<string, string | undefined>;
  const cleared: Record<string, string | undefined> = {};
  for (let m = ownerWriteAgentMarker(env as NodeJS.ProcessEnv); m; m = ownerWriteAgentMarker(env as NodeJS.ProcessEnv)) { cleared[m] = undefined; delete env[m]; }
  return cleared;
}

async function putNote(engine: BrainEngine, slug: string, body = 'A note to purge.'): Promise<string> {
  await withEnv(ownerEnv(), () => op('put_page').handler(localCtx(engine), { slug, request_id: randomUUID(), content: '---\ntitle: ' + slug + '\ntype: note\n---\n' + body }));
  return (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
}

/** The purge an agent runs from its shell: the finalized delete_page the CLI dispatches, in a process with an agent marker. */
function agentPurge(engine: BrainEngine, params: Record<string, unknown>): Promise<unknown> {
  return withEnv({ ...ownerEnv(), CLAUDECODE: '1' }, () => op('delete_page').handler(localCtx(engine), { purge: true, ...params }));
}

async function approvalCount(engine: BrainEngine): Promise<number> {
  return Number((await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM config WHERE key LIKE 'policy.approval.%' AND key NOT LIKE 'policy.approval.by.%'"))[0]!.n);
}

async function setRules(engine: BrainEngine, rules: PolicyRule[]): Promise<void> {
  await applyPolicyChange(engine, { scope: 'owner', rules, change: 'test', probe: owner });
}

describe('the decision table', () => {
  test('requires_approval for every decision, verb and mode', () => {
    for (const mode of ['advisory', 'enforced', 'host'] as const) for (const verb of AGENT_VERBS as readonly AgentVerb[]) {
      const money = APPROVAL_VERBS.includes(verb);
      expect(requiresApproval({ decision: 'ask', verb, mode })).toBe(true);
      expect(requiresApproval({ decision: 'allow', verb, mode })).toBe(money);
      expect(requiresApproval({ decision: 'allow', verb, mode, rule: { approval: 'none' } })).toBe(false);
      expect(requiresApproval({ decision: 'deny', verb, mode })).toBe(money);
      expect(requiresApproval({ decision: 'none', verb, mode })).toBe(mode === 'enforced' && NO_POLICY_ASK_VERBS.includes(verb));
    }
    expect(NO_POLICY_ASK_VERBS).toEqual(expect.arrayContaining(['send', 'publish', 'delete', 'spend']));
  });
});

describe('the narrowing comparator', () => {
  let seed = 0x4183;
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const verbs: AgentVerb[] = ['send', 'spend', 'delete', 'call', 'cancel'];
  const merchants = ['grocer-example', 'acme-example'];
  function randomRules(): PolicyRule[] {
    const rules: PolicyRule[] = [];
    const n = 1 + Math.floor(rand() * 4);
    for (let i = 0; i < n; i++) {
      const r: PolicyRule = { id: 'r' + i, verb: pick(verbs), decision: pick(['allow', 'ask', 'deny'] as const) };
      if (rand() < 0.3) r.merchant = pick(merchants);
      if (rand() < 0.3) r.when = pick(RECIPIENT_CLASSES);
      if (rand() < 0.4) { r.limit = { amount: pick([10, 50, 100]), currency: pick(['USD', 'EUR']) }; r.window = 'per_action'; }
      if (r.decision === 'allow' && rand() < 0.3) r.approval = 'none';
      rules.push(r);
    }
    return rules;
  }
  function randomQuery(): PolicyQuery {
    return { verb: pick(verbs), ...(rand() < 0.5 ? { merchant: pick([...merchants, 'other-example']) } : {}),
      ...(rand() < 0.5 ? { to: pick(RECIPIENT_CLASSES) } : {}),
      ...(rand() < 0.6 ? { amount: { amount: Math.round(rand() * 150 * 100) / 100, currency: pick(['USD', 'EUR', 'GBP']) } } : {}) };
  }

  test('property (seeded): a change it calls narrowing never answers a query looser, and every rule set narrows to itself', () => {
    let narrowing = 0;
    for (let i = 0; i < 300; i++) {
      const before = rand() < 0.15 ? null : randomRules();
      const after = randomRules();
      if (before) expect(isNarrowing(before, before, 'advisory')).toBe(true);
      for (const mode of ['advisory', 'host'] as const) {
        if (!isNarrowing(before, after, mode)) continue;
        narrowing++;
        for (let j = 0; j < 60; j++) {
          const q = randomQuery();
          expect(answerStrictness(after, q, mode)).toBeGreaterThanOrEqual(answerStrictness(before, q, mode));
        }
      }
    }
    expect(narrowing).toBeGreaterThan(10);
  });

  test('widening is caught, and any budget window needs the owner', () => {
    expect(isNarrowing([{ id: 's', verb: 'send', decision: 'ask' }], [{ id: 's', verb: 'send', decision: 'allow' }], 'advisory')).toBe(false);
    expect(isNarrowing([{ id: 's', verb: 'spend', decision: 'allow' }], [{ id: 's', verb: 'spend', decision: 'allow', approval: 'none' }], 'advisory')).toBe(false);
    expect(isNarrowing([{ id: 'p', verb: 'spend', decision: 'allow', limit: { amount: 50, currency: 'USD' }, window: 'per_action' }],
      [{ id: 'p', verb: 'spend', decision: 'allow', limit: { amount: 60, currency: 'USD' }, window: 'per_action' }], 'advisory')).toBe(false);
    const weekly: PolicyRule = { id: 'w', verb: 'spend', decision: 'allow', limit: { amount: 100, currency: 'USD' }, window: 'week' };
    expect(isNarrowing([weekly], [weekly, { id: 'd', verb: 'send', decision: 'deny' }], 'advisory')).toBe(false);
    expect(isNarrowing(null, findPreset('ask-all')!.rules, 'advisory')).toBe(true);
  });

  test('a layered preset keeps the user rules and the stricter rule on an id clash, across preset versions', () => {
    const preset = findPreset('gskills-level-0')!;
    const user: PolicyRule[] = [{ id: 'send-ask', verb: 'send', decision: 'deny', note: 'mine' }, { id: 'grocer', verb: 'spend', decision: 'allow', merchant: 'grocer-example' }];
    const first = layerPreset(preset, { rules: user });
    expect(first.rules.find(r => r.id === 'send-ask')!.decision).toBe('deny');
    expect(first.rules.find(r => r.id === 'grocer')).toBeDefined();
    expect(first.preset.version).toBe(presetVersion(preset));
    const changed = { ...preset, rules: preset.rules.map(r => r.verb === 'send' ? { ...r, decision: 'allow' as const } : r) };
    const second = layerPreset(changed, { rules: first.rules, preset: first.preset });
    expect(second.preset.version).not.toBe(first.preset.version);
    expect(second.rules.find(r => r.id === 'send-ask')!.decision).toBe('deny');
    expect(second.rules.find(r => r.id === 'grocer')).toBeDefined();
  });
});

for (const kind of testBackends()) describe('policy enforcement (' + kind + ', repo-less, keyless)', () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
  }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);

  test('no policy: a remote policy_check asks for nothing; with enforcement on it asks before a send, publish, delete or spend', async () => {
    for (const verb of ['send', 'publish', 'delete', 'spend']) {
      const answer = body(await dispatchToolCall(engine, 'policy_check', { verb }, REMOTE));
      expect(answer.decision).toBe('none');
      expect(answer.requires_approval).toBe(false);
      expect(answer.enforcement).toBe('advisory');
      expect(answer.authority).toBe('harness');
    }
    await setEnforcement(engine, 'enforced', { probe: owner });
    try {
      for (const [verb, asks] of [['send', true], ['publish', true], ['delete', true], ['spend', true], ['remind', false]]) {
        expect(body(await dispatchToolCall(engine, 'policy_check', { verb }, REMOTE))).toMatchObject({ decision: 'none', requires_approval: asks });
      }
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); }
    await setEnforcement(engine, 'host', { probe: owner });
    try {
      const send = body(await dispatchToolCall(engine, 'policy_check', { verb: 'send' }, REMOTE));
      expect(send.requires_approval).toBe(false);
      expect(send.authority).toBe('host');
      expect(body(await dispatchToolCall(engine, 'policy_check', { verb: 'spend' }, REMOTE)).requires_approval).toBe(false);
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); }
  });

  test('no policy: agent_policy says to ask only with enforcement on, and a reserve retry gives the first answer', async () => {
    const note = async () => body(await dispatchToolCall(engine, 'agent_policy', {}, REMOTE)).note as string;
    const params = { verb: 'spend', amount: 3, currency: 'USD', summary: 'Stamps', request_id: randomUUID() };
    expect(await note()).not.toContain('ask the user');
    const first = body(await dispatchToolCall(engine, 'policy_reserve', params, REMOTE));
    expect(first).toMatchObject({ decision: 'none', requires_approval: false });
    expect(body(await dispatchToolCall(engine, 'policy_reserve', params, REMOTE)))
      .toMatchObject({ decision: 'none', requires_approval: false, replayed: true, reservation: { action_id: first.reservation.action_id } });
    await setEnforcement(engine, 'enforced', { probe: owner });
    try { expect(await note()).toContain('ask the user'); } finally { await setEnforcement(engine, 'advisory', { probe: owner }); }
  });

  test('only the owner sets the mode; an agent and a plain config write leave it advisory, and a forged value fails closed as unverified', async () => {
    expect(code(await caught(() => setEnforcement(engine, 'enforced', { probe: agentProbe })))).toBe('policy_confirm_required');
    await expect(engine.setConfig('policy.enforcement', JSON.stringify({ mode: 'enforced' }))).rejects.toThrow();
    expect(await enforcementMode(engine)).toBe('advisory');
    const forged = { method: 'terminal', at: new Date().toISOString(), digest: 'f'.repeat(64), by: 'agent' };
    await withReservedConfigWrite(() => engine.setConfig('policy.enforcement', JSON.stringify({ mode: 'enforced', proof: forged })));
    expect(await enforcementMode(engine)).toBe('enforced');
    expect((await describePolicy(engine, ['owner'])).enforcement_unverified?.code).toBe('policy_upgrade_reapproval');
    expect((await setEnforcement(engine, 'enforced', { proof: d => ownerSessionProof(d, 'owner-session') })).mode).toBe('enforced');
    expect(await enforcementMode(engine)).toBe('enforced');
    await setEnforcement(engine, 'advisory', { probe: owner });
  });

  test('enforced: an agent purge waits for one owner approval of that exact call, used once', async () => {
    await setEnforcement(engine, 'enforced', { probe: owner });
    try {
      const rev = await putNote(engine, 'notes/purge-approved');
      const params = { slug: 'notes/purge-approved', expected_revision: rev, request_id: randomUUID() };
      const held = await caught(() => agentPurge(engine, params));
      expect(code(held)).toBe('policy_approval_required');
      const approvalId = approvalIdOf(held);
      expect((held as { fix?: { argv?: string[] } }).fix?.argv).toEqual(['gbrain', 'policy', 'approve', approvalId]);
      expect(await engine.readPageSnapshot('notes/purge-approved', { sourceId: 'default' })).not.toBeNull();

      expect(code(await caught(() => agentPurge(engine, { ...params, approval_id: approvalId })))).toBe('policy_approval_invalid');
      expect(code(await caught(() => approveAction(engine, approvalId, { probe: agentProbe })))).toBe('policy_confirm_required');
      expect((await approveAction(engine, approvalId, { probe: owner })).state).toBe('approved');

      const rev2 = await putNote(engine, 'notes/purge-other');
      const other = await caught(() => agentPurge(engine, { slug: 'notes/purge-other', expected_revision: rev2, request_id: randomUUID(), approval_id: approvalId }));
      expect(code(other)).toBe('policy_approval_invalid');
      expect((other as { reason?: string }).reason).toBe('mismatch');

      const done = await agentPurge(engine, { ...params, approval_id: approvalId }) as { status: string };
      expect(done.status).toBe('purged');
      expect((await readApprovalRequest(engine, approvalId))!.state).toBe('claimed');
      const reused = await caught(() => agentPurge(engine, { ...params, request_id: randomUUID(), approval_id: approvalId }));
      expect(code(reused)).toBe('policy_approval_invalid');
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); }
  });

  test('enforced: an approval older than 10 minutes is refused; a deny refuses outright; a remote purge spends no approval; the owner terminal, advisory and host pass', async () => {
    await setEnforcement(engine, 'enforced', { probe: owner });
    try {
      const rev = await putNote(engine, 'notes/purge-late');
      const params = { slug: 'notes/purge-late', expected_revision: rev, request_id: randomUUID() };
      const approvalId = approvalIdOf(await caught(() => agentPurge(engine, params)));
      await approveAction(engine, approvalId, { probe: owner, now: new Date(Date.now() - 11 * 60_000) });
      const late = await caught(() => agentPurge(engine, { ...params, approval_id: approvalId }));
      expect(code(late)).toBe('policy_approval_invalid');
      expect((late as { reason?: string }).reason).toBe('expired');

      await setRules(engine, [{ id: 'no-delete', verb: 'delete', decision: 'deny' }]);
      const denied = await caught(() => agentPurge(engine, { ...params, request_id: randomUUID() }));
      expect(code(denied)).toBe('policy_denied');
      expect((denied as { detail?: string }).detail).toContain('rule_id=no-delete');

      const before = await approvalCount(engine);
      const remote = await dispatchToolCall(engine, 'delete_page', { ...params, purge: true, request_id: randomUUID() }, REMOTE);
      expect(remote.isError).toBe(true);
      expect(JSON.stringify(body(remote))).toContain('permission_denied');
      expect(await approvalCount(engine)).toBe(before);

      const mine = await withEnv(ownerEnv(), () => op('delete_page').handler(localCtx(engine), { ...params, purge: true, request_id: randomUUID() })) as { status: string };
      expect(mine.status).toBe('purged');
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); }
    for (const mode of ['advisory', 'host'] as const) {
      await setEnforcement(engine, mode, { probe: owner });
      const slug = 'notes/purge-' + mode;
      const rev = await putNote(engine, slug);
      expect((await agentPurge(engine, { slug, expected_revision: rev, request_id: randomUUID() }) as { status: string }).status).toBe('purged');
    }
    await setEnforcement(engine, 'advisory', { probe: owner });
  });

  test('enforced: soft delete then purge_deleted_pages inside the restore window waits for approval too, by op and by CLI', async () => {
    await setRules(engine, [{ id: 'delete-ask', verb: 'delete', decision: 'ask' }]);
    await setEnforcement(engine, 'enforced', { probe: owner });
    try {
      const rev = await putNote(engine, 'notes/two-step');
      await withEnv({ ...ownerEnv(), CLAUDECODE: '1' }, () => op('delete_page').handler(localCtx(engine), { slug: 'notes/two-step', expected_revision: rev, request_id: randomUUID() }));
      const rows = async () => Number((await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pages WHERE slug = 'notes/two-step'"))[0]!.n);
      const byOp = await caught(() => withEnv({ ...ownerEnv(), CLAUDECODE: '1' }, () => op('purge_deleted_pages').handler(localCtx(engine), { older_than_hours: 0, yes: true })));
      expect(code(byOp)).toBe('policy_approval_required');
      const byCli = await caught(() => withEnv({ ...ownerEnv(), CLAUDECODE: '1' }, () => runPages(engine, ['purge-deleted', '--older-than', '0', '--yes', '--json'])));
      expect(code(byCli)).toBe('policy_approval_required');
      expect(await rows()).toBe(1);
      const approvalId = approvalIdOf(byCli);
      await approveAction(engine, approvalId, { probe: owner });
      const log = (await import('bun:test')).spyOn(console, 'log').mockImplementation(() => {});
      try {
        const wider = await caught(() => withEnv({ ...ownerEnv(), CLAUDECODE: '1' }, () => runPages(engine, ['purge-deleted', '--older-than', '0', '--retry-parked', '--yes', '--json', '--approval-id', approvalId])));
        expect(code(wider)).toBe('policy_approval_invalid');
        expect(await rows()).toBe(1);
        await withEnv({ ...ownerEnv(), CLAUDECODE: '1' }, () => runPages(engine, ['purge-deleted', '--older-than', '0', '--yes', '--json', '--approval-id', approvalId]));
      } finally { log.mockRestore(); }
      expect(await rows()).toBe(0);
      const before = await approvalCount(engine);
      const routine = await withEnv({ ...ownerEnv(), CLAUDECODE: '1' }, () => op('purge_deleted_pages').handler(localCtx(engine), { yes: true })) as { status?: string };
      expect(routine.status).toBe('purged');
      expect(await approvalCount(engine)).toBe(before);
      expect(purgeInsideRestoreWindow(SOFT_DELETE_TTL_HOURS - 1)).toBe(true);
      expect(purgeInsideRestoreWindow(SOFT_DELETE_TTL_HOURS)).toBe(false);
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); }
  });

  test('enforced: a refused retry of the same call reuses its pending request; a claimed approval replayed with its request_id purges nothing new', async () => {
    await setRules(engine, [{ id: 'delete-ask', verb: 'delete', decision: 'ask' }]);
    await setEnforcement(engine, 'enforced', { probe: owner });
    try {
      const rev = await putNote(engine, 'notes/replay');
      const params = { slug: 'notes/replay', expected_revision: rev, request_id: randomUUID() };
      const before = await approvalCount(engine);
      const first = approvalIdOf(await caught(() => agentPurge(engine, params)));
      expect(approvalIdOf(await caught(() => agentPurge(engine, params)))).toBe(first);
      expect(await approvalCount(engine)).toBe(before + 1);
      await approveAction(engine, first, { probe: owner });
      expect((await agentPurge(engine, { ...params, approval_id: first }) as { status: string }).status).toBe('purged');
      await putNote(engine, 'notes/replay', 'A new note under the same slug.');
      await agentPurge(engine, { ...params, approval_id: first }).catch(() => undefined);
      expect(await engine.readPageSnapshot('notes/replay', { sourceId: 'default' })).not.toBeNull();
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); }
  });

  test('enforced: a purge retry carrying only the approval id matches its approval although the CLI gives every run a new request_id; a second retry is refused', async () => {
    await setRules(engine, [{ id: 'delete-ask', verb: 'delete', decision: 'ask' }]);
    await setEnforcement(engine, 'enforced', { probe: owner });
    try {
      const rev = await putNote(engine, 'notes/fresh-id');
      const base = { slug: 'notes/fresh-id', expected_revision: rev };
      const held = await caught(() => agentPurge(engine, { ...base, request_id: randomUUID() }));
      expect(code(held)).toBe('policy_approval_required');
      expect((held as { suggestion?: string }).suggestion).toContain('--request-id');
      const approvalId = approvalIdOf(held);
      await approveAction(engine, approvalId, { probe: owner });
      expect((await agentPurge(engine, { ...base, request_id: randomUUID(), approval_id: approvalId }) as { status: string }).status).toBe('purged');
      const again = await caught(() => agentPurge(engine, { ...base, request_id: randomUUID(), approval_id: approvalId }));
      expect(code(again)).toBe('policy_approval_invalid');
      expect((again as { reason?: string }).reason).toBe('used');
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); }
  });

  test('enforced: an owner approval running beside another approval and a claim never reopens it; it is claimed exactly once', async () => {
    await setRules(engine, [{ id: 'delete-ask', verb: 'delete', decision: 'ask' }]);
    await setEnforcement(engine, 'enforced', { probe: owner });
    try {
      const rev = await putNote(engine, 'notes/two-approvals');
      const params = { slug: 'notes/two-approvals', expected_revision: rev, request_id: randomUUID() };
      const approvalId = approvalIdOf(await caught(() => agentPurge(engine, params)));
      let release!: () => void; let prompted!: () => void;
      const gate = new Promise<void>(r => { release = r; });
      const asked = new Promise<void>(r => { prompted = r; });
      const slow: TerminalProbe = { ...owner, readAnswer: async (prompt: string) => { prompted(); await gate; return owner.readAnswer!(prompt); } };
      const second = caught(() => approveAction(engine, approvalId, { probe: slow }));
      await asked;
      await approveAction(engine, approvalId, { probe: owner });
      expect((await agentPurge(engine, { ...params, approval_id: approvalId }) as { status: string }).status).toBe('purged');
      release();
      const late = await second;
      expect(code(late)).toBe('policy_approval_invalid');
      expect((late as { reason?: string }).reason).toBe('used');
      expect((await readApprovalRequest(engine, approvalId))!.state).toBe('claimed');
      await putNote(engine, 'notes/two-approvals', 'A new note under the same slug.');
      const reuse = await caught(() => agentPurge(engine, { ...params, request_id: randomUUID(), approval_id: approvalId }));
      expect((reuse as { reason?: string }).reason).toBe('used');
      expect(await engine.readPageSnapshot('notes/two-approvals', { sourceId: 'default' })).not.toBeNull();
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); }
  });

  test('enforced: a purge approval covers the pages it was requested for; a page soft-deleted after the request is kept, named, and needs a new approval', async () => {
    await setRules(engine, [{ id: 'delete-ask', verb: 'delete', decision: 'ask' }]);
    await setEnforcement(engine, 'enforced', { probe: owner });
    const softDelete = async (slug: string) => {
      const rev = await putNote(engine, slug);
      await withEnv(ownerEnv(), () => op('delete_page').handler(localCtx(engine), { slug, expected_revision: rev, request_id: randomUUID() }));
    };
    const exists = async (slug: string) => Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE slug = $1', [slug]))[0]!.n);
    const cli = (args: string[]) => withEnv({ ...ownerEnv(), CLAUDECODE: '1' }, () => runPages(engine, ['purge-deleted', '--older-than', '0', '--yes', '--json', ...args]));
    try {
      await softDelete('notes/set-approved');
      const held = await caught(() => cli([]));
      expect(code(held)).toBe('policy_approval_required');
      const approvalId = approvalIdOf(held);
      await approveAction(engine, approvalId, { probe: owner });
      await softDelete('notes/set-later');
      const lines: string[] = [];
      const log = (await import('bun:test')).spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
      try { await cli(['--approval-id', approvalId]); } finally { log.mockRestore(); }
      const out = JSON.parse(lines.join('\n')) as { slugs: string[]; needs_approval?: string[] };
      expect(out.slugs).toEqual(['notes/set-approved']);
      expect(out.needs_approval).toEqual(['default/notes/set-later']);
      expect(await exists('notes/set-approved')).toBe(0);
      expect(await exists('notes/set-later')).toBe(1);
      expect(code(await caught(() => cli([])))).toBe('policy_approval_required');
      expect(await exists('notes/set-later')).toBe(1);
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); }
  });

  test('enforced: a call a resident serve runs for an agent CLI is guarded as the agent\'s, though the serve itself carries no marker', async () => {
    await setRules(engine, [{ id: 'delete-deny', verb: 'delete', decision: 'deny' }]);
    await setEnforcement(engine, 'enforced', { probe: owner });
    try {
      const rev = await putNote(engine, 'notes/delegated');
      const purge = () => op('delete_page').handler(localCtx(engine), { slug: 'notes/delegated', expected_revision: rev, request_id: randomUUID(), purge: true });
      expect(code(await caught(() => withEnv(ownerEnv(), () => withDelegatedAgentMarker('CLAUDECODE', purge))))).toBe('policy_denied');
      expect(await engine.readPageSnapshot('notes/delegated', { sourceId: 'default' })).not.toBeNull();
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); await setRules(engine, []); }
  });

  test('both scopes allow a spend: the one that requires approval wins, so an owner rule that waives approval still asks under a company rule that requires it', async () => {
    await setRules(engine, [{ id: 'owner-spend', verb: 'spend', decision: 'allow', approval: 'none' }]);
    await applyPolicyChange(engine, { scope: 'company', rules: [{ id: 'company-spend', verb: 'spend', decision: 'allow' }], change: 'test', probe: owner });
    try {
      const answer = await checkPolicy(engine, { verb: 'spend', amount: { amount: 5, currency: 'USD' } }, ['owner', 'company']);
      expect(answer.decision).toBe('allow');
      expect(answer.requires_approval).toBe(true);
      expect(answer.rule_id).toBe('company-spend');
    } finally {
      await applyPolicyChange(engine, { scope: 'company', rules: [], change: 'test', probe: owner });
      await setRules(engine, []);
    }
  });

  test('enforced: policy_reserve refuses an exhausted budget before any hold, even when a fallback rule allows the spend', async () => {
    await setRules(engine, [
      { id: 'grocer-week', verb: 'spend', decision: 'allow', merchant: 'grocer-example', limit: { amount: 100, currency: 'USD' }, window: 'week' },
      { id: 'spend-any', verb: 'spend', decision: 'allow' },
    ]);
    await logAction(localCtx(engine), { verb: 'spend', summary: 'Groceries', counterparty: 'grocer-example', status: 'done', spent: 80, currency: 'USD', estimated: true, request_id: randomUUID() } as never);
    const reserve = { verb: 'spend', amount: 30, currency: 'USD', merchant: 'grocer-example', summary: 'More groceries' };
    const advice = body(await dispatchToolCall(engine, 'policy_check', { verb: 'spend', amount: 30, currency: 'USD', merchant: 'grocer-example' }, REMOTE));
    expect(advice.exhausted?.rule_id).toBe('grocer-week');
    await setEnforcement(engine, 'enforced', { probe: owner });
    try {
      const actions = async () => Number((await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pages WHERE slug LIKE 'actions/%' AND deleted_at IS NULL"))[0]!.n);
      const before = await actions();
      const out = await dispatchToolCall(engine, 'policy_reserve', { ...reserve, request_id: randomUUID() }, REMOTE);
      expect(out.isError).toBe(true);
      expect(JSON.stringify(body(out))).toContain('policy_budget_exhausted');
      expect(await actions()).toBe(before);
      const fits = await dispatchToolCall(engine, 'policy_reserve', { ...reserve, amount: 15, request_id: randomUUID() }, REMOTE);
      expect(fits.isError).toBeFalsy();
      expect(await actions()).toBe(before + 1);
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); }
  });

  test('a preset that only tightens applies from an agent session with no code; a widening change waits for the owner', async () => {
    await setRules(engine, [{ id: 'send-ok', verb: 'send', decision: 'allow' }]);
    const preset = findPreset('gskills-level-2')!;
    const layered = layerPreset(preset, (await resolvePolicy(engine, 'owner')).approval);
    const applied = await applyPolicyChange(engine, { scope: 'owner', rules: layered.rules, change: 'preset', probe: agentProbe, preset: layered.preset, narrowingOnly: true });
    expect(applied.status).toBe('approved');
    expect(applied.status === 'approved' && applied.proof.method).toBe('narrowing_only');
    const served = await resolvePolicy(engine, 'owner');
    expect(served.state).toBe('ok');
    expect(served.approval?.preset?.name).toBe('gskills-level-2');
    expect((await checkPolicy(engine, { verb: 'send' }, ['owner'])).decision).toBe('deny');
    expect(await enforcementMode(engine)).toBe('advisory');

    const widen = await caught(() => applyPolicyChange(engine, { scope: 'owner', rules: [{ id: 'send-ok', verb: 'send', decision: 'allow' }], change: 'widen', probe: agentProbe, narrowingOnly: true }));
    expect(code(widen)).toBe('policy_confirm_required');
    expect((await checkPolicy(engine, { verb: 'send' }, ['owner'])).decision).toBe('deny');
  });

  test('an approval that verifies stays ok; one that no longer verifies asks for reapproval with the accept command', async () => {
    await setRules(engine, [{ id: 'send-ask', verb: 'send', decision: 'ask' }]);
    const raw = (await engine.getConfig('policy.approved.owner'))!;
    expect((await resolvePolicy(engine, 'owner')).state).toBe('ok');
    const stored = JSON.parse(raw);
    await withReservedConfigWrite(() => engine.setConfig('policy.approved.owner', JSON.stringify({ ...stored, digest: '0'.repeat(64) })));
    try {
      const served = await resolvePolicy(engine, 'owner');
      expect(served.reapproval).toBe(true);
      expect((await checkPolicy(engine, { verb: 'remind' }, ['owner'])).decision).toBe('ask');
      const view = await describePolicy(engine, ['owner']) as unknown as { scopes: Array<{ code?: string }>; fix?: { argv?: string[] } };
      expect(view.scopes[0]!.code).toBe('policy_upgrade_reapproval');
      expect(view.fix?.argv?.slice(0, 3)).toEqual(['gbrain', 'policy', 'accept']);
    } finally {
      await withReservedConfigWrite(() => engine.setConfig('policy.approved.owner', raw));
    }
    expect((await resolvePolicy(engine, 'owner')).state).toBe('ok');
  });

  test('owner_only labels an owner entry for the owner member; a member with a private grant reads only unlabelled owner actions', async () => {
    const local = localCtx(engine);
    const refused = await caught(() => logAction(local, { verb: 'book', summary: 'Booked a table', estimated: true, owner_only: true, request_id: randomUUID() } as never));
    expect(code(refused)).toBe('ledger_owner_member_missing');
    await engine.setConfig(OWNER_MEMBER_KEY, 'owner-example');
    const open = await logAction(local, { verb: 'book', summary: 'Booked a dentist', estimated: true, request_id: randomUUID() } as never);
    const closed = await logAction(local, { verb: 'book', summary: 'Booked a lawyer', estimated: true, owner_only: true, request_id: randomUUID() } as never);
    await engine.setConfig(LEDGER_OWNER_ONLY_KEY, 'true');
    const bySetting = await logAction(local, { verb: 'book', summary: 'Booked a doctor', estimated: true, request_id: randomUUID() } as never);
    await engine.setConfig(LEDGER_OWNER_ONLY_KEY, 'false');
    expect((await getLedgerAction(local, { action_id: closed.action_id })).readers).toEqual(['member:owner-example']);
    expect((await getLedgerAction(local, { action_id: bySetting.action_id })).readers).toEqual(['member:owner-example']);
    expect((await getLedgerAction(local, { action_id: open.action_id })).readers).toBeNull();

    const remote = { ...local, remote: true } as OperationContext;
    const BOB = { identity: ['member:bob-example'], audience: ['member:bob-example'], audienceIdentities: [['member:bob-example']], privateReadableSources: ['default'] };
    const CAROL = { identity: ['member:carol-example'], audience: ['member:carol-example'], audienceIdentities: [['member:carol-example']] };
    expect((await withCallerAccess(BOB, () => getLedgerAction(remote, { action_id: open.action_id }))).action_id).toBe(open.action_id);
    expect(code(await caught(() => withCallerAccess(BOB, () => getLedgerAction(remote, { action_id: closed.action_id }))))).toBe('ledger_action_not_found');
    expect(code(await caught(() => withCallerAccess(CAROL, () => getLedgerAction(remote, { action_id: open.action_id }))))).toBe('ledger_action_not_found');
  });

  test('an engine without raw SQL or the shared read: whoami shared is null and a member reads only actions labelled for it, never a raw SQL error', async () => {
    // The Rust engine answers whoami's shared read (hasNonOwnerAccessHolder) from its store; an engine that refuses it
    // still reports null, never "not shared".
    const noRawSql = new Proxy(engine, { get(target, prop, receiver) {
      if (prop === 'executeRaw' || prop === 'executeRawDirect') return async () => { throw capabilityMissing('raw_sql', String(prop)); };
      if (prop === 'hasNonOwnerAccessHolder') return async () => { throw capabilityMissing('access_control', String(prop)); };
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    } }) as BrainEngine;
    expect((await op('whoami').handler(localCtx(noRawSql), {}) as { shared: boolean | null }).shared).toBeNull();

    await engine.setConfig(OWNER_MEMBER_KEY, 'owner-example');
    const remote = { ...localCtx(engine), remote: true } as OperationContext;
    const ALICE = { identity: ['member:alice-example'], audience: ['member:alice-example'], audienceIdentities: [['member:alice-example']], privateReadableSources: ['default'] };
    const mine = await withCallerAccess(ALICE, () => logAction(remote, { verb: 'book', summary: 'Booked a table', estimated: true, request_id: randomUUID() } as never));
    const ownerAction = await logAction(localCtx(engine), { verb: 'book', summary: 'Booked a dentist', estimated: true, request_id: randomUUID() } as never);
    const remoteNoRaw = { ...remote, engine: noRawSql } as OperationContext;
    expect((await withCallerAccess(ALICE, () => getLedgerAction(remoteNoRaw, { action_id: mine.action_id }))).action_id).toBe(mine.action_id);
    expect(code(await caught(() => withCallerAccess(ALICE, () => getLedgerAction(remoteNoRaw, { action_id: ownerAction.action_id }))))).toBe('ledger_action_not_found');
    expect((await withCallerAccess(ALICE, () => getLedgerAction(remote, { action_id: ownerAction.action_id }))).action_id).toBe(ownerAction.action_id);
  });

  test('a remote agent never confirms its own minutes or claim basis', async () => {
    const out = await dispatchToolCall(engine, 'log_action', { verb: 'book', summary: 'Booked a table', minutes_saved: 30, estimated: true,
      minutes_confirmed: true, claim_basis: 'user_confirmed', request_id: randomUUID() }, REMOTE);
    if (!out.isError) {
      const action = await getLedgerAction(localCtx(engine), { action_id: body(out).action_id }) as unknown as { claim_basis: string; minutes_confirmed?: boolean };
      expect(action.claim_basis).not.toBe('user_confirmed');
      expect(action.minutes_confirmed ?? false).toBe(false);
    }
    const slug = 'actions/' + new Date().getUTCFullYear() + '/01/forged-' + randomUUID().slice(0, 8);
    const write = await dispatchToolCall(engine, 'put_page', { slug, request_id: randomUUID(), content: '---\ntype: agent_action\nclaim_basis: user_confirmed\nminutes_confirmed: true\n---\nForged.' }, REMOTE);
    expect(write.isError).toBe(true);
    expect(JSON.stringify(body(write))).toContain('ledger_log_action_only');
  });
  test('gbrain policy enforce and approve from an agent session fail and change nothing', async () => {
    await withEnv({ ...ownerEnv(), CLAUDECODE: '1' }, async () => {
      for (const args of [['enforce', 'enforced'], ['approve', randomUUID()]]) {
        _resetCliExitVerdictForTests();
        const err = (await import('bun:test')).spyOn(console, 'error').mockImplementation(() => {});
        try { await runPolicy(engine, args); } finally { err.mockRestore(); }
        expect(currentExitCode()).not.toBe(0);
      }
    });
    _resetCliExitVerdictForTests();
    process.exitCode = 0;
    expect(await enforcementMode(engine)).toBe('advisory');
  });

  test('the owner session sets the mode and approves one action; a caller without it changes nothing', async () => {
    const sessions = new Map<string, number>([['owner-session', Date.now() + 3_600_000]]);
    const app = express();
    app.use(cookieParser());
    mountAdminPolicy(app, createRequireAdmin(sessions), engine);
    const server: Server = app.listen(0, '127.0.0.1');
    await new Promise<void>(r => server.once('listening', () => r()));
    const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    const post = async (path: string, payload: unknown, asOwner = true) => {
      const res = await fetch(base + path, { method: 'POST', body: JSON.stringify(payload), headers: { 'Content-Type': 'application/json', ...(asOwner ? { Cookie: 'gbrain_admin=owner-session' } : {}) } });
      const text = await res.text();
      return { status: res.status, json: (text.startsWith('{') ? JSON.parse(text) : {}) as Record<string, any> };
    };
    try {
      expect((await post('/admin/api/policy/enforce', { mode: 'enforced' }, false)).status).toBeGreaterThanOrEqual(400);
      expect(await enforcementMode(engine)).toBe('advisory');
      const on = await post('/admin/api/policy/enforce', { mode: 'enforced' });
      expect(on.json.applied).toBe(true);
      expect(await enforcementMode(engine)).toBe('enforced');
      await setRules(engine, [{ id: 'delete-ask', verb: 'delete', decision: 'ask' }]);
      const rev = await putNote(engine, 'notes/purge-session');
      const params = { slug: 'notes/purge-session', expected_revision: rev, request_id: randomUUID() };
      const approvalId = approvalIdOf(await caught(() => agentPurge(engine, params)));
      expect((await post('/admin/api/policy/approve', { approval_id: approvalId }, false)).status).toBeGreaterThanOrEqual(400);
      expect((await readApprovalRequest(engine, approvalId))!.state).toBe('pending');
      const ok = await post('/admin/api/policy/approve', { approval_id: approvalId });
      expect(ok.json.applied).toBe(true);
      expect((await agentPurge(engine, { ...params, approval_id: approvalId }) as { status: string }).status).toBe('purged');
    } finally {
      await setEnforcement(engine, 'advisory', { probe: owner });
      await new Promise<void>(r => server.close(() => r()));
    }
  });
});

for (const kind of testBackends()) describe('whoami shared (' + kind + ')', () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
  }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);

  test('false on a brain only its owner uses, true once another member is enabled', async () => {
    const shared = async () => (await op('whoami').handler(localCtx(engine), {}) as { shared: boolean | null }).shared;
    expect(await shared()).toBe(false);
    await addMember(engine, 'owner-example');
    await engine.setConfig(OWNER_MEMBER_KEY, 'owner-example');
    expect(await shared()).toBe(false);
    await addMember(engine, 'bob-example');
    expect(await shared()).toBe(true);
  });
});
