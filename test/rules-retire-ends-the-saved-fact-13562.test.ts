/**
 * #13562: `gbrain rules retire` on a brain with managed writes retired the rule page, then ended with an error, and the
 * fact saved with the rule stayed active, so the retired rule went on deciding sends. It ends exactly that fact through
 * the managed write path now, in the page's file too; a fact with the same words elsewhere stays. A brain where this already failed is put right by running the command again. PGLite and Postgres, no model. Made-up names.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { withTrustPromotion, withWriteTrust } from '../src/core/persistence/context.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { TerminalProbe } from '../src/core/policy/authority.ts';
import { setEnforcement } from '../src/core/policy/enforcement.ts';
import { previewPreTool } from '../src/core/policy/hook-serve.ts';
import { heldSavedRules, releaseSavedRules } from '../src/core/policy/saved-rules.ts';
import { applyPolicyChange } from '../src/core/policy/store.ts';
import { localRulesCtx, retireRule, runCorrect } from '../src/core/rules/correct.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { resolveOwnerDirectRules } from '../src/core/facts/scoped-correction-capture.ts';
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
  const facts = async (claim: string) => (await engine.executeRaw<{ slug: string | null; active: boolean }>(
    'SELECT source_markdown_slug AS slug, expired_at IS NULL AS active FROM facts WHERE fact=$1 ORDER BY id', [claim])).map((f): [string | null, boolean] => [f.slug, f.active]);
  const row = async (slug: string) => (await engine.getPage(slug))!.compiled_truth.split('\n').find(l => l.startsWith('| 1 |'))!;
  const quiet = <T>(fn: () => Promise<T>) => withEnv({ GBRAIN_HOME: home }, fn);

  const managed = async (on: boolean) => { await disposePersistenceConsumer(engine); await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [on]); };

  /** A confirmed rule, and a note whose facts table holds the fact saved with it. */
  async function savedRule(opts: { managed?: boolean; copy?: boolean; words?: string } = {}) {
    const claim = opts.words ?? `Never auto-send weekly partner updates; always prepare a Thursday draft (${run + 1}).`, slug = `notes/send-rules-${++run}`;
    await managed(opts.managed !== false);
    const made = await quiet(() => runCorrect(localRulesCtx(engine), { rule: claim, ...(opts.words ? { scope: 'team' } : {}) }, { probe: OWNER })) as Record<string, unknown>;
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

  test('the fact ends, its row is struck, and the rule no longer stops a send', async () => {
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

  test('while enforcement is on the send rule stays held until the owner releases it, and one with the same words is not touched', async () => {
    const one = await savedRule({ copy: true }), other = await savedRule({ words: one.claim });
    await setEnforcement(engine, 'enforced', { probe: OWNER });
    try {
      expect(await send()).toBe('deny');
      await expect(quiet(() => retireRule(engine, one.id, { probe: { ...OWNER, readAnswer: async () => null } }))).rejects.toMatchObject({ code: 'policy_confirm_required' });
      expect((await engine.getPage(`rules/${one.id}`))!.frontmatter.status).toBe('active');
      let asked = 0;
      const once: TerminalProbe = { ...OWNER, readAnswer: async p => { asked++; return OWNER.readAnswer!(p); } };
      expect(await quiet(() => retireRule(engine, one.id, { probe: once }))).toMatchObject({ retired: true, withdrawn_fact_ids: [expect.any(Number)], still_held: true });
      expect(asked).toBe(1);
      expect(await facts(one.claim)).toEqual([[one.slug, false], [`${one.slug}-copy`, true], [other.slug, true]]);
      expect(await send()).toBe('deny');
      expect((await heldSavedRules(engine)).length).toBe(2);
      expect(await quiet(() => retireRule(engine, other.id, { probe: OWNER }))).toMatchObject({ still_held: true });
      await releaseSavedRules(engine, await heldSavedRules(engine), { probe: OWNER });
      expect(await send()).not.toBe('deny');
    } finally { await setEnforcement(engine, 'advisory', { probe: OWNER }); }
  });

  test('when the fact cannot be ended, the message says what is left, and running it again repairs it', async () => {
    const { claim, slug, id } = await savedRule({ copy: true });
    await engine.executeRaw(`CREATE FUNCTION refuse_13562() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no change today'; END $$`);
    await engine.executeRaw('CREATE TRIGGER refuse_13562 BEFORE UPDATE OF expired_at ON facts FOR EACH ROW EXECUTE FUNCTION refuse_13562()');
    try {
      await expect(quiet(() => retireRule(engine, id))).rejects.toMatchObject({ message: expect.stringContaining(`Rule ${id} is retired, but a fact saved with it is still active: `) });
    } finally { await engine.executeRaw('DROP TRIGGER refuse_13562 ON facts'); await engine.executeRaw('DROP FUNCTION refuse_13562()'); }
    expect((await facts(claim))[0]).toEqual([slug, true]);
    expect(await quiet(() => retireRule(engine, id))).toMatchObject({ unchanged: true, withdrawn_fact_ids: [expect.any(Number)] });
    expect(await facts(claim)).toEqual([[slug, false], [`${slug}-copy`, true]]);
    expect(await applies(claim)).toBe(false);
  });

  test('facts of one rule on no page and on a name without a page end too', async () => {
    await managed(false);
    const claim = `Never auto-send weekly partner updates; always prepare a Thursday draft (${++run}).`;
    const made = await quiet(() => runCorrect(localRulesCtx(engine), { rule: claim }, { probe: OWNER })) as Record<string, unknown>;
    const id = String(made.rule_id);
    for (const entity_slug of [null, 'alice-example']) await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () => withWriteTrust(tx, { tier: 'user_confirmed', origin: { channel: 'cli:correct' } } as never, () => tx.insertFact(
      { fact: claim, kind: 'preference', entity_slug, visibility: 'private', source: 'owner', context: ruleMeta(id) }, { source_id: 'default' }))));
    await managed(true);
    expect(await applies(claim)).toBe(true);
    expect((await quiet(() => retireRule(engine, id))).withdrawn_fact_ids).toContainEqual(expect.any(Number));
    expect(await facts(claim)).toEqual([[null, false], [null, false]]);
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
