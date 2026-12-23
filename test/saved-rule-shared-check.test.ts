/** The shared check for changes to saved rules (src/core/policy/saved-rules.ts), on PGLite and Postgres. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, disableMember, getMember } from '../src/core/access/members.ts';
import { purgeConfirmToken } from '../src/core/facts/purge.ts';
import { removeMemberForGood } from '../src/commands/access.ts';
import { withReservedConfigWrite } from '../src/core/config-snapshot.ts';
import { captureScopedCorrection } from '../src/core/facts/scoped-correction-capture.ts';
import { finalizeOperation, loadOperation } from '../src/core/operation-load.ts';
import type { Operation } from '../src/core/ops/contract.ts';
import { withDelegatedAgentMarker } from '../src/core/interaction.ts';
import { prepareForgetMutation } from '../src/core/persistence/forget-prepare.ts';
import { stopPersistenceConsumer } from '../src/core/persistence/service.ts';
import type { TerminalProbe } from '../src/core/policy/authority.ts';
import { setEnforcement } from '../src/core/policy/enforcement.ts';
import { policyHookOnServe, previewPreTool } from '../src/core/policy/hook-serve.ts';
import { applyPolicyChange } from '../src/core/policy/store.ts';
import { retireRule } from '../src/core/rules/correct.ts';
import { connectOwner, installOwnerClient } from '../src/core/rust-engine/owner-ipc/client.ts';
import { OWNER_IPC_VERSION } from '../src/core/rust-engine/owner-ipc/protocol.ts';
import { serveOwnerEngine } from '../src/core/rust-engine/owner-ipc/server.ts';
import { setConfig, unsetConfig } from '../src/core/rust-engine/store-members/config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const OWNER: TerminalProbe = { env: {}, stdinIsTTY: true, stderrIsTTY: true, readAnswer: async p => /Type ([0-9a-f]{8})/.exec(p)?.[1] ?? null };
const CLAIM = 'Never auto-send weekly partner updates; always prepare a Thursday draft.';
const SEND = { harness: 'claude-code' as const, tool: 'mcp__gmail__send_email', input: { to: 'p@example.com', subject: 'Weekly partner update', body: 'Here is the weekly partner update.' } };

for (const backend of testBackends()) {
  describe(`changing a saved send rule (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let factId = 0;
    let source = 'default';
    const send = async () => (await previewPreTool(engine, SEND, new Date(), source)).answer;
    const op = async (name: string, params: Record<string, unknown>, remote = false) =>
      (await loadOperation(name))!.handler({ engine, config: { engine: engine.kind }, remote, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } } as never, params);
    const codeOf = (e: unknown) => { const x = e as { canonical?: string; code?: string } | null; return x?.canonical ?? x?.code; };
    const confirm = async (id: number | string) => purgeConfirmToken((await engine.executeRaw<{ fact_hash: string }>('SELECT gbrain_fact_fingerprint(fact) AS fact_hash FROM facts WHERE id = $1', [Number(id)]))[0]!);
    const shown = async (id: number | string) => { const dry = await op('purge_fact', { id: String(id), dry_run: true }) as { confirm_token: string; expected_revision: string }; return { confirm: dry.confirm_token, expected_revision: dry.expected_revision }; };
    const ruleRow = (i: number, fact: string, disposition: string) => ({ id: 950_000 + i, entity_slug: null, fact, kind: 'preference', notability: 'high', confidence: 1, source: 'owner', visibility: 'private',
      context: `rule_meta:${JSON.stringify({ v: 1, scope: { audience_scope: 'owner_direct', action_class: 'send' }, disposition })}`, valid_from: new Date('2026-12-01T00:00:00Z'), valid_until: null, expired_at: null,
      superseded_by: null, source_session: null, source_markdown_slug: null, row_num: null, created_at: new Date('2026-12-01T00:00:00Z'), trust_tier: 'user_confirmed' });
    const withRules = (rows: unknown[]) => Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
      listFactsSince: async (_s: string, _d: Date, o?: { offset?: number; limit?: number }) => rows.slice(o?.offset ?? 0, (o?.offset ?? 0) + (o?.limit ?? 100)),
    }) as BrainEngine;
    const asAgent = <T>(fn: () => Promise<T>) => withEnv({ CLAUDECODE: '1' }, fn);

    beforeAll(async () => {
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('default', 'default'), ('work', 'work') ON CONFLICT (id) DO NOTHING", []);
      await applyPolicyChange(engine, { scope: 'owner', change: 'allow send', probe: OWNER, rules: [{ id: 'allow-send', verb: 'send', decision: 'allow' }] });
    }, 120_000);
    afterAll(async () => { await stopPersistenceConsumer(engine); await close(); }, 60_000);

    beforeEach(async () => {
      source = 'default';
      await engine.setConfig('brain.audience', 'personal');
      await engine.setConfig('access.serves', 'one');
      const saved = await captureScopedCorrection(engine, { source_id: 'default', claim: `${CLAIM} (${crypto.randomUUID().slice(0, 8)})`, disposition: 'deny', provenance: 'owner', owner_confirmed: true, remote: false, create_new: true });
      factId = saved.fact_id!;
      await setEnforcement(engine, 'enforced', { probe: OWNER });
      expect((await send()).decision).toBe('deny');
    });
    afterEach(async () => {
      await setEnforcement(engine, 'advisory', { probe: OWNER });
      await engine.expireFactsByIds('default', [factId]);
      await engine.executeRaw('DELETE FROM access_members', []);
    });

    const writes: Array<() => Promise<unknown>> = [
      () => engine.expireFactsByIds('default', [factId]),
      () => engine.executeRaw("UPDATE facts SET context = replace(context, '\"deny\"', '\"allow\"') WHERE id = $1", [factId]),
      () => engine.executeRaw('DELETE FROM facts WHERE id = $1', [factId]),
      () => engine.setConfig('brain.audience', 'shared'),
      () => engine.setConfig('access.serves', 'several'),
      async () => { source = 'work'; },
      async () => { await engine.unsetConfig('access.serves'); await addMember(engine, 'alice-example', { remote: false }); },
    ];
    for (const [i, write] of writes.entries()) {
      test(`an owner's saved rule applies (${i + 1})`, async () => {
        await write();
        const answer = await send();
        expect(answer.decision).toBe('deny');
        expect(answer.reason).not.toMatch(/fact #|partner updates/);
        expect(answer.reason).toContain('gbrain policy release');
      });
    }

    test('an agent gets the owner answer', async () => {
      for (const [name, params] of [['forget', { id: String(factId) }], ['forget_fact', { id: factId }], ['purge_fact', { id: factId, confirm: await confirm(factId) }], ['correct', { rule: 'Send it on Thursdays.', fact_id: String(factId) }]] as const) {
        const error = await asAgent(() => op(name, params)).then(() => null, e => e);
        expect(codeOf(error)).toBe('policy_confirm_required');
        const shown = JSON.stringify([error.message, error.suggestion, error.fix, error.detail]);
        expect(shown).not.toContain(CLAIM);
        expect(shown).not.toMatch(new RegExp(`\\b${factId}\\b`));
      }
      expect(await engine.executeRaw('SELECT expired_at FROM facts WHERE id = $1', [factId])).toEqual([{ expired_at: null }]);
      expect((await send()).decision).toBe('deny');
    });

    test('the same words get the same answer', async () => {
      const claim = (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE id = $1', [factId]))[0]!.fact;
      const [twin] = await engine.executeRaw<{ id: number | string }>("INSERT INTO facts (source_id, fact, kind, visibility, source) VALUES ('default', $1, 'fact', 'private', 'agent') RETURNING id", [`  ${claim} `]);
      const id = String(twin!.id);
      for (const [name, params] of [['forget', { id }], ['purge_fact', { id, confirm: await confirm(id), request_id: crypto.randomUUID() }], ['correct', { rule: 'Send it on Thursdays.', fact_id: id }]] as const) {
        expect(codeOf(await asAgent(() => op(name, params)).then(() => null, e => e))).toBe('policy_confirm_required');
        const delegated = await withDelegatedAgentMarker('CLAUDECODE', () => op(name, params).then(() => null, e => e));
        expect(delegated?.reason).toBe('agent_marker');
      }
      expect(await engine.executeRaw('SELECT count(*)::int AS n FROM facts WHERE id = ANY($1::bigint[]) AND expired_at IS NULL', [[factId, Number(id)]])).toEqual([{ n: 2 }]);
      await engine.executeRaw('DELETE FROM facts WHERE id = $1', [Number(id)]);
      const other = await engine.executeRaw<{ id: number | string }>("INSERT INTO facts (source_id, fact, kind, visibility, source) VALUES ('default', 'Alice-example prefers tea.', 'fact', 'private', 'agent') RETURNING id", []);
      expect((await asAgent(() => op('forget', { id: String(other[0]!.id) })) as { expired?: boolean }).expired).toBe(true);
    });

    test('a rule that allows a send is not held', async () => {
      const other = { ...SEND, input: { to: 'p@example.com', subject: 'Hello', body: 'Lunch?' } };
      const at = await import('../src/core/policy/saved-rules.ts');
      for (const name of ['forget', 'purge_fact']) {
        const [saved] = await engine.executeRaw<{ id: number | string }>("INSERT INTO facts (source_id, fact, kind, visibility, source, context) VALUES ('default', $1, 'preference', 'private', 'owner', $2) RETURNING id",
          [`The harbor ${name} recap may go out unread.`, ruleRow(0, '', 'allow').context]);
        const id = Number(saved!.id);
        await op(name, { id: String(id), ...(name === 'purge_fact' ? { ...await shown(id), request_id: crypto.randomUUID() } : {}) });
        expect(await engine.executeRaw('SELECT 1 FROM facts WHERE id = $1 AND expired_at IS NULL', [id])).toEqual([]);
        expect((await at.heldSavedRules(engine)).map(r => r.item.fact_id)).toEqual([factId]);
        expect((await previewPreTool(engine, other)).answer.decision).toBe('none');
      }
    });

    test('the check runs again at commit', async () => {
      const claim = `Never auto-send the harbour bulletin (${crypto.randomUUID().slice(0, 8)}); always prepare a draft.`;
      const [plain] = await engine.executeRaw<{ id: number | string }>("INSERT INTO facts (source_id, fact, kind, visibility, source) VALUES ('default', $1, 'fact', 'private', 'agent') RETURNING id", [claim]);
      const id = String(plain!.id);
      const save = () => captureScopedCorrection(engine, { source_id: 'default', claim, disposition: 'deny', provenance: 'owner', owner_confirmed: true, remote: false, create_new: true });
      const prepared = await prepareForgetMutation(engine, { intent: { id }, source_id: 'default', authority: { remote: false }, slug: 'memory/unattributed', page_id: null, operation: 'forget', worktree_id: null } as never, { engine: engine.kind } as never);
      await engine.transaction(tx => prepared.validate!(tx));
      const seen = await shown(id);
      let saved: number | null = null;
      let checked = false;
      const late = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
        executeRaw: async (sql: string, params?: unknown[]) => { const rows = await engine.executeRaw(sql, params); checked ||= sql.includes('f.id = ANY($2::bigint[]) OR'); return rows; },
        transaction: async (fn: never) => { if (checked) saved ??= (await save()).fact_id!; return engine.transaction(fn); },
      }) as BrainEngine;
      const purge = (await loadOperation('purge_fact'))!.handler({ engine: late, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } } as never, { id, ...seen, request_id: crypto.randomUUID() });
      expect(await purge.then(() => null, (e: unknown) => e)).toMatchObject({ code: 'policy_confirm_required', reason: 'declined' });
      expect(saved).not.toBeNull();
      await expect(engine.transaction(tx => prepared.validate!(tx))).rejects.toMatchObject({ code: 'policy_confirm_required' });
      expect(await engine.executeRaw('SELECT count(*)::int AS n FROM facts WHERE id = ANY($1::bigint[]) AND expired_at IS NULL', [[Number(id), saved]])).toEqual([{ n: 2 }]);
      await engine.executeRaw('DELETE FROM facts WHERE id = ANY($1::bigint[])', [[Number(id), saved]]);
    });

    test('a permanent member removal runs the check', async () => {
      await addMember(engine, 'alice-example', { remote: false });
      await disableMember(engine, 'alice-example');
      expect((await send()).decision).toBe('deny');
      await expect(removeMemberForGood(engine, 'alice-example', { probe: { ...OWNER, env: { CLAUDECODE: '1' } } })).rejects.toMatchObject({ code: 'policy_confirm_required' });
      expect((await getMember(engine, 'alice-example'))?.status).toBe('disabled');
      expect((await removeMemberForGood(engine, 'alice-example', { probe: OWNER })).member.status).toBe('removed');
      expect((await send()).decision).toBe('deny');
      await setEnforcement(engine, 'advisory', { probe: OWNER });
      await addMember(engine, 'bob-example', { remote: false });
      expect((await asAgent(() => removeMemberForGood(engine, 'bob-example'))).member.status).toBe('removed');
    });

    test('every rule is read, and a failed read stops the write', async () => {
      const at = await import('../src/core/policy/saved-rules.ts');
      const many = withRules([ruleRow(0, 'Always draft the lantern note first', 'draft_only'), ...Array.from({ length: 600 }, (_, i) => ruleRow(i + 1, `Never send filler${i} notes`, 'deny'))]);
      await at.holdSavedRules(many);
      const held = new Set((await at.heldSavedRules(engine)).map(r => r.item.fact_id));
      expect(held.has(950_000)).toBe(true);
      expect(held.size).toBeGreaterThanOrEqual(601);
      const broken = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, { listFactsSince: async () => { throw new Error('read failed'); } }) as BrainEngine;
      await expect(at.holdSavedRules(broken)).rejects.toThrow('could not be read');
      let ran = false;
      const write = { name: 'probe_write', mutating: true, params: {}, description: '', handler: async () => { ran = true; return null; } } as unknown as Operation;
      finalizeOperation(write);
      await expect(write.handler({ engine: broken, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } } as never, {})).rejects.toThrow('could not be read');
      expect(ran).toBe(false);
      const unread = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, { getConfig: async (key: string) => { if (key === 'memory_moment.correction_mode') throw new Error('read failed'); return engine.getConfig(key); } }) as BrainEngine;
      await expect(write.handler({ engine: unread, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } } as never, {})).rejects.toThrow('config_read_failed');
      expect(ran).toBe(false);
    });

    test('the answer is the same whomever the brain serves', async () => {
      const topic = async (name: string) => (await previewPreTool(engine, { ...SEND, input: { to: 'p@example.com', subject: `Quarterly ${name} letter`, body: `The quarterly ${name} letter.` } })).answer.decision;
      const change: Array<[string, () => Promise<unknown>]> = [['meadow', () => engine.setConfig('brain.audience', 'shared')], ['quarry', () => engine.setConfig('access.serves', 'several')],
        ['lagoon', async () => { await engine.unsetConfig('access.serves'); await addMember(engine, 'alice-example', { remote: false }); }]];
      for (const [name, write] of change) {
        await write();
        const later = await captureScopedCorrection(engine, { source_id: 'default', claim: `Never auto-send the quarterly ${name} letter; always prepare a draft.`, disposition: 'deny', provenance: 'owner', owner_confirmed: true, remote: false, create_new: true });
        await (await import('../src/core/policy/saved-rules.ts')).holdSavedRules(engine);
        expect(await topic(name)).toBe('deny');
        await engine.expireFactsByIds('default', [later.fact_id!]);
      }
    });

    test('an unreadable record asks', async () => {
      const at = await import('../src/core/policy/saved-rules.ts');
      const other = { ...SEND, input: { to: 'p@example.com', subject: 'Hello', body: 'Lunch?' } };
      expect((await previewPreTool(engine, other)).answer.decision).toBe('none');
      await withReservedConfigWrite(() => engine.setConfig('policy.saved_rule.default:7', '{'), ['policy.saved_rule.']);
      expect((await previewPreTool(engine, other)).answer.decision).toBe('ask');
      expect((await send()).decision).toBe('deny');
      const held = (await at.heldSavedRules(engine)).filter(r => r.unreadable);
      expect(held).toHaveLength(1);
      expect(await at.releaseSavedRules(engine, held, { probe: OWNER })).toBe(1);
      expect((await previewPreTool(engine, other)).answer.decision).toBe('none');
      expect((await send()).decision).toBe('deny');
      await withReservedConfigWrite(() => engine.setConfig('policy.saved_rule.default:7', JSON.stringify({ source_id: 'default', item: { fact_id: 7, claim: 'Never send', disposition: 'deny' } })), ['policy.saved_rule.']);
      expect(await at.releaseSavedRules(engine, (await at.heldSavedRules(engine)).filter(r => r.unreadable), { probe: OWNER })).toBe(1);
    });

    test('an engine without SQL gives the same answer', async () => {
      const at = await import('../src/core/policy/saved-rules.ts');
      const later = await captureScopedCorrection(engine, { source_id: 'work', claim: 'Never auto-send the harvest letter; always prepare a draft.', disposition: 'deny', provenance: 'owner', owner_confirmed: true, remote: false, create_new: true });
      const plain = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine) as BrainEngine;
      Object.defineProperty(plain, 'capabilities', { value: new Set(['config', 'facts']) });
      await at.holdSavedRules(plain);
      expect((await at.heldSavedRules(plain)).map(r => r.source_id)).toContain('work');
      await expect(asAgent(() => at.guardRuleRemoval(plain, 999_999))).rejects.toMatchObject({ code: 'policy_confirm_required' });
      await engine.expireFactsByIds('work', [later.fact_id!]);
    });

    test('a shortened send asks', async () => {
      const many = withRules([ruleRow(0, 'Never send to Acme', 'deny'), ruleRow(999, 'Never auto-send outbound emails without owner review', 'draft_only'), ...Array.from({ length: 250 }, (_, i) => ruleRow(i + 2, `Draft filler${i} notes first`, 'draft_only'))]);
      let meta: Record<string, unknown> = { to: 'acme-lead@example.com' };
      for (let i = 0; i < 16; i++) meta = { nested: meta };
      const res = await policyHookOnServe(many, null, { kind: 'policy_hook', protocol: 2, secret: '', phase: 'pre', harness: 'codex', tool: SEND.tool, tool_use_id: crypto.randomUUID(), input: { to: 'team@example.com', subject: 'Notes', meta } } as never);
      expect(res.decision).toBe('ask');
      expect(res.action_id).toBeUndefined();
      expect(res.reason).not.toContain('gbrain policy approve');
    });

    test('a remote caller gets the usual answer', async () => {
      const error = await op('forget', { id: String(factId) }, true).then(() => null, e => e);
      expect(codeOf(error)).not.toBe('policy_confirm_required');
      expect(error).not.toBeNull();
      expect((await send()).decision).toBe('deny');
    });

    test('a rule saved later counts at the next write', async () => {
      const later = await captureScopedCorrection(engine, { source_id: 'default', claim: 'Never auto-send the quarterly garden letter; always prepare a draft.', disposition: 'deny', provenance: 'owner', owner_confirmed: true, remote: false, create_new: true });
      const garden = { ...SEND, input: { to: 'p@example.com', subject: 'Quarterly garden letter', body: 'The quarterly garden letter.' } };
      const error = await asAgent(() => op('forget', { id: String(later.fact_id) })).then(() => null, e => e);
      expect(codeOf(error)).toBe('policy_confirm_required');
      await engine.expireFactsByIds('default', [later.fact_id!]);
      expect((await previewPreTool(engine, garden)).answer.decision).toBe('deny');
    });

    test('a rule saved by a write counts when it ends', async () => {
      const at = await import('../src/core/policy/saved-rules.ts');
      const op = { name: 'probe_write', mutating: true, params: {}, description: '', handler: async () => {
        const saved = await captureScopedCorrection(engine, { source_id: 'default', claim: 'Never auto-send the monthly orchard letter; always prepare a draft.', disposition: 'deny', provenance: 'owner', owner_confirmed: true, remote: false, create_new: true });
        return saved.fact_id;
      } } as unknown as Operation;
      finalizeOperation(op);
      const id = await op.handler({ engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } } as never, {}) as number;
      expect((await at.heldSavedRules(engine)).map(r => r.item.fact_id)).toContain(id);
      await engine.expireFactsByIds('default', [id]);
    });

    test('the owner changes it with the typed code', async () => {
      const { heldSavedRules, holdSavedRules, releaseSavedRules } = await import('../src/core/policy/saved-rules.ts');
      const held = await heldSavedRules(engine);
      expect(held.map(r => r.item.fact_id)).toEqual([factId]);
      await expect(releaseSavedRules(engine, held, { probe: { ...OWNER, env: { CLAUDECODE: '1' } } })).rejects.toMatchObject({ code: 'policy_confirm_required' });
      await expect(releaseSavedRules(engine, held, { probe: { ...OWNER, readAnswer: async () => 'no' } })).rejects.toMatchObject({ code: 'policy_confirm_required' });
      expect(await releaseSavedRules(engine, held, { probe: OWNER })).toBe(1);
      expect((await send()).decision).toBe('deny');
      await holdSavedRules(engine);
      await engine.expireFactsByIds('default', [factId]);
      expect((await send()).decision).toBe('none');
      await holdSavedRules(engine);
      expect(await engine.listConfigKeys('policy.saved_rule.')).toEqual([]);
    });

    test('advisory mode is unchanged', async () => {
      await setEnforcement(engine, 'advisory', { probe: OWNER });
      expect(await engine.listConfigKeys('policy.saved_rule.')).toEqual([]);
      await asAgent(() => op('forget', { id: String(factId) }));
      await setEnforcement(engine, 'enforced', { probe: OWNER });
      expect((await send()).decision).toBe('none');
    });

    test('the owner\'s correction mode is honoured', async () => {
      await engine.setConfig('memory_moment.correction_mode', 'off');
      try { expect((await send()).decision).toBe('none'); } finally { await engine.unsetConfig('memory_moment.correction_mode'); }
    });

    test('the records are reserved, and retiring a standing rule runs the check', async () => {
      await expect(engine.setConfig(`policy.saved_rule.default:${factId}`, '{}')).rejects.toThrow(/reserved/);
      await expect(engine.unsetConfig(`policy.saved_rule.default:${factId}`)).rejects.toThrow(/reserved/);
      await expect(retireRule(engine, 'me/no-such-rule', { probe: { ...OWNER, env: { CLAUDECODE: '1' } } })).rejects.toMatchObject({ code: 'policy_confirm_required' });
      await expect(retireRule(engine, 'me/no-such-rule', { probe: OWNER })).rejects.toMatchObject({ code: 'page_not_found' });
    });
  });
}

describe('the command line', () => {
  let home: string;
  const cli = async (...args: string[]) => {
    const child = Bun.spawn(['bun', join(import.meta.dir, '../src/cli.ts'), ...args], { env: { PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: home, CLAUDECODE: '1' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', cwd: home });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { out, err, code };
  };
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-saved-rule-'));
    expect((await cli('init', '--pglite', '--no-embedding')).code).toBe(0);
    const engine = new PGLiteEngine();
    await engine.connect({ database_path: join(home, '.gbrain', 'brain.pglite') });
    await setEnforcement(engine, 'enforced', { probe: OWNER });
    await engine.disconnect();
  }, 120_000);
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  test('a command reads the rules before it runs', async () => {
    const vault = join(home, 'vault', 'notes');
    mkdirSync(vault, { recursive: true });
    const meta = JSON.stringify({ v: 1, scope: { level: 'global', action_class: '*', audience_scope: 'owner_direct' }, disposition: 'deny' });
    writeFileSync(join(vault, 'send-rules.md'), `---\ntitle: Send rules\ntype: note\n---\n\n# Send rules\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n| 1 | ${CLAIM} | preference | 1.0 | private | high |  |  | owner | rule_meta:${meta} |\n<!--- gbrain:facts:end -->\n`);
    expect((await cli('import', join(home, 'vault'), '--no-embed', '--source', 'default')).code).toBe(0);
    expect((await cli('config', 'set', 'brain.audience', 'shared')).code).toBe(0);
    const tested = JSON.parse((await cli('policy', 'test', SEND.tool, '--input', JSON.stringify(SEND.input), '--json')).out);
    expect(tested.serve.decision).toBe('deny');
    for (const flags of [[], ['--json'], ['--raw']]) {
      const read = await cli('config', 'get', ...flags, 'policy.saved_rule.default:1');
      expect(read.code).not.toBe(0);
      expect(read.out + read.err).toContain('policy_approval_reserved');
      expect(read.out + read.err).not.toContain(CLAIM);
    }
  }, 120_000);

  test('a command stops when the rules cannot be read', async () => {
    const alter = async (from: string, to: string) => {
      const engine = new PGLiteEngine();
      await engine.connect({ database_path: join(home, '.gbrain', 'brain.pglite') });
      await engine.executeRaw(`ALTER TABLE facts RENAME COLUMN ${from} TO ${to}`);
      const value = await engine.getConfig('brain.audience');
      await engine.disconnect();
      return value;
    };
    const before = await alter('context', 'context_moved');
    const write = await cli('config', 'set', 'brain.audience', before === 'shared' ? 'personal' : 'shared');
    expect(await alter('context_moved', 'context')).toBe(before);
    expect(write.code).not.toBe(0);
    expect(write.err).toContain('could not be copied while enforcement is on');
  }, 120_000);
});

test('the native store refuses the reserved records too', async () => {
  const written: string[] = [];
  const brain = { setConfig: async (key: string) => { written.push(key); }, unsetConfig: async (key: string) => { written.push(key); return 1; } } as unknown as Parameters<typeof setConfig>[0];
  await expect(setConfig(brain, 'policy.saved_rule.default:1', '{}')).rejects.toThrow(/reserved/);
  await expect(unsetConfig(brain, 'policy.saved_rule.default:1')).rejects.toThrow(/reserved/);
  expect(written).toEqual([]);
  await withReservedConfigWrite(() => setConfig(brain, 'policy.saved_rule.default:1', '{}'), ['policy.saved_rule.']);
  expect(written).toEqual(['policy.saved_rule.default:1']);
});

test('a confirmed write reaches the owner process of a native brain, and an unconfirmed one does not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-saved-rule-owner-'));
  const written: string[] = [];
  const brain = { setConfig: async (key: string) => { written.push(`set ${key}`); }, unsetConfig: async (key: string) => { written.push(`unset ${key}`); return 1; } } as unknown as Parameters<typeof setConfig>[0];
  const owner = { kind: 'pglite', capabilities: new Set<string>(), setConfig: (key: string, value: string) => setConfig(brain, key, value), unsetConfig: (key: string) => unsetConfig(brain, key) } as unknown as BrainEngine;
  const server = (await serveOwnerEngine(owner, join(dir, 'owner.sock'), {}))!;
  const connection = await connectOwner(server.socketPath);
  const client = { kind: 'rust', capabilities: new Set<string>() } as unknown as BrainEngine;
  const leave = installOwnerClient(client, connection);
  try {
    await withReservedConfigWrite(() => client.setConfig('policy.enforcement', '{}'));
    await withReservedConfigWrite(() => client.unsetConfig('policy.saved_rule.default:1'), ['policy.saved_rule.']);
    await client.setConfig('brain.audience', 'personal');
    const allowed = ['set policy.enforcement', 'unset policy.saved_rule.default:1', 'set brain.audience'];
    expect(written).toEqual(allowed);
    await expect(client.setConfig('policy.enforcement', '{}')).rejects.toMatchObject({ code: 'policy_approval_reserved' });
    await expect(withReservedConfigWrite(() => client.setConfig('policy.enforcement', '{}'), ['policy.saved_rule.'])).rejects.toMatchObject({ code: 'policy_approval_reserved' });
    const raw = net.connect(server.socketPath);
    const answer = new Promise<string>(resolve => { let got = ''; raw.on('data', part => { got += part.toString('utf8'); if (got.split('\n').length > 2) resolve(got); }); });
    raw.write(`${JSON.stringify({ t: 'hello', version: OWNER_IPC_VERSION })}\n${JSON.stringify({ t: 'call', id: 1, member: 'setConfig', args: ['policy.enforcement', '{}'] })}\n`);
    expect(await answer).toContain('policy_approval_reserved');
    raw.destroy();
    expect(written).toEqual(allowed);
  } finally {
    leave();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
