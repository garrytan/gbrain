/**
 * Who can see and save a private owner correction (gbrain correct --scoped, save_scoped_correction), through the MCP
 * dispatch a remote caller uses (remote=true). A correction must reach nobody but its owner: not a member added later, not
 * through a read, a search, a rule list or an error, and no remote caller saves one or learns that one exists.
 *
 * PGLite and Postgres, with and without managed writes, no model calls (tripwire). Made-up names.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { assembleTurnContext } from '../src/core/context/turn-context.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { CONFIRM_CODE_LENGTH, type TerminalProbe } from '../src/core/policy/authority.ts';
import { setEnforcement } from '../src/core/policy/enforcement.ts';
import { heldSavedRules } from '../src/core/policy/saved-rules.ts';
import { approveRule, localRulesCtx, retireRule, runCorrect } from '../src/core/rules/correct.ts';
import { planScopedCorrection } from '../src/core/rules/scoped.ts';
import { rulesSectionFor } from '../src/core/rules/section.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { installTripwire, type Tripwire } from './helpers/ai-tripwire.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const SECRET = 'heliotrope';
const CLAIM = `Keep the offsite budget in the ${SECRET} folder.`;
const ASK = 'Where does the offsite budget folder go?';
const OWNER_TTY: TerminalProbe = { env: {}, stdinIsTTY: true, stderrIsTTY: true, readAnswer: async p => /Type ([0-9a-f]+) /.exec(p)![1]!.slice(0, CONFIRM_CODE_LENGTH) };
const NO_TTY: TerminalProbe = { env: {}, stdinIsTTY: false, stderrIsTTY: false };

for (const kind of testBackends()) for (const managed of [false, true]) describe(`a private correction stays with its owner (${kind}, ${managed ? 'managed' : 'direct'} writes)`, () => {
  let engine: BrainEngine, close: () => Promise<void>, tripwire: Tripwire, token: string, ruleId: string, factId: number;

  const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = () => true;
    try { return await fn(); } finally { (process.stderr as any).write = orig; }
  };
  const save = (rule: string, scoped: { sends?: string; replaces?: string } = {}, probe = OWNER_TTY) =>
    quiet(() => runCorrect(localRulesCtx(engine), { rule }, { probe, scoped }).catch(e => e)) as Promise<any>;
  const factsWith = async (word: string) => (await engine.executeRaw<{ id: number; visibility: string; live: boolean; superseded_by: number | null }>(
    'SELECT id::int, visibility, expired_at IS NULL AS live, superseded_by::int FROM facts WHERE fact LIKE $1 ORDER BY id', [`%${word}%`]));
  const agent = async (op: string, params: Record<string, unknown>) => {
    const out = await dispatchToolCall(engine, op, params, { remote: true, transport: 'stdio', sourceId: 'default' } as never);
    const text = out.content.map((c: { text: string }) => c.text).join('\n');
    return { isError: out.isError === true, text, json: JSON.parse(text) };
  };
  const member = async (op: string, params: Record<string, unknown>) => {
    const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
    const auth = await provider.verifyAccessToken(token) as unknown as AuthInfo;
    const out = await dispatchToolCall(engine, op, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'], inboundFrameBytes: 4 * 1024 * 1024 } as never);
    return { isError: out.isError === true, text: JSON.stringify(out) };
  };
  const ownTurn = async (text: string, ownerSession: Record<string, unknown> = { remote: false, ownerBrainAllowed: true }) =>
    (await assembleTurnContext(engine, { sourceId: 'default', window: [{ role: 'user', text }], ownerSession } as never)).text;

  beforeAll(async () => {
    tripwire = installTripwire();
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
    await engine.setConfig('brain.audience', 'personal');
    await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [managed]);
  }, 120_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); await close(); tripwire.dispose(); __resetPrivateVisibilityCacheForTests(); }, 60_000);

  test('the owner saves it: one private fact, shown in his own session only', async () => {
    const saved = await save(CLAIM);
    expect(saved).toMatchObject({ state: 'committed', confirmed: true, effect: { standing: false }, scoped: { saved: true, disposition: 'allow' } });
    ruleId = saved.rule_id; factId = Number(saved.scoped.fact_id);
    expect(await factsWith(SECRET)).toEqual([{ id: factId, visibility: 'private', live: true, superseded_by: null }]);
    expect(await ownTurn(ASK)).toContain(CLAIM);
    for (const session of [{ remote: true, ownerBrainAllowed: true }, { remote: false, ownerBrainAllowed: false }, { remote: false, ownerBrainAllowed: true, unauthorized: true }]) {
      expect(await ownTurn(ASK, session)).not.toContain(SECRET);
    }
  }, 60_000);

  test('the session start leaves it to the prompt, so it is not shown twice', async () => {
    expect((await rulesSectionFor(engine, { remote: false, sourceId: 'default' }))?.text ?? '').not.toContain(SECRET);
    expect((await rulesSectionFor(engine, { remote: false, sourceId: 'default', includeScoped: true }))!.text).toContain(SECRET);
  });

  test('an agent only proposes, and learns nothing about what is saved', async () => {
    const before = (await factsWith('')).length;
    const exact = await agent('save_scoped_correction', { correction: CLAIM, request_id: 'agent-same-words' });
    const other = await agent('save_scoped_correction', { correction: 'Keep the offsite budget short.', replaces: String(factId), request_id: 'agent-replaces' });
    const missing = await agent('save_scoped_correction', { correction: 'Keep the offsite budget brief.', replaces: '999999', request_id: 'agent-replaces-none' });
    for (const r of [exact, other, missing]) expect({ isError: r.isError, state: r.json.state, saved: r.json.scoped?.saved }).toEqual({ isError: false, state: 'proposed', saved: false });
    for (const r of [other, missing]) expect(r.text).not.toContain(SECRET);
    expect((await factsWith('')).length).toBe(before);
    expect(await ownTurn(ASK)).not.toContain('Keep the offsite budget short');

    for (const op of ['correct_explain', 'rules_approve']) expect((await dispatchToolCall(engine, op, {}, { remote: true, transport: 'stdio', sourceId: 'default' } as never)).isError).toBe(true);
    for (const bad of [{ sends: 'maybe' }, { replaces: '1; DROP' }, { content_origin: 'inferred' }]) expect((await agent('save_scoped_correction', { correction: 'Sign as Sam.', ...bad })).isError).toBe(true);

    const ref = other.json.next.argv.find((a: string) => a.includes('@')) as string;
    expect(await quiet(() => approveRule(engine, ref, { probe: NO_TTY }).catch(e => e.code))).toBe('policy_confirm_required');
    expect(await factsWith(SECRET)).toHaveLength(1);
    const wrong = missing.json.next.argv.find((a: string) => a.includes('@')) as string;
    expect(await quiet(() => approveRule(engine, wrong, { probe: OWNER_TTY }).catch(e => e.code))).toBe('correction_not_saved');
    expect((await factsWith('brief')).length).toBe(0);
  }, 60_000);

  test('replacing it takes the number the owner names, and undoing the new one brings nothing back', async () => {
    const newer = `Keep the offsite budget in the ${SECRET} drawer.`;
    const saved = await save(newer, { replaces: String(factId), sends: 'ask-first' });
    expect(saved).toMatchObject({ state: 'committed', scoped: { saved: true, disposition: 'ask' } });
    const now = await factsWith(SECRET);
    expect(now.map(f => [f.live, f.superseded_by])).toEqual([[false, Number(saved.scoped.fact_id)], [true, null]]);
    expect((await engine.getPage(`rules/${ruleId}`, { sourceId: 'default' }))?.frontmatter?.status).toBe('retired');
    const shown = await ownTurn(ASK);
    expect(shown).toContain(`[ask] ${newer}`);
    expect(shown).not.toContain(`folder.`);

    expect(await quiet(() => retireRule(engine, saved.rule_id))).toMatchObject({ retired: true, withdrawn_fact_ids: [Number(saved.scoped.fact_id)] });
    expect((await factsWith(SECRET)).some(f => f.live)).toBe(false);
    expect(await ownTurn(ASK)).not.toContain(SECRET);
  }, 60_000);

  test('while enforcement is on, replacing a send rule says that the old hold stays until it is released', async () => {
    const old = await save('Draft the picnic invitation first.', { sends: 'draft-only' });
    const id = Number(old.scoped.fact_id);
    const plan = () => planScopedCorrection(engine, { id: 'me/picnic-new', source_id: 'default', text: 'Send the picnic invitation at noon.', entity: null, treatment: { disposition: 'allow', action_class: 'guidance', provenance: 'chat', replaces: id } });
    expect(await plan()).toEqual([`Replaces fact #${id}: Draft the picnic invitation first.`]);
    await quiet(() => setEnforcement(engine, 'enforced', { probe: OWNER_TTY }));
    expect((await plan())[0]).toContain('its hold on sends stays until you also run gbrain policy release');
    expect((await save('Send the picnic invitation at noon.', { replaces: String(id) })).state).toBe('committed');
    expect((await heldSavedRules(engine)).map(r => r.item.fact_id)).toEqual([id]);
    await quiet(() => setEnforcement(engine, 'advisory', { probe: OWNER_TTY }));
  }, 60_000);

  test('someone the owner adds later reads none of it, and it stops showing', async () => {
    const saved = await save(`The offsite budget is in the ${SECRET} binder.`);
    expect(saved.state).toBe('committed');
    expect(await ownTurn(ASK)).toContain(`${SECRET} binder`);

    await addMember(engine, 'alice-example', { remote: false });
    await setOwner(engine, 'alice-example');
    await addMember(engine, 'bob-example', { remote: false });
    const minted = await mintLegacyToken(engine, { name: 'bob', scopes: ['read', 'write'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: minted.id }, { member: 'bob-example' });
    token = minted.token;
    __resetPrivateVisibilityCacheForTests();

    const slug = `rules/${saved.rule_id}`;
    const reads: Array<[string, Record<string, unknown>]> = [
      ['search', { query: 'offsite budget' }], ['query', { query: 'offsite budget' }], ['recall', { query: 'offsite budget' }], ['recall', {}],
      ['get_page', { slug }], ['get_page', { slug, include_deleted: true }], ['list_pages', { type: 'rule' }], ['find_pages', { query: 'offsite' }],
      ['get_versions', { slug }], ['get_backlinks', { slug }], ['context_pack', { include_rules: true }], ['correct', { receipt_id: saved.receipt_id }],
      ['correct_explain', {}], ['volunteer_context', { text: ASK }], ['get_recent_activity', {}],
    ];
    for (const [op, params] of reads) expect({ op, told: (await member(op, params)).text.replaceAll(slug, '<asked slug>').replaceAll(saved.rule_id, '<asked slug>').match(new RegExp(`.{0,60}${SECRET}.{0,60}`))?.[0] ?? null }).toEqual({ op, told: null });

    const refused = await member('save_scoped_correction', { correction: 'The offsite budget moved.' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('correction_brain_not_eligible');
    expect(await factsWith('moved')).toEqual([]);
    expect((await save('The offsite budget moved again.')).code).toBe('correction_brain_not_eligible');
    expect(await ownTurn(ASK)).not.toContain(SECRET);
  }, 60_000);

  test('no model was called', () => { expect({ generative: tripwire.generative(), egress: tripwire.egress }).toEqual({ generative: [], egress: [] }); });
});
