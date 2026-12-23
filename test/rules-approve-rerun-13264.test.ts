/**
 * #13264: `gbrain rules approve <id>@<revision>` run again after the first run stopped part-way finishes the correction.
 * The fact the first run replaced was replaced by this same correction, so it is not somebody else's change (#11811).
 * PGLite, plus Postgres when DATABASE_URL is set. The stops use the module's fault hooks. Synthetic names only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { readApproval } from '../src/core/rules/confirm.ts';
import { __correctFaults, approveRule, correctStatus, localRulesCtx, runCorrect } from '../src/core/rules/correct.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

interface Approval { approved: boolean; confirmed?: boolean; receipt?: { state?: string; error?: { code?: string }; effect?: { rule?: string; fact?: string; new_fact_id?: string } } }

for (const backend of testBackends()) describe(`rules approve run again after a stop (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let home: string;
  const inHome = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: home }, run);
  const agent = () => ({ ...localRulesCtx(engine, 'default'), remote: true, auth: { token: 'agent-token', clientId: 'notes-agent',
    principal: { kind: 'oauth_client' as const, id: 'notes-agent' }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] } });
  const clearFaults = () => { __correctFaults.before = undefined; __correctFaults.after = undefined; };
  const approve = (ref: string) => approveRule(engine, ref, { sourceId: 'default',
    proof: digest => ({ method: 'terminal', digest, at: new Date().toISOString(), by: 'owner' }) }) as unknown as Promise<Approval>;
  const remember = async (fact: string, replaces?: string) => String(((await handleToolCall(engine, 'remember',
    { entity: 'people/alice-example', fact, provenance: 'note', ...(replaces ? { replaces } : {}) })) as { id: number | string }).id);
  const status = async (ruleId: string) => (await engine.readPageSnapshot(`rules/${ruleId}`, { sourceId: 'default' }))?.page.frontmatter?.status;
  const live = async (fact: string) => (await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 AND expired_at IS NULL', [fact])).map(r => String(r.id));

  async function propose(wrong: string, right: string | null) {
    const wrongId = await remember(wrong);
    const p = await runCorrect(agent() as never, { rule: `Rule: ${right ?? `not ${wrong}`}`, fact_id: wrongId, ...(right ? { corrected_fact: right } : {}), provenance: 'correction' }) as
      { receipt_id: string; rule_id: string; revision: string; state: string };
    expect(p.state).toBe('proposed');
    return { ref: `${p.rule_id}@${p.revision}`, ruleId: p.rule_id, receiptId: p.receipt_id, wrongId };
  }
  async function stopped(ref: string, faults: Partial<typeof __correctFaults>): Promise<Approval> {
    Object.assign(__correctFaults, faults);
    try { return await approve(ref); } finally { clearFaults(); }
  }
  async function finished(p: { ruleId: string; wrongId: string; receiptId: string }, right: string, again: Approval) {
    expect(again).toMatchObject({ approved: true, confirmed: true, receipt: { state: 'committed', effect: { rule: 'active', fact: 'replaced' } } });
    expect(await status(p.ruleId)).toBe('active');
    expect(await live(right)).toEqual([String(again.receipt!.effect!.new_fact_id)]);
    const [old] = await engine.executeRaw<{ superseded_by: number | null }>('SELECT superseded_by FROM facts WHERE id=$1', [Number(p.wrongId)]);
    expect(String(old!.superseded_by)).toBe(String(again.receipt!.effect!.new_fact_id));
    expect(await readApproval(engine, p.receiptId)).toBeNull();
  }

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-approve-rerun-'));
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? process.env.DATABASE_URL! : undefined));
    await engine.setConfig('sync.write_through', 'false');
    await engine.executeRaw("INSERT INTO oauth_clients(client_id, client_name, scope, source_id) VALUES ('notes-agent', 'Notes Agent', 'read write', 'default')");
    await inHome(() => handleToolCall(engine, 'put_page', { slug: 'people/alice-example', content: '---\ntitle: Alice Example\ntype: person\n---\nAlice.\n' }));
  }, 120_000);
  afterEach(clearFaults);
  afterAll(async () => { clearFaults(); await close(); rmSync(home, { recursive: true, force: true }); });

  test('stopped after the fact change, before the rule was made active', () => inHome(async () => {
    const p = await propose('Alice Example lives in Porto.', 'Alice Example lives in Lisbon.');
    const first = await stopped(p.ref, { before: step => { if (step === 'activate') throw new Error('stopped before activation'); } });
    expect(first).toMatchObject({ approved: false, receipt: { state: 'partial', effect: { rule: 'proposed', fact: 'replaced' } } });
    const again = await approve(p.ref);
    await finished(p, 'Alice Example lives in Lisbon.', again);
    expect(again.receipt!.effect!.new_fact_id).toBe(first.receipt!.effect!.new_fact_id!);
  }), 60_000);

  test('stopped after the fact change, before the receipt recorded it', () => inHome(async () => {
    const p = await propose('Alice Example drives to work.', 'Alice Example cycles to work.');
    const first = await stopped(p.ref, { after: step => { if (step === 'fact') throw new Error('stopped after the fact write'); } });
    expect(first).toMatchObject({ approved: false, receipt: { state: 'partial' } });
    await finished(p, 'Alice Example cycles to work.', await approve(p.ref));
  }), 60_000);

  test('the fact write was pending when the first run returned and has committed since', () => inHome(async () => {
    const p = await propose('Alice Example starts at eight.', 'Alice Example starts at nine.');
    const first = await stopped(p.ref, { after: step => { if (step === 'fact') throw new OperationError('write_pending', 'The write is accepted and is still pending.'); } });
    expect(first).toMatchObject({ approved: false, receipt: { state: 'pending' } });
    await finished(p, 'Alice Example starts at nine.', await approve(p.ref));
  }), 60_000);

  test('stopped twice at different steps', () => inHome(async () => {
    const p = await propose('Alice Example drinks coffee.', 'Alice Example drinks tea.');
    await stopped(p.ref, { after: step => { if (step === 'fact') throw new Error('stopped after the fact write'); } });
    await stopped(p.ref, { before: step => { if (step === 'activate') throw new Error('stopped before activation'); } });
    await finished(p, 'Alice Example drinks tea.', await approve(p.ref));
  }), 60_000);

  test('a withdrawal stopped after the fact was withdrawn', () => inHome(async () => {
    const p = await propose('Alice Example is on leave.', null);
    await stopped(p.ref, { before: step => { if (step === 'activate') throw new Error('stopped before activation'); } });
    expect(await approve(p.ref)).toMatchObject({ approved: true, confirmed: true, receipt: { state: 'committed', effect: { rule: 'active', fact: 'withdrawn' } } });
    expect(await status(p.ruleId)).toBe('active');
  }), 60_000);

  test('a fact somebody else replaced between the two runs is still refused, and the rule stays proposed', () => inHome(async () => {
    const p = await propose('Alice Example leads Platform.', 'Alice Example leads Security.');
    await stopped(p.ref, { before: step => { if (step === 'fact') throw new Error('stopped before the fact write'); } });
    const other = await remember('Alice Example leads Research.', p.wrongId);
    await expect(approve(p.ref)).rejects.toThrow(new RegExp(`target_superseded.*#${other}`));
    expect(await status(p.ruleId)).toBe('proposed');
    expect(await live('Alice Example leads Security.')).toEqual([]);
  }), 60_000);

  const beforeActivation = { before: (step: string) => { if (step === 'activate') throw new Error('stopped before activation'); } };

  test('a fact change the first run did not make is never reported as made', () => inHome(async () => {
    const p = await propose('Alice Example sings alto.', 'Alice Example sings tenor.');
    await stopped(p.ref, beforeActivation);
    expect(await readApproval(engine, p.receiptId)).not.toBeNull();
    const otherId = await remember('Alice Example plays the cello.');
    const key = `correct.receipt.${p.receiptId}`;
    const stored = JSON.parse((await engine.getConfig(key))!);
    stored.fact = { ...stored.fact, id: otherId, text: 'Alice Example plays the viola.' };
    await engine.setConfig(key, JSON.stringify(stored));
    const again = await approve(p.ref);
    expect(again).toMatchObject({ approved: false, receipt: { effect: { rule: 'proposed', fact: 'unchanged' } } });
    expect(await status(p.ruleId)).toBe('proposed');
    expect(await live('Alice Example plays the cello.')).toEqual([otherId]);
  }), 60_000);

  test('a proposal that gained a fact change after the first run has that change made, not skipped', () => inHome(async () => {
    const p = await runCorrect(agent() as never, { rule: 'Rule: ask Alice Example about her season', provenance: 'correction' }) as { receipt_id: string; rule_id: string; revision: string };
    const ref = `${p.rule_id}@${p.revision}`;
    await stopped(ref, beforeActivation);
    const wrongId = await remember('Alice Example likes winter.');
    const key = `correct.receipt.${p.receipt_id}`;
    const stored = JSON.parse((await engine.getConfig(key))!);
    stored.fact = { action: 'replace', id: wrongId, text: 'Alice Example likes summer.', entity: 'people/alice-example', provenance: 'correction' };
    await engine.setConfig(key, JSON.stringify(stored));
    await finished({ ruleId: p.rule_id, receiptId: p.receipt_id, wrongId }, 'Alice Example likes summer.', await approve(ref));
    expect(await live('Alice Example likes winter.')).toEqual([]);
  }), 60_000);

  test('the replacement was itself replaced or withdrawn between the two runs: the rule is not made active', () => inHome(async () => {
    const replaced = await propose('Alice Example lives in Rome.', 'Alice Example lives in Milan.');
    const mine = (await stopped(replaced.ref, beforeActivation)).receipt!.effect!.new_fact_id!;
    const newer = await remember('Alice Example lives in Turin.', String(mine));
    await expect(approve(replaced.ref)).rejects.toThrow(new RegExp(`target_superseded.*#${newer}`));
    expect(await status(replaced.ruleId)).toBe('proposed');

    const withdrawn = await propose('Alice Example owns a boat.', 'Alice Example owns a canoe.');
    const gone = (await stopped(withdrawn.ref, beforeActivation)).receipt!.effect!.new_fact_id!;
    await handleToolCall(engine, 'forget', { id: String(gone), reason: 'sold' });
    await expect(approve(withdrawn.ref)).rejects.toThrow(/target_superseded/);
    expect(await status(withdrawn.ruleId)).toBe('proposed');
  }), 60_000);

  test('the replacement was purged between the two runs: the rule is not made active', () => inHome(async () => {
    for (const again of ['approve', 'read'] as const) {
      const p = await propose(`Alice Example owns a red kite (${again}).`, `Alice Example owns a blue kite (${again}).`);
      const mine = (await stopped(p.ref, beforeActivation)).receipt!.effect!.new_fact_id!;
      await engine.executeRaw('DELETE FROM facts WHERE id=$1', [Number(mine)]);
      const out = again === 'approve' ? (await approve(p.ref)).receipt : await correctStatus(agent() as never, p.receiptId);
      expect(out).toMatchObject({ state: 'conflicted', error: { code: 'target_superseded' }, effect: { rule: 'proposed' } });
      expect(await status(p.ruleId)).toBe('proposed');
    }
  }), 60_000);

  test('reading the correction afterwards does not make that rule active either', () => inHome(async () => {
    const p = await propose('Alice Example reports to Dana.', 'Alice Example reports to Erin.');
    const mine = (await stopped(p.ref, beforeActivation)).receipt!.effect!.new_fact_id!;
    await remember('Alice Example reports to Farid.', String(mine));
    expect(await correctStatus(agent() as never, p.receiptId)).toMatchObject({ state: 'conflicted', error: { code: 'target_superseded' } });
    expect(await status(p.ruleId)).toBe('proposed');
  }), 60_000);

  test('an agent\'s receipt that only claims the fact change is its own is still refused', () => inHome(async () => {
    const p = await propose('Alice Example works in Austin.', 'Alice Example works in Chicago.');
    const other = await remember('Alice Example works in Boston.', p.wrongId);
    const key = `correct.receipt.${p.receiptId}`;
    const stored = JSON.parse((await engine.getConfig(key))!);
    stored.steps.fact = { state: 'committed', request_id: `${p.receiptId}.fact`, fact_id: other, principal: { kind: 'oauth_client', id: 'notes-agent' } };
    await engine.setConfig(key, JSON.stringify(stored));
    await expect(approve(p.ref)).rejects.toThrow(/target_superseded/);
    expect(await status(p.ruleId)).toBe('proposed');
  }), 60_000);
});
