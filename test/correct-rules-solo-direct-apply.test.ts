/**
 * GST-4067: on a brain with one user (no owner set, no access members, not marked as serving several people), a local
 * stdio agent that saves the user's correction fixes the fact at once, the way `gbrain correct` from that user's own
 * agent does: the wrong fact is superseded (or withdrawn), the rule is active for search, and it joins the standing-rules
 * section only after the user approves that revision at a terminal. Everywhere else (a token that acts for no member, a
 * brain with members, one that serves several people) the correction stays proposed and the fact unchanged.
 *
 * Keyless repo-less PGLite brain (and Postgres with DATABASE_URL), no model calls (tripwire). Synthetic names only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { addMember } from '../src/core/access/members.ts';
import { SERVES_KEY } from '../src/core/access/serves.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { __correctFaults, approveRule, localRulesCtx, runCorrect } from '../src/core/rules/correct.ts';
import { rulesSectionFor } from '../src/core/rules/section.ts';
import { CONFIRM_CODE_LENGTH, type TerminalProbe } from '../src/core/policy/authority.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { installTripwire, type Tripwire } from './helpers/ai-tripwire.ts';

const ENTITY = 'people/alice-example';
let engine: BrainEngine;
let close: (() => Promise<void>) | undefined;
let tripwire: Tripwire;
let token = '';

const ownerTty = (): TerminalProbe => ({ env: {}, stdinIsTTY: true, stderrIsTTY: true,
  readAnswer: async prompt => /Type ([0-9a-f]+) /.exec(prompt)![1]!.slice(0, CONFIRM_CODE_LENGTH) });
const parse = (out: { content: Array<{ text: string }>; isError?: boolean }) => {
  let json: any = {};
  try { json = JSON.parse(out.content[0]?.text ?? ''); } catch { /* prose */ }
  return { isError: out.isError === true, json };
};
const stdio = (op: string, params: Record<string, unknown>) => dispatchToolCall(engine, op, params, { remote: true, transport: 'stdio', sourceId: 'default' } as never).then(parse);
async function viaToken(params: Record<string, unknown>) {
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const auth = await provider.verifyAccessToken(token) as unknown as AuthInfo;
  return parse(await dispatchToolCall(engine, 'correct', params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'], inboundFrameBytes: 4 * 1024 * 1024 } as never));
}
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const orig = process.stderr.write.bind(process.stderr);
  (process.stderr as any).write = () => true;
  try { return await fn(); } finally { (process.stderr as any).write = orig; }
};
let seq = 0;
async function seedFact(text: string): Promise<string> {
  const r = await (handleToolCall(engine, 'remember', { fact: text, entity: ENTITY, provenance: 'test seed', request_id: 'gst4067-seed-' + (++seq) }) as Promise<any>);
  return String(r.id);
}
const liveFacts = async () => (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE entity_slug=$1 AND expired_at IS NULL ORDER BY id', [ENTITY])).map(r => r.fact);
const expired = async (id: string) => (await engine.executeRaw<{ expired_at: string | null }>('SELECT expired_at::text FROM facts WHERE id=$1', [Number(id)]))[0]?.expired_at ?? null;
const section = async () => (await rulesSectionFor(engine, { remote: false, sourceId: 'default' } as never))?.text ?? '';

for (const kind of testBackends()) describe('correct on a one-user brain applies the fact at once (GST-4067, ' + kind + ')', () => {
  beforeAll(async () => {
    tripwire = installTripwire();
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
    token = (await mintLegacyToken(engine, { name: 'solo-agent', scopes: ['read', 'write'], takesHolders: ['world'] })).token;
    await handleToolCall(engine, 'put_page', { slug: ENTITY, content: '---\ntype: person\ntitle: alice-example\n---\n\nalice-example works on the platform group.' });
    __resetPrivateVisibilityCacheForTests();
  }, 120_000);

  afterEach(() => { __correctFaults.before = undefined; });

  afterAll(async () => {
    tripwire.dispose();
    await close?.();
  });

  test('a local stdio agent replaces the wrong fact at once; the rule loads at session start only once approved', async () => {
    const wrong = await seedFact('Alice Example is the CTO.');
    const r = await stdio('correct', { rule: 'Alice Example is VP Engineering; never call her the CTO.', fact_id: wrong, corrected_fact: 'Alice Example is VP Engineering.' });
    expect({ isError: r.isError, state: r.json.state, effect: r.json.effect, next: r.json.next?.code })
      .toEqual({ isError: false, state: 'committed', effect: { rule: 'active', fact: 'replaced', new_fact_id: expect.any(String), standing: false }, next: 'rule_proposed' });
    expect(await expired(wrong)).not.toBeNull();
    expect(await liveFacts()).toEqual(['Alice Example is VP Engineering.']);
    expect(await section()).not.toContain('VP Engineering');
    expect((await quiet(() => approveRule(engine, r.json.rule_id + '@' + r.json.revision, { probe: ownerTty() }))).approved).toBe(true);
    expect(await section()).toContain('Alice Example is VP Engineering; never call her the CTO.');
  });

  test('a local stdio agent withdraws a wrong fact at once when no corrected fact is given', async () => {
    const wrong = await seedFact('Alice Example keeps a pet snake.');
    const r = await stdio('correct', { rule: 'Alice Example has no pets.', fact_id: wrong });
    expect({ state: r.json.state, rule: r.json.effect?.rule, fact: r.json.effect?.fact }).toEqual({ state: 'committed', rule: 'active', fact: 'withdrawn' });
    expect(await expired(wrong)).not.toBeNull();
  });

  test('a stdio correction stopped at its fact step finishes when the same agent resumes it', async () => {
    const wrong = await seedFact('Alice Example works from the north office.');
    __correctFaults.before = step => { if (step === 'fact') throw new Error('stopped for the test'); };
    const first = await stdio('correct', { rule: 'Alice Example works from the south office.', fact_id: wrong, corrected_fact: 'Alice Example works from the south office.' });
    __correctFaults.before = undefined;
    expect({ state: first.json.state, step: first.json.step }).toEqual({ state: 'partial', step: 'fact' });
    const done = await stdio('correct', { receipt_id: first.json.receipt_id, resume: true });
    expect({ state: done.json.state, rule: done.json.effect?.rule, fact: done.json.effect?.fact }).toEqual({ state: 'committed', rule: 'active', fact: 'replaced' });
    expect(await expired(wrong)).not.toBeNull();
  });

  test('a stdio call through a subagent or under a slug fence does not act for the user; a plain one does', async () => {
    const stdioCtx = (extra: Partial<OperationContext>) => ({ ...localRulesCtx(engine), remote: true, transport: 'stdio', ...extra }) as OperationContext;
    const tryCorrect = (extra: Partial<OperationContext>, wrong: string, words: string) =>
      (runCorrect(stdioCtx(extra), { rule: words, fact_id: wrong, corrected_fact: words, scope: 'team' }) as Promise<any>).catch(e => ({ state: 'refused', code: e?.code }));
    for (const extra of [{ viaSubagent: true }, { allowedSlugPrefixes: ['people/'] }] as Partial<OperationContext>[]) {
      const wrong = await seedFact('Alice Example rides a red bike ' + Object.keys(extra)[0] + '.');
      const r = await tryCorrect(extra, wrong, 'Alice Example rides a blue bike ' + Object.keys(extra)[0] + '.');
      expect({ extra: Object.keys(extra)[0], committed: r.state === 'committed', fact: r.effect?.fact ?? 'unchanged' }).toEqual({ extra: Object.keys(extra)[0], committed: false, fact: 'unchanged' });
      expect(await expired(wrong)).toBeNull();
    }
    const wrong = await seedFact('Alice Example rides a red scooter.');
    expect((await tryCorrect({}, wrong, 'Alice Example rides a blue scooter.')).state).toBe('committed');
    expect(await expired(wrong)).not.toBeNull();
  });

  test('a stdio call made for an audience is refused before it can correct anything', async () => {
    const wrong = await seedFact('Alice Example swims at dawn.');
    const out = await dispatchToolCall(engine, 'correct', { rule: 'Alice Example swims at dusk.', fact_id: wrong, corrected_fact: 'Alice Example swims at dusk.', scope: 'team' },
      { remote: true, transport: 'stdio', sourceId: 'default', onBehalfOf: { requestMeta: { on_behalf_of: ['member:erin-example'] } } } as never).then(parse);
    expect({ isError: out.isError, code: out.json.code }).toEqual({ isError: true, code: 'on_behalf_of_not_permitted' });
    expect(await expired(wrong)).toBeNull();
  });

  test('a token that acts for no member still only proposes, and the fact stays', async () => {
    const wrong = await seedFact('Alice Example drives a red car.');
    const r = await viaToken({ rule: 'Alice Example drives a blue car.', fact_id: wrong, corrected_fact: 'Alice Example drives a blue car.', scope: 'team' });
    expect({ isError: r.isError, state: r.json.state, fact: r.json.effect?.fact }).toEqual({ isError: false, state: 'proposed', fact: 'unchanged' });
    expect(await expired(wrong)).toBeNull();
  });

  test('a brain marked as serving several people still only proposes, and the fact stays', async () => {
    const wrong = await seedFact('Alice Example plays the tuba.');
    await engine.setConfig(SERVES_KEY, 'several');
    try {
      __resetPrivateVisibilityCacheForTests();
      const r = await stdio('correct', { rule: 'Alice Example plays the viola.', fact_id: wrong, corrected_fact: 'Alice Example plays the viola.', scope: 'team' });
      expect({ isError: r.isError, state: r.json.state, fact: r.json.effect?.fact }).toEqual({ isError: false, state: 'proposed', fact: 'unchanged' });
      expect(await expired(wrong)).toBeNull();
    } finally {
      await engine.setConfig(SERVES_KEY, 'one');
      __resetPrivateVisibilityCacheForTests();
    }
  });

  test('a member added before activation stops the rule from being made active as the host', async () => {
    const wrong = await seedFact('Alice Example bikes to work.');
    let slug = '';
    __correctFaults.before = async (step, r) => {
      if (step !== 'activate') return;
      slug = r.rule.slug;
      await addMember(engine, 'frank-example', { remote: false });
      __resetPrivateVisibilityCacheForTests();
    };
    const r = await stdio('correct', { rule: 'Alice Example walks to work.', fact_id: wrong, corrected_fact: 'Alice Example walks to work.', scope: 'team' });
    __correctFaults.before = undefined;
    expect({ state: r.json.state, step: r.json.step, code: r.json.error?.code, rule: r.json.effect?.rule }).toEqual({ state: 'conflicted', step: 'activate', code: 'rule_transition', rule: 'proposed' });
    expect((await engine.getPage(slug, { sourceId: 'default' }))?.frontmatter?.status).toBe('proposed');
  });

  test('once the brain has a member, an unbound stdio agent only proposes, and the fact stays', async () => {
    const wrong = await seedFact('Alice Example lives by the sea.');
    __resetPrivateVisibilityCacheForTests();
    const r = await stdio('correct', { rule: 'Alice Example lives by the lake.', fact_id: wrong, corrected_fact: 'Alice Example lives by the lake.', scope: 'team' });
    expect({ isError: r.isError, state: r.json.state, fact: r.json.effect?.fact }).toEqual({ isError: false, state: 'proposed', fact: 'unchanged' });
    expect(await expired(wrong)).toBeNull();
  });
});
