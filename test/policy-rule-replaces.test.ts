/**
 * #13485: `gbrain policy allow|ask|deny` picked the rule to replace by an id made from the command's words. A lower limit
 * was added beside the higher one, which stayed in force, and a rule for `Acme` removed the deny rule for `Acme+`.
 *
 * Protects: a new rule takes the place of the one it restates and of no other, the command names what it replaced and
 * what still answers, and a policy that already holds two limits is reported. The real command and the real check on
 * PGLite, and on Postgres when DATABASE_URL is set; the owner approves every change. Made-up merchants only.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPolicy } from '../src/commands/policy.ts';
import { runPolicyValidDoctor } from '../src/commands/doctor/checks/policy-valid.ts';
import type { AgentVerb, RecipientClass } from '../src/core/agent-verbs.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { ownerSessionProof, withOwnerProof, type TerminalProbe } from '../src/core/policy/authority.ts';
import { checkPolicy } from '../src/core/policy/check.ts';
import { policyDigest, type PolicyRule } from '../src/core/policy/fence.ts';
import { acceptRevision, applyPolicyChange, resolvePolicy } from '../src/core/policy/store.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

/** Runs `fn` and returns what it printed on both streams. */
async function printed(fn: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const line = (...a: unknown[]) => { lines.push(a.join(' ')); };
  const spies = [spyOn(console, 'log').mockImplementation(line), spyOn(console, 'error').mockImplementation(line),
    spyOn(process.stderr, 'write').mockImplementation(((text: string) => { line(text); return true; }) as never)];
  try { await fn(); } finally { for (const spy of spies) spy.mockRestore(); }
  return lines.join('\n');
}
const usd = (amount: number) => ['--amount', String(amount), '--currency', 'USD'];
let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'gbrain-policy-replaces-')); _resetCliExitVerdictForTests(); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); _resetCliExitVerdictForTests(); process.exitCode = 0; });

