/**
 * Text in agent policy rules: which characters a rule can hold, and how `gbrain policy` prints the ones without a shape.
 *
 * Protects: a rule reads back and prints as it was saved, and a policy approved before the check was added keeps its
 * limits and its deny and ask rules until the owner approves it again. The real commands on PGLite, and on Postgres when
 * DATABASE_URL is set. Made-up rules only.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPolicy, ruleFromArgs } from '../src/commands/policy.ts';
import { runPolicyValidDoctor } from '../src/commands/doctor/checks/policy-valid.ts';
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { approveAction, createApprovalRequest } from '../src/core/policy/approvals.ts';
import { confirmOnTerminal, ownerSessionProof, withOwnerProof, type TerminalProbe } from '../src/core/policy/authority.ts';
import { checkPolicy, policyStateForPack } from '../src/core/policy/check.ts';
import { setEnforcement } from '../src/core/policy/enforcement.ts';
import { findPreset, layerPreset } from '../src/core/policy/presets.ts';
import { visibleJson, visibleText } from '../src/core/policy/visible-text.ts';
import { policyReserve } from '../src/core/ledger/store.ts';
import { policySetup } from '../src/commands/policy-setup.ts';
import { parsePolicyFence, policyDigest, renderPolicyFence, type PolicyRule } from '../src/core/policy/fence.ts';
import { acceptRevision, applyPolicyChange, POLICY_SLUGS, renderPolicyPage, resolvePolicy } from '../src/core/policy/store.ts';
import { caught } from './helpers/agent-envelope.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const NOTE = 'new\u0007people';
const RULE: PolicyRule = { id: 'send-new', verb: 'send', decision: 'allow', when: 'new', note: NOTE };
const DENY: PolicyRule = { id: 'publish', verb: 'publish', decision: 'deny' };
const agent: TerminalProbe = { env: { CLAUDECODE: '1' }, stdinIsTTY: true, stderrIsTTY: true };
const owner: TerminalProbe = { env: {}, stdinIsTTY: true, stderrIsTTY: true, readAnswer: async p => /Type ([0-9a-f]{8})/.exec(p)?.[1] ?? null };
/** Characters without a shape of their own, line breaks aside. */
const UNSEEN = /[^\P{Cc}\n]|\p{Cf}|\p{Zl}|\p{Zp}|\p{Default_Ignorable_Code_Point}/u;

/** Runs `fn` and returns what it printed on both streams, with the error it threw. */
async function printed(fn: () => Promise<unknown>): Promise<{ text: string; error: { code?: string; message?: string } | null }> {
  const lines: string[] = [];
  const line = (...a: unknown[]) => { lines.push(a.join(' ')); };
  const spies = [spyOn(console, 'log').mockImplementation(line), spyOn(console, 'error').mockImplementation(line),
    spyOn(process.stderr, 'write').mockImplementation(((text: string) => { line(text); return true; }) as never)];
  let error: { code?: string; message?: string } | null = null;
  try { await fn(); } catch (e) { error = e as { code?: string; message?: string }; } finally { for (const spy of spies) spy.mockRestore(); }
  return { text: lines.join('\n'), error };
}

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'gbrain-policy-text-')); _resetCliExitVerdictForTests(); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); _resetCliExitVerdictForTests(); process.exitCode = 0; });

describe('the policy table', () => {
  test('an unprintable character in a rule row is refused with its line, and ordinary text is not', () => {
    for (const [at, char] of [['note', '\u0007'], ['merchant', '\u0085'], ['note', '\u0000'], ['note', 'a\rb'], ['merchant', '\u202e'], ['note', '\u2066'], ['note', '\u007f']] as const) {
      const parsed = parsePolicyFence(renderPolicyPage('owner', [DENY]).replace('| publish | publish | deny |  |  |  |  |  |', at === 'note' ? `| p | publish | deny |  |  |  |  | x${char}y |` : `| p | publish | deny |  |  |  | x${char}y |  |`));
      expect([at, JSON.stringify(char), parsed.ok]).toEqual([at, JSON.stringify(char), false]);
      if (!parsed.ok) { expect(parsed.error.line).toBe(14); expect(parsed.error.message).toMatch(/U\+[0-9A-F]{4}/); }
    }
    for (const note of ['Größe & Preis 😀', 'two\nlines', 'tab\there', 'שלום', '見本 100%', 'a | b']) {
      const rules: PolicyRule[] = [{ ...DENY, note, merchant: 'Grocer Example' }];
      expect(parsePolicyFence(renderPolicyFence(rules))).toMatchObject({ ok: true, rules });
    }
    expect(parsePolicyFence(renderPolicyPage('owner', [DENY]).replace(/\n/g, '\r\n'))).toMatchObject({ ok: true, rules: [DENY] });
  });

  test('two different texts never print the same', () => {
    const texts = ['a\tb', 'a\\tb', 'a\\\\tb', 'a\\\tb', 'a\nb', 'a\\nb', 'a\r\nb', 'ab', 'a\u200bb', 'a\\u{200b}b', 'a\u034fb', 'a\u3164b', 'a\ufe0fb', 'a\u2800b', 'a b', 'a\u00a0b', 'a\u{e0041}b'];
    const shown = texts.map(visibleText);
    expect(new Set(shown).size).toBe(texts.length);
    for (const line of shown) expect(line).toMatch(/^[ -~]+$/);
    expect(['a | b', 'C:\\dir \\| x', 'Größe 😀 見本 שלום'].map(visibleText)).toEqual(['a | b', 'C:\\dir \\| x', 'Größe 😀 見本 שלום']);
    expect(JSON.parse(visibleJson(texts))).toEqual(texts);
    expect(visibleJson(texts)).not.toMatch(UNSEEN);
  });

  test('a value the parser rejects is quoted as text', () => {
    const parsed = parsePolicyFence(renderPolicyPage('owner', [DENY]).replace('| publish | deny |', '| pub\u200blish | deny |'));
    expect(parsed.ok ? '' : parsed.error.message).toBe('unknown verb "pub\\u{200b}lish"');
  });
});

