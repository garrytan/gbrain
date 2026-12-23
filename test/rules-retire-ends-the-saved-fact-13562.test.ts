/**
 * #13562: `gbrain rules retire` on a brain with managed writes retired the rule page, then ended with an error, and the
 * fact saved with the rule stayed active, so the retired rule went on deciding sends. It ends that fact through the
 * managed write path now: a claim only the rule makes is withdrawn, and one another fact makes too ends in its own row
 * only. A brain where this already failed is put right by running the command again. PGLite and Postgres, no model. Made-up names.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { TerminalProbe } from '../src/core/policy/authority.ts';
import { setEnforcement } from '../src/core/policy/enforcement.ts';
import { previewPreTool } from '../src/core/policy/hook-serve.ts';
import { applyPolicyChange } from '../src/core/policy/store.ts';
import { localRulesCtx, retireRule, runCorrect } from '../src/core/rules/correct.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { resolveOwnerDirectRules } from '../src/core/facts/scoped-correction-capture.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { verbOperations } from '../src/core/verbs.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const OWNER: TerminalProbe = { env: {}, stdinIsTTY: true, stderrIsTTY: true, readAnswer: async p => /Type ([0-9a-f]{8})/.exec(p)?.[1] ?? null };
const SEND = { harness: 'claude-code' as const, tool: 'mcp__gmail__send_email', input: { to: 'p@example.com', subject: 'Weekly partner update', body: 'Here is the weekly partner update.' } };
const ruleMeta = (ref: string) => `rule_meta:${JSON.stringify({ v: 1, scope: { level: 'global', action_class: '*', audience_scope: 'owner_direct' }, disposition: 'deny', rule_ref: ref })}`;
const note = (claim: string, context = '') => `---
title: Send rules
type: note
---

# Send rules

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | ${claim} | preference | 1.0 | private | high |  |  | owner | ${context} |
| 2 | Partner updates go to the partners list. | fact | 1.0 | private | high |  |  | owner |  |
<!--- gbrain:facts:end -->
`;

for (const kind of testBackends()) describe(`rules retire ends the fact saved with the rule (${kind})`, () => {
  let engine: BrainEngine, close: () => Promise<void>, home: string, run = 0;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-13562-'));
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
    await engine.setConfig('brain.audience', 'personal');
    await engine.setConfig('access.serves', 'one');
    await applyPolicyChange(engine, { scope: 'owner', change: 'allow send', probe: OWNER, rules: [{ id: 'allow-send', verb: 'send', decision: 'allow' }] });
  }, 120_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); await close(); rmSync(home, { recursive: true, force: true }); }, 60_000);

  const send = async () => (await previewPreTool(engine, SEND, new Date(), 'default')).answer.decision;
  /** Whether the saved rule still decides what an agent of the owner may send. */
  const applies = async (claim: string) => (await resolveOwnerDirectRules(engine, { source_id: 'default', session: { room_type: 'owner_direct', remote: false, brain_audience: 'personal' }, action_class: 'send' })).wire.items.some(item => item.claim === claim);
  const facts = async (claim: string) => (await engine.executeRaw<{ slug: string; active: boolean }>(
    'SELECT source_markdown_slug AS slug, expired_at IS NULL AS active FROM facts WHERE fact=$1 ORDER BY id', [claim])).map(f => [f.slug, f.active]);
  const row = async (slug: string) => (await engine.getPage(slug))!.compiled_truth.split('\n').find(l => l.startsWith('| 1 |'))!;
  const quiet = <T>(fn: () => Promise<T>) => withEnv({ GBRAIN_HOME: home }, fn);

  const managed = async (on: boolean) => { await disposePersistenceConsumer(engine); await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [on]); };

  /** A confirmed rule, and a note whose facts table holds the fact saved with it. */
  async function savedRule(opts: { managed?: boolean; copy?: boolean } = {}) {
    const claim = `Never auto-send weekly partner updates; always prepare a Thursday draft (${++run}).`, slug = `notes/send-rules-${run}`;
    await managed(opts.managed !== false);
    const made = await quiet(() => runCorrect(localRulesCtx(engine), { rule: claim }, { probe: OWNER })) as Record<string, unknown>;
    expect(made).toMatchObject({ state: 'committed' });
    const id = String(made.rule_id);
    await managed(false);
    await quiet(() => handleToolCall(engine, 'put_page', { slug, content: note(claim, ruleMeta(id)) }));
    if (opts.copy) await quiet(() => handleToolCall(engine, 'put_page', { slug: `${slug}-copy`, content: note(claim) }));
    await disposePersistenceConsumer(engine);
    // The tier a sync of the owner's own file gives them.
    await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw("UPDATE facts SET trust_tier='user_confirmed' WHERE source_id='default' AND expired_at IS NULL")));
    await managed(opts.managed !== false);
    expect(await applies(claim)).toBe(true);
    return { claim, slug, id };
  }

  test('the fact is withdrawn, its row is struck, and the rule no longer stops a send', async () => {
    const { claim, slug, id } = await savedRule();
    expect(await quiet(() => retireRule(engine, id))).toMatchObject({ retired: true, withdrawn_fact_ids: [expect.any(Number)] });
    expect(await facts(claim)).toEqual([[slug, false]]);
    expect(await row(slug)).toContain(`~~${claim}~~`);
    expect(await facts('Partner updates go to the partners list.')).toContainEqual([slug, true]);
    expect(await applies(claim)).toBe(false);
    expect(await quiet(() => retireRule(engine, id))).toEqual({ retired: true, rule_id: id, unchanged: true });
  });

  test('a fact on another page with the same words stays, and the rule still ends', async () => {
    const { claim, slug, id } = await savedRule({ copy: true });
    expect(await quiet(() => retireRule(engine, id))).toMatchObject({ retired: true, withdrawn_fact_ids: [expect.any(Number)] });
    expect(await facts(claim)).toEqual([[slug, false], [`${slug}-copy`, true]]);
    expect(await row(slug)).toContain(`~~${claim}~~`);
    expect(await row(`${slug}-copy`)).not.toContain('~~');
    expect(await applies(claim)).toBe(false);
  });

  test('running it again ends the fact an earlier failed run left active', async () => {
    const { claim, slug, id } = await savedRule();
    const page = (await engine.readPageSnapshot(`rules/${id}`))!.page;
    await managed(false);
    await engine.executeRaw("UPDATE pages SET frontmatter=jsonb_set(frontmatter,'{status}','\"retired\"') WHERE id=$1", [page.id]);
    await managed(true);
    expect(await applies(claim)).toBe(true);
    expect(await quiet(() => retireRule(engine, id))).toMatchObject({ retired: true, unchanged: true, withdrawn_fact_ids: [expect.any(Number)] });
    expect(await facts(claim)).toEqual([[slug, false]]);
    expect(await applies(claim)).toBe(false);
  });

  test('without managed writes it works as before', async () => {
    const { claim, slug, id } = await savedRule({ managed: false });
    expect(await quiet(() => retireRule(engine, id))).toMatchObject({ retired: true, withdrawn_fact_ids: [expect.any(Number)] });
    expect(await facts(claim)).toEqual([[slug, false]]);
    expect(await applies(claim)).toBe(false);
  });

  for (const copy of [false, true]) test(`while enforcement is on the owner lets the saved rule go too, or nothing changes (${copy ? 'shared words' : 'own words'})`, async () => {
    const { claim, slug, id } = await savedRule({ copy });
    await setEnforcement(engine, 'enforced', { probe: OWNER });
    try {
      expect(await send()).toBe('deny');
      let asked = 0;
      const firstOnly: TerminalProbe = { ...OWNER, readAnswer: async p => (++asked === 1 ? OWNER.readAnswer!(p) : null) };
      await expect(quiet(() => retireRule(engine, id, { probe: firstOnly }))).rejects.toMatchObject({ code: 'policy_confirm_required' });
      expect((await engine.getPage(`rules/${id}`))!.frontmatter.status).toBe('active');
      expect((await facts(claim))[0]).toEqual([slug, true]);
      expect(await send()).toBe('deny');
      expect(await quiet(() => retireRule(engine, id, { probe: OWNER }))).toMatchObject({ retired: true, withdrawn_fact_ids: [expect.any(Number)] });
      expect((await facts(claim))[0]).toEqual([slug, false]);
      expect(await send()).not.toBe('deny');
    } finally { await setEnforcement(engine, 'advisory', { probe: OWNER }); }
  });

  test('when the fact cannot be ended, the message says the rule is retired and what is left', async () => {
    const { claim, slug, id } = await savedRule();
    const forget = verbOperations.find(o => o.name === 'forget')!, handler = forget.handler;
    forget.handler = async () => { throw new OperationError('unavailable', 'The page file could not be changed.', 'Try again.'); };
    try {
      await expect(quiet(() => retireRule(engine, id))).rejects.toMatchObject({ code: 'unavailable', message: expect.stringContaining(`Rule ${id} is retired, but a fact saved with it is still active: The page file could not be changed.`) });
    } finally { forget.handler = handler; }
    expect(await facts(claim)).toEqual([[slug, true]]);
    expect(await quiet(() => retireRule(engine, id))).toMatchObject({ unchanged: true, withdrawn_fact_ids: [expect.any(Number)] });
    expect(await applies(claim)).toBe(false);
  });
});