for (const backend of testBackends()) describe(`[${backend}] a new policy rule replaces the one it restates`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  interface Brain {
    engine: BrainEngine;
    /** One `gbrain policy ...` command the owner runs and confirms; returns everything it printed, the prompt included. */
    policy(...args: string[]): Promise<string>;
    /** The same command run by an agent, which only saves a pending revision; the owner then accepts it. */
    byAgent(...args: string[]): Promise<{ said: string; prompt: string }>;
    rules(): Promise<string[]>;
    check(verb: AgentVerb, amount?: number, merchant?: string, to?: RecipientClass): Promise<string>;
  }
  async function withBrain(run: (b: Brain) => Promise<void>): Promise<void> {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        await run({
          engine,
          policy: (...args) => printed(() => runPolicy(engine, args, owner)),
          async byAgent(...args) {
            const said = await printed(() => withEnv({ CLAUDECODE: '1' }, () => runPolicy(engine, args)));
            return { said, prompt: await printed(async () => { await acceptRevision(engine, 'owner', (await resolvePolicy(engine, 'owner')).page_revision!, { probe: owner }); }) };
          },
          rules: async () => (await resolvePolicy(engine, 'owner')).rules.map(r => `${r.decision} ${r.merchant ?? r.when ?? '*'} ${r.limit?.amount ?? '-'}${r.approval ? ' unasked' : ''}`),
          async check(verb, amount, merchant, to) {
            const a = await checkPolicy(engine, { verb, ...(amount ? { amount: { amount, currency: 'USD' } } : {}), ...(merchant ? { merchant } : {}), ...(to ? { to } : {}) }, ['owner']);
            return a.decision === 'allow' && !a.requires_approval ? 'allow unasked' : a.decision;
          },
        });
      } finally { await close(); }
    });
  }
  const owner: TerminalProbe = { env: {}, stdinIsTTY: true, stderrIsTTY: true, readAnswer: async p => /Type ([0-9a-f]{8})/.exec(p)?.[1] ?? null };

  test('a lower limit ends the higher one, and the owner reads what it replaced', () => withBrain(async b => {
    await b.policy('allow', 'spend', ...usd(60), '--no-approval');
    expect(await b.check('spend', 40)).toBe('allow unasked');
    const lowered = await b.policy('allow', 'spend', ...usd(10), '--no-approval');
    expect(await b.check('spend', 40)).toBe('ask');
    expect(await b.check('spend', 9)).toBe('allow unasked');
    expect(lowered).toContain('Rule in force: allow spend up to 10 USD without asking each time (rule spend-upto-10usd), in place of allow spend up to 60 USD without asking each time (rule spend-upto-60usd)');
    expect(lowered).toContain('Change: allow spend up to 10 USD without asking each time (rule spend-upto-10usd), in place of');
    const byAgent = await b.byAgent('allow', 'spend', ...usd(5), '--id', 'small');
    expect(byAgent.said).toContain('in place of allow spend up to 10 USD without asking each time (rule spend-upto-10usd)');
    expect(byAgent.prompt).toContain('No longer in the policy: allow spend up to 10 USD without asking each time (rule spend-upto-10usd)');
    expect(await b.rules()).toEqual(['allow * 5']);
  }), 300_000);

  test('a lower weekly budget replaces the higher one', () => withBrain(async b => {
    await b.policy('allow', 'spend', '--merchant', 'Grocer Example', ...usd(150), '--window', 'week');
    await b.policy('allow', 'spend', '--merchant', 'grocer example', ...usd(50), '--window', 'week');
    expect(await b.rules()).toEqual(['allow grocer example 50']);
  }), 300_000);

  test('a limit replaces the unlimited allow it caps', () => withBrain(async b => {
    await b.policy('allow', 'spend', '--no-approval');
    await b.policy('allow', 'spend', ...usd(10), '--no-approval');
    expect(await b.check('spend', 500)).toBe('ask');
  }), 300_000);

  test('a deny for one merchant survives a rule for another whose name makes the same id', () => withBrain(async b => {
    await b.policy('allow', 'spend', ...usd(100));
    for (const [decision, merchant] of [['deny', 'Acme+'], ['deny', 'Пример'], ['deny', '見本商店'], ['allow', 'Acme'], ['ask', 'Образец'], ['allow', '例の店']] as const) await b.policy(decision, 'spend', '--merchant', merchant);
    for (const merchant of ['Acme+', 'Пример', '見本商店']) expect([merchant, await b.check('spend', 40, merchant)]).toEqual([merchant, 'deny']);
    expect(await b.check('spend', 40, 'Acme')).toBe('allow');
    expect(await b.check('spend', 40, 'Образец')).toBe('ask');
    const again = await b.policy('allow', 'spend', '--merchant', 'Acme');
    expect(again).toContain('No change: that rule is already in force.');
  }), 300_000);

  test('a deny for the whole verb survives a rule for a merchant with no Latin letters', () => withBrain(async b => {
    await b.policy('deny', 'spend');
    await b.policy('allow', 'spend', '--merchant', '見本商店');
    expect(await b.check('spend', 40, 'grocer-example')).toBe('deny');
    expect(await b.check('spend', 40, '見本商店')).toBe('allow');
  }), 300_000);

  test('a plain allow after the default preset is in force', () => withBrain(async b => {
    await b.policy('init');
    expect(await b.check('publish')).toBe('ask');
    const said = await b.policy('allow', 'publish');
    expect([await b.check('publish'), await b.check('book')]).toEqual(['allow unasked', 'ask']);
    expect(said).toContain('in place of ask publish (rule publish-ask)');
  }), 300_000);

  test('a small amount without asking stays beside a larger one that asks, in either order', () => withBrain(async b => {
    await b.policy('allow', 'spend', ...usd(60));
    const small = await b.policy('allow', 'spend', ...usd(10), '--no-approval');
    expect([await b.check('spend', 9), await b.check('spend', 40), await b.check('spend', 70)]).toEqual(['allow unasked', 'allow', 'ask']);
    expect(small).toContain('More than 10 USD is still allowed by: allow spend up to 60 USD (rule spend-upto-60usd)');
    await b.policy('allow', 'spend', ...usd(50));
    expect(await b.rules()).toEqual(['allow * 10 unasked', 'allow * 50']);
    await b.policy('allow', 'spend', '--amount', '30', '--currency', 'EUR');
    expect(await b.rules()).toHaveLength(3);
  }), 300_000);

  test('an allow below a wider deny keeps the deny and does not claim to be in force', () => withBrain(async b => {
    await b.policy('deny', 'spend', ...usd(100));
    const said = await b.policy('allow', 'spend', ...usd(60));
    expect(said).toContain('Rule saved, but it changes no answer yet: allow spend up to 60 USD');
    expect(said).toContain('Stricter, and still answering first where it applies: deny spend up to 100 USD (rule spend-upto-100usd)');
    expect([await b.check('spend', 40), await b.check('spend', 80)]).toEqual(['deny', 'deny']);
    expect(await b.policy('allow', 'spend', ...usd(60))).toContain('already saved');
  }), 300_000);

  test('a rule never takes the id of a rule that stays', () => withBrain(async b => {
    await b.policy('deny', 'spend', '--merchant', 'A+');
    await b.policy('allow', 'spend', '--merchant', 'a-19d29292', '--no-approval');
    await b.policy('allow', 'spend', '--merchant', 'A');
    const served = await resolvePolicy(b.engine, 'owner');
    expect([served.state, new Set(served.rules.map(r => r.id)).size]).toEqual(['ok', 3]);
    expect([await b.check('spend', 20, 'A+'), await b.check('spend', 20, 'a-19d29292'), await b.check('spend', 20, 'A')]).toEqual(['deny', 'allow unasked', 'allow']);
    const twice: PolicyRule = { id: 'same', verb: 'book', decision: 'allow' };
    await expect(applyPolicyChange(b.engine, { scope: 'owner', rules: [twice, twice], change: 'two of one id', probe: owner })).rejects.toMatchObject({ code: 'invalid_params' });
    expect((await resolvePolicy(b.engine, 'owner')).page_revision).toBe(served.page_revision);
  }), 300_000);

  test('a rule for one kind of recipient and a rule for everyone keep to their own', () => withBrain(async b => {
    await b.policy('allow', 'spend', ...usd(5));
    await b.policy('allow', 'spend', '--to', 'new', ...usd(60));
    await b.policy('allow', 'spend', ...usd(100), '--no-approval');
    expect([await b.check('spend', 9, undefined, 'new'), await b.check('spend', 9, undefined, 'known')]).toEqual(['allow', 'allow unasked']);
    await b.policy('allow', 'spend', '--to', 'known', ...usd(60), '--no-approval');
    const lowered = await b.policy('allow', 'spend', '--to', 'known', ...usd(10));
    expect(await b.check('spend', 9, undefined, 'known')).toBe('allow');
    expect(lowered).toContain('More than 10 USD is still allowed by: allow spend up to 100 USD without asking each time (rule spend-upto-100usd)');
  }), 300_000);

  test('a lowered merchant limit names the general rule above it, also in a policy with many merchants', () => withBrain(async b => {
    const many: PolicyRule[] = Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, verb: 'spend', decision: 'allow', merchant: `Example${i}`, limit: { amount: 100 + i, currency: 'USD' }, approval: 'none' }));
    await applyPolicyChange(b.engine, { scope: 'owner', change: 'many', probe: owner, rules: [{ id: 'all', verb: 'spend', decision: 'allow', limit: { amount: 60, currency: 'USD' }, approval: 'none' },
      { id: 'vendor', verb: 'spend', decision: 'allow', merchant: 'Vendor', limit: { amount: 50, currency: 'USD' }, approval: 'none' }, ...many] });
    const said = await b.policy('allow', 'spend', '--merchant', 'Vendor', ...usd(10), '--no-approval');
    expect(said).toContain('More than 10 USD is still allowed by: allow spend up to 60 USD without asking each time (rule all)');
  }), 300_000);

  test('a new deny or lower limit names every looser rule that still answers, for a recipient or a merchant', () => withBrain(async b => {
    await b.policy('allow', 'send', '--to', 'known');
    expect(await b.policy('deny', 'send')).toContain('Looser, and still answering first where it applies: allow send to known (rule send-known).');
    expect([await b.check('send', undefined, undefined, 'known'), await b.check('send', undefined, undefined, 'new')]).toEqual(['allow unasked', 'deny']);
    await b.policy('allow', 'spend', '--merchant', 'Acme', '--no-approval');
    const acme = 'allow spend at Acme without asking each time (rule spend-acme)';
    expect(await b.policy('deny', 'spend')).toContain(`Looser, and still answering first where it applies: ${acme}.`);
    expect(await b.policy('allow', 'spend', ...usd(10), '--no-approval')).toContain(`More than 10 USD is still allowed by: ${acme}.`);
    expect(await b.check('spend', 5000, 'Acme')).toBe('allow unasked');
  }), 300_000);

  test('an allow that ends a deny names the looser recipient rule the deny held back', () => withBrain(async b => {
    await b.policy('allow', 'spend', '--to', 'new', '--no-approval');
    await b.policy('deny', 'spend', ...usd(40));
    expect(await b.check('spend', 5, undefined, 'new')).toBe('deny');
    const raised = await b.policy('allow', 'spend', ...usd(100));
    expect(raised).toContain('in place of deny spend up to 40 USD');
    expect(raised).toContain('Looser, and still answering first where it applies: allow spend to new without asking each time (rule spend-new).');
    expect(await b.check('spend', 5, undefined, 'new')).toBe('allow unasked');
  }), 300_000);

  test('more rules than fit one line are counted', () => withBrain(async b => {
    const rules: PolicyRule[] = Array.from({ length: 7 }, (_, i) => ({ id: `m${i}`, verb: 'send', decision: 'allow', merchant: `Example${i}` }));
    await applyPolicyChange(b.engine, { scope: 'owner', change: 'many', probe: owner, rules });
    expect(await b.policy('deny', 'send')).toMatch(/Example0 .*Example4 .*; and 2 more \(gbrain policy show\)\./);
  }), 300_000);

  test('a budget and a limit per action: the reply says what goes on when the budget is used up', () => withBrain(async b => {
    await b.policy('allow', 'spend', ...usd(40), '--no-approval');
    expect(await b.policy('allow', 'spend', ...usd(150), '--window', 'week', '--no-approval')).toContain('When this budget is used up, still allowed by: allow spend up to 40 USD without asking each time (rule spend-upto-40usd).');
    await b.policy('allow', 'book', ...usd(150), '--window', 'week', '--no-approval');
    expect(await b.policy('allow', 'book', ...usd(40), '--no-approval')).toContain('The new rule also allows what goes over this limit: allow book up to 150 USD per week without asking each time (rule book-upto-150usd-per-week).');
  }), 300_000);

  test('a wider allow names each merchant or recipient limit it goes past, and a budget does not name itself', () => withBrain(async b => {
    await b.policy('allow', 'spend', '--merchant', 'Acme', ...usd(10), '--no-approval');
    expect(await b.policy('allow', 'spend', '--merchant', 'Grocer', ...usd(50), '--window', 'week', '--no-approval')).not.toContain('used up');
    await b.policy('allow', 'spend', '--to', 'new', ...usd(20), '--no-approval');
    expect(await b.check('spend', 45, 'Acme')).toBe('ask');
    const said = await b.policy('allow', 'spend', ...usd(60), '--no-approval');
    expect(said).toContain('The new rule also allows what goes over this limit: ');
    for (const rule of ['at Acme up to 10 USD', 'at Grocer up to 50 USD per week', 'to new up to 20 USD']) expect(said).toContain(`allow spend ${rule} without asking each time`);
    expect(await b.check('spend', 45, 'Acme')).toBe('allow unasked');
    expect(await b.policy('allow', 'spend', '--merchant', 'Other', ...usd(200), '--no-approval')).not.toContain('(rule spend-upto-60usd)');
  }), 300_000);

  test('a looser rule for everyone never goes ahead of a stricter one for a recipient or a budget', () => withBrain(async b => {
    await b.policy('allow', 'spend', ...usd(100));
    await b.policy('allow', 'spend', '--to', 'new', ...usd(60));
    await b.policy('allow', 'spend', ...usd(50), '--no-approval');
    expect([await b.check('spend', 25, undefined, 'new'), await b.check('spend', 25, undefined, 'known')]).toEqual(['allow', 'allow unasked']);
    // The order an earlier version or an edit can leave: the wider rule first.
    const saved: PolicyRule[] = [{ id: 'all', verb: 'spend', decision: 'allow', limit: { amount: 100, currency: 'USD' } }, { id: 'new', verb: 'spend', decision: 'allow', when: 'new', limit: { amount: 60, currency: 'USD' } }];
    await applyPolicyChange(b.engine, { scope: 'owner', change: 'saved order', probe: owner, rules: saved });
    const said = await b.policy('allow', 'spend', ...usd(50), '--no-approval');
    expect(await b.check('spend', 25, undefined, 'new')).toBe('allow');
    expect(said).toContain('Stricter, and still answering first where it applies: allow spend up to 100 USD (rule all).');
    await applyPolicyChange(b.engine, { scope: 'owner', change: 'budgets', probe: owner, rules: [{ ...saved[0]!, window: 'month' }, { id: 'week', verb: 'spend', decision: 'allow', limit: { amount: 50, currency: 'USD' }, window: 'week' }] });
    await b.policy('allow', 'spend', ...usd(75), '--no-approval');
    expect(await b.rules()).toEqual(['allow * 100', 'allow * 50', 'allow * 75 unasked']);
  }), 300_000);

  test('a merchant limit and a recipient rule, either way round, and a budget behind another rule are named when passed', () => withBrain(async b => {
    await b.policy('allow', 'spend', '--merchant', 'Acme', ...usd(10), '--no-approval');
    expect(await b.policy('allow', 'spend', '--to', 'new', ...usd(100), '--no-approval')).toContain('The new rule also allows what goes over this limit: allow spend at Acme up to 10 USD without asking each time (rule spend-acme-upto-10usd).');
    await applyPolicyChange(b.engine, { scope: 'owner', change: 'recipient', probe: owner, rules: [{ id: 'new', verb: 'spend', decision: 'allow', when: 'new', limit: { amount: 10, currency: 'USD' }, approval: 'none' }] });
    expect(await b.policy('allow', 'spend', '--merchant', 'Acme', ...usd(100), '--no-approval')).toContain('The new rule also allows what goes over this limit: allow spend to new up to 10 USD without asking each time (rule new).');
    await applyPolicyChange(b.engine, { scope: 'owner', change: 'budget behind', probe: owner, rules: [{ id: 'asked', verb: 'spend', decision: 'allow', limit: { amount: 50, currency: 'USD' } }, { id: 'week', verb: 'spend', decision: 'allow', limit: { amount: 50, currency: 'USD' }, window: 'week', approval: 'none' }] });
    expect(await b.policy('allow', 'spend', ...usd(50), '--no-approval')).toContain('The new rule also allows what goes over this limit: allow spend up to 50 USD per week without asking each time (rule week).');
    await applyPolicyChange(b.engine, { scope: 'owner', change: 'deny', probe: owner, rules: [{ id: 'acme', verb: 'spend', decision: 'allow', merchant: 'Acme', limit: { amount: 10, currency: 'USD' }, approval: 'none' }, { id: 'all', verb: 'spend', decision: 'deny', limit: { amount: 100, currency: 'USD' } }] });
    expect(await b.policy('ask', 'spend', ...usd(100))).not.toContain('also allows');
  }), 300_000);

  test('a policy that already holds two limits keeps both, is reported, and one command repairs it', () => withBrain(async b => {
    const both: PolicyRule[] = [{ id: 'spend-upto-60usd', verb: 'spend', decision: 'allow', limit: { amount: 60, currency: 'USD' }, approval: 'none' },
      { id: 'spend-upto-10usd', verb: 'spend', decision: 'allow', limit: { amount: 10, currency: 'USD' }, approval: 'none' }];
    await applyPolicyChange(b.engine, { scope: 'owner', rules: both, change: 'two limits', probe: owner });
    expect(await b.check('spend', 40)).toBe('allow unasked');
    const doctor = async () => (await runPolicyValidDoctor({ engine: b.engine } as never))[0]!;
    expect(await doctor()).toMatchObject({ status: 'warn', message: expect.stringContaining('a limit you lowered may not be in force'), fix: { argv: ['gbrain', 'policy', 'show'] } });
    expect(await b.policy('show')).toContain('allow spend up to 60 USD without asking each time (rule spend-upto-60usd) still answers although');
    await b.policy('allow', 'spend', ...usd(10), '--no-approval');
    expect(await b.rules()).toEqual(['allow * 10 unasked']);
    expect(await b.check('spend', 40)).toBe('ask');
    expect((await doctor()).status).toBe('ok');
    expect(await b.policy('show')).not.toContain('still answers although');
  }), 300_000);

  test('a policy whose approval no longer verifies is not rewritten without its rules', () => withBrain(async b => {
    await b.policy('deny', 'send', '--to', 'new');
    const before = await resolvePolicy(b.engine, 'owner');
    await withOwnerProof(ownerSessionProof('x', 'test'), () => b.engine.setConfig('policy.approved.owner', JSON.stringify({ ...before.approval, digest: 'older-form' })));
    const page = (await resolvePolicy(b.engine, 'owner')).page_revision;
    expect(await printed(() => runPolicy(b.engine, ['allow', 'spend', ...usd(10)], owner))).toContain('policy_upgrade_reapproval');
    expect(currentExitCode()).toBe(3);
    expect((await resolvePolicy(b.engine, 'owner')).page_revision).toBe(page);
  }), 300_000);

  test('a change an agent saves names the replaced and remaining rules in visible text', () => withBrain(async b => {
    const unseen = /[^\P{Cc}\n]|\p{Cf}/u;
    await b.policy('allow', 'spend', '--merchant', 'Acme\u200bCo\nLtd', '--no-approval');
    const { said } = await b.byAgent('deny', 'spend');
    expect(said).not.toMatch(unseen);
    expect(said).toContain('allow spend at Acme\\u{200b}Co\\nLtd without asking');

    const old: PolicyRule[] = [{ id: 'spend-old', verb: 'spend', decision: 'deny', merchant: 'Acme\u0007\u202eCorp' }];
    const { approval } = await resolvePolicy(b.engine, 'owner');
    const proof = ownerSessionProof(policyDigest(old), 'test');
    await withOwnerProof(proof, () => b.engine.setConfig('policy.approved.owner', JSON.stringify({ ...approval, digest: policyDigest(old), rules: old, proof })));
    const replaced = (await b.byAgent('deny', 'spend', '--merchant', 'AcmeCorp', '--id', 'spend-old')).said;
    expect(replaced).not.toMatch(unseen);
    expect(replaced).toContain('in place of deny spend at Acme\\u{7}\\u{202e}Corp (rule spend-old)');
  }), 300_000);
});