for (const backend of testBackends()) describe(`[${backend}] policy rules with unprintable characters`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  async function withBrain(run: (engine: BrainEngine) => Promise<void>): Promise<void> {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try { await run(engine); } finally { await close(); }
    });
  }
  const send = async (engine: BrainEngine) => (await checkPolicy(engine, { verb: 'send', to: 'new' }, ['owner'])).decision;
  const localCtx = (engine: BrainEngine) => ({ engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } }) as unknown as OperationContext;
  const writePage = async (engine: BrainEngine, rules: PolicyRule[]) => {
    const expected = (await resolvePolicy(engine, 'owner')).page_revision;
    await submitPageMutation(localCtx(engine), { operation: 'put_page', params: { slug: POLICY_SLUGS.owner, source_id: 'default', content: renderPolicyPage('owner', rules), ...(expected ? { expected_revision: expected } : {}) } });
  };
  /** The page and the approval record as a version before this one left them. */
  const approvedEarlier = async (engine: BrainEngine, rules: PolicyRule[]) => {
    await writePage(engine, rules);
    const digest = policyDigest(rules);
    const proof = ownerSessionProof(digest, 'test');
    await withOwnerProof(proof, async () => engine.setConfig('policy.approved.owner', JSON.stringify({ scope: 'owner', digest, revision: (await resolvePolicy(engine, 'owner')).page_revision, rules, change: 'accepted', proof })));
  };

  test('a rule with one is refused by every command, and an accept of the page approves nothing', () => withBrain(async engine => {
    expect((await caught(() => ruleFromArgs('allow', ['send', '--to', 'new', '--note', NOTE])) as { code: string }).code).toBe('invalid_params');
    expect((await printed(() => applyPolicyChange(engine, { scope: 'owner', rules: [RULE], change: 'test', probe: agent }))).error?.code).toBe('invalid_params');
    await writePage(engine, [RULE]);
    const { page_revision } = await resolvePolicy(engine, 'owner');
    const { text, error } = await printed(() => acceptRevision(engine, 'owner', page_revision!, { probe: owner }));
    expect(error?.code).toBe('policy_malformed');
    expect(`${text}${error?.message}`).not.toMatch(UNSEEN);
    expect(await send(engine)).toBe('ask');
    expect((await caught(() => acceptRevision(engine, 'owner', page_revision!, { proof: d => ownerSessionProof(d, 'test') })) as { code: string }).code).toBe('policy_malformed');
  }), 300_000);

  test('a policy approved earlier with one keeps its deny and ask rules, asks for the rest, and says so', () => withBrain(async engine => {
    const plain: PolicyRule = { id: 'call', verb: 'call', decision: 'allow' };
    await approvedEarlier(engine, [plain, RULE, { ...DENY, note: 'x\u0085y\u202e' }]);
    expect(await send(engine)).toBe('ask');
    expect((await checkPolicy(engine, { verb: 'call' }, ['owner'])).decision).toBe('ask');
    expect((await checkPolicy(engine, { verb: 'publish' }, ['owner'])).decision).toBe('deny');
    for (const args of [['show'], ['show', '--check'], ['check', 'send', '--to', 'new'], ['show', '--json']]) {
      const { text } = await printed(() => runPolicy(engine, args));
      expect(text).not.toMatch(UNSEEN);
      if (args.length === 1) { expect(text).toContain('gbrain policy edit'); expect(text).not.toContain('| allow |'); expect(text).toContain('| publish | publish | deny |'); }
    }
    const [check] = await runPolicyValidDoctor({ engine } as never);
    expect(check).toMatchObject({ status: 'warn', fix: { argv: ['gbrain', 'policy', 'edit'], actor: 'user' } });
    expect((await printed(() => applyPolicyChange(engine, { scope: 'owner', rules: [plain, RULE, DENY, { id: 'book', verb: 'book', decision: 'allow' }], change: 'test', probe: owner }))).error?.message).toContain('U+0007');
    await applyPolicyChange(engine, { scope: 'owner', rules: [plain, { ...RULE, note: 'new people' }, DENY], change: 'edited', probe: owner });
    expect([await send(engine), (await resolvePolicy(engine, 'owner')).state]).toEqual(['allow', 'ok']);
  }), 300_000);

  test('so it does after its page was changed', () => withBrain(async engine => {
    await approvedEarlier(engine, [RULE, DENY]);
    await writePage(engine, [DENY]);
    expect([(await resolvePolicy(engine, 'owner')).state, await send(engine)]).toEqual(['changed_outside_gbrain', 'ask']);
  }), 300_000);

  test('every confirmation prints such characters as text, one line for each entry', () => withBrain(async engine => {
    const summary = [`Change: allow send at ${NOTE}\u202e\u200b\u2028`, 'Rules: 1\nRules: 2'];
    const prompt = await printed(() => confirmOnTerminal({ argv: ['gbrain'], digest: 'a'.repeat(64), summary, probe: owner }));
    expect(prompt.text).toBe('  Change: allow send at new\\u{7}people\\u{202e}\\u{200b}\\u{2028}\n  Rules: 1\\nRules: 2\n');
    const request = await createApprovalRequest(engine, { brain: null, op: 'policy_reserve', principal: 'agent', params_digest: 'x', request_id: null, effect: { verb: 'spend', amount: { amount: 900, currency: 'USD' }, merchant: 'grocer\u0007example' } });
    const action = await printed(() => approveAction(engine, request.id, { probe: owner }));
    expect([action.error, UNSEEN.test(action.text), action.text.includes('spend 900 USD at grocer\\u{7}example')]).toEqual([null, false, true]);
  }), 300_000);

  test('until the owner approves again, its weekly limits still count', () => withBrain(async engine => {
    await approvedEarlier(engine, [{ id: 'weekly', verb: 'spend', decision: 'allow', merchant: 'grocer-example', limit: { amount: 100, currency: 'USD' }, window: 'week', approval: 'none' }, { ...DENY, note: NOTE }]);
    await printed(() => setEnforcement(engine, 'enforced', { probe: owner }));
    const spend = (amount: number) => ({ verb: 'spend' as const, amount: { amount, currency: 'USD' }, merchant: 'grocer-example', summary: 'Groceries' });
    const ctx = localCtx(engine);
    expect((await policyReserve(ctx, spend(80)))).toMatchObject({ decision: 'ask', budgets: [{ rule_id: 'weekly', left: 100 }], reservation: { amount: '80 USD' } });
    expect((await caught(() => policyReserve(ctx, spend(30))) as { code: string }).code).toBe('policy_budget_exhausted');
  }), 300_000);

  test('a change that puts the held rules in force again lists every rule at the prompt', () => withBrain(async engine => {
    const held: PolicyRule = { id: 'send-new', verb: 'send', decision: 'allow', when: 'new' };
    const bad: PolicyRule = { ...DENY, note: NOTE };
    for (const change of [
      () => applyPolicyChange(engine, { scope: 'owner', rules: [held, DENY], change: 'deny publish (rule publish)', probe: owner }),
      () => applyPolicyChange(engine, { scope: 'owner', ...layerPreset(findPreset('ask-all')!, { rules: [held], preset: undefined }), narrowingOnly: true, change: 'set to the ask-all preset', probe: owner }),
    ]) {
      await approvedEarlier(engine, [held, bad]);
      expect(await send(engine)).toBe('ask');
      const { text, error } = await printed(change);
      expect([error, await send(engine)]).toEqual([null, 'allow']);
      expect(text).toContain('Approving puts all of these rules in force again:');
      expect(text).toContain('| send-new | send | allow | new |');
    }
    const usual = await printed(() => applyPolicyChange(engine, { scope: 'owner', rules: [held, DENY], change: 'test', probe: owner }));
    expect(usual.text).not.toContain('| send-new | send | allow | new |');
  }), 300_000);

  test('a preset over it names the command that repairs it, and the pack does not announce the held rules', () => withBrain(async engine => {
    const rules: PolicyRule[] = [{ id: 'send-a', verb: 'send', decision: 'allow', merchant: NOTE }];
    await approvedEarlier(engine, rules);
    const setup = await policySetup(engine, { harness: 'openclaw', preset: 'ask-all', gbrainBin: null, openclawPlugin: () => 100_000, home, probe: owner });
    expect(setup.steps[0]).toMatchObject({ step: 'policy', state: 'pending', next: ['gbrain', 'policy', 'edit'] });
    const pack = JSON.stringify(await policyStateForPack(engine, false));
    expect(pack).toContain('unprintable character');
    expect(pack).not.toContain('Your agent policy changed');
  }), 300_000);

  test('a merchant on two lines prints on one', () => withBrain(async engine => {
    await printed(() => applyPolicyChange(engine, { scope: 'owner', rules: [{ ...DENY, merchant: 'Acme\nTools' }], change: 'deny publish at Acme\nTools', probe: owner }));
    expect((await printed(() => runPolicy(engine, ['show']))).text).toMatch(/: deny publish at Acme\\nTools$/m);
  }), 300_000);
});