test('the command line succeeds and strikes the row in the file', () => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-13562-cli-')), vault = join(home, 'vault'), file = join(vault, 'notes/send-rules.md');
  const git = (...args: string[]) => { const r = spawnSync('git', args, { cwd: vault, encoding: 'utf8' }); expect(r.status).toBe(0); };
  try {
    mkdirSync(join(vault, 'notes'), { recursive: true });
    const cli = (...args: string[]) => {
      const r = spawnSync('bun', [join(import.meta.dir, '../src/cli.ts'), ...args], { cwd: home, encoding: 'utf8',
        env: { PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: home, GBRAIN_TELEMETRY: '0' } });
      return { code: r.status, out: r.stdout + r.stderr };
    };
    const claim = 'Never auto-send weekly partner updates; always prepare a Thursday draft.';
    expect(cli('init', '--pglite', '--no-embedding').code).toBe(0);
    git('init', '-q'); git('config', 'user.email', 'a@example.com'); git('config', 'user.name', 'alice-example');
    writeFileSync(file, '# Send rules\n'); git('add', '.'); git('commit', '-qm', 'notes');
    expect(cli('sources', 'add', 'vault', '--path', vault)).toMatchObject({ code: 0 });
    const id = /me\/[a-z0-9-]+/.exec(cli('correct', claim, '--source', 'vault', '--json').out)![0];
    writeFileSync(file, note(claim, ruleMeta(id))); git('add', '.'); git('commit', '-qm', 'rule');
    expect(cli('sync', '--source', 'vault', '--no-embed')).toMatchObject({ code: 0 });
    const shown = () => JSON.parse(cli('recall', '--grep', 'always prepare', '--source', 'vault', '--json').out).facts.length;
    expect(shown()).toBe(1);
    expect(cli('rules', 'retire', id, '--source', 'vault')).toMatchObject({ code: 0 });
    expect(readFileSync(file, 'utf8')).toContain(`~~${claim}~~`);
    expect(shown()).toBe(0);
    expect(cli('sync', '--source', 'vault', '--no-embed', '--full')).toMatchObject({ code: 0 });
    expect(shown()).toBe(0);
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 180_000);
