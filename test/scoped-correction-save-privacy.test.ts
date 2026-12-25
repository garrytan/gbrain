/**
 * Who can see and save a private owner correction (gbrain correct --scoped, save_scoped_correction), through the MCP
 * dispatch a remote caller uses (remote=true). A correction must reach nobody but its owner: not a member added later, not
 * through a read, a search, a rule list or an error, and no remote caller saves one or learns that one exists.
 *
 * PGLite and Postgres, with and without managed writes, no model calls (tripwire). Made-up names.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { human } from '../src/commands/correct.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { enableBeliefLedger } from '../src/core/belief/coverage.ts';
import { scanBeliefDrift, unmarkedPublications } from '../src/core/belief/coverage-report.ts';
import { assembleTurnContext } from '../src/core/context/turn-context.ts';
import { firstTextWrite } from '../src/core/facts/file-body-guard.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { CONFIRM_CODE_LENGTH, type TerminalProbe } from '../src/core/policy/authority.ts';
import { setEnforcement } from '../src/core/policy/enforcement.ts';
import { heldSavedRules } from '../src/core/policy/saved-rules.ts';
import { approveRule, localRulesCtx, retireRule, runCorrect } from '../src/core/rules/correct.ts';
import { readRule, renderRulePage } from '../src/core/rules/record.ts';
import { planScopedCorrection, saveConfirmedScopedCorrection } from '../src/core/rules/scoped.ts';
import { rulesSectionFor } from '../src/core/rules/section.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { installTripwire, type Tripwire } from './helpers/ai-tripwire.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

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
  const ownTurn = async (text: string, ownerSession: Record<string, unknown> = { remote: false, ownerBrainAllowed: true }, sourceId = 'default') =>
    (await assembleTurnContext(engine, { sourceId, window: [{ role: 'user', text }], ownerSession } as never)).text;

  beforeAll(async () => {
    tripwire = installTripwire();
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
    await engine.setConfig('brain.audience', 'personal');
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('side-notes', 'side-notes')");
    await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [managed]);
    await enableBeliefLedger(engine, 'default');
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

  test('a turn cut off by the serve deadline is degraded, not an empty real answer', async () => {
    const timed = await assembleTurnContext(engine, { sourceId: 'default', window: [{ role: 'user', text: ASK }], ownerSession: { remote: false, ownerBrainAllowed: true }, deadlineMs: 1 } as never);
    expect({ text: timed.text, degradedReason: timed.degradedReason }).toEqual({ text: '', degradedReason: 'server_budget' });
  });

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

  test('the same words saved again with other settings replace the earlier correction', async () => {
    const words = 'Draft the raffle letter before anyone sends it.';
    const first = await save(words);
    const id = Number(first.scoped.fact_id);
    const status = async (rule: string) => (await engine.getPage(`rules/${rule}`, { sourceId: 'default' }))?.frontmatter?.status;
    const repeat = await save(words, { sends: 'draft-only' });
    expect([repeat.code, repeat.suggestion]).toEqual(['rule_exists', expect.stringContaining('--replaces')]);
    expect(await save(words, { sends: 'draft-only', replaces: '999999' })).toMatchObject({ code: 'correction_not_saved' });
    expect(await status(first.rule_id)).toBe('active');

    const second = await save(words, { sends: 'draft-only', replaces: String(id) });
    expect(second).toMatchObject({ state: 'committed', scoped: { saved: true, disposition: 'draft_only' } });
    const newId = Number(second.scoped.fact_id);
    expect(await factsWith('raffle')).toEqual([{ id, visibility: 'private', live: false, superseded_by: newId }, { id: newId, visibility: 'private', live: true, superseded_by: null }]);
    expect([await status(first.rule_id), await status(second.rule_id)]).toEqual(['retired', 'active']);

    expect(await quiet(() => retireRule(engine, second.rule_id))).toMatchObject({ retired: true, withdrawn_fact_ids: [newId] });
    expect((await factsWith('raffle')).some(f => f.live)).toBe(false);
  }, 60_000);

  test('a correction in another source prints the undo command for that source', async () => {
    const words = 'Keep the kite list alphabetical.';
    const here = await save(words);
    const there: any = await quiet(() => runCorrect(localRulesCtx(engine, 'side-notes'), { rule: words, source_id: 'side-notes' }, { probe: OWNER_TTY, scoped: {} }).catch(e => e));
    expect(there).toMatchObject({ state: 'committed', rule_id: here.rule_id });
    expect(here.scoped.undo).toEqual(['gbrain', 'rules', 'retire', here.rule_id]);
    expect(there.scoped.undo).toEqual(['gbrain', 'rules', 'retire', here.rule_id, '--source', 'side-notes']);
    expect(human(there)).toContain(`Undo: gbrain rules retire ${here.rule_id} --source side-notes`);
    const [, , , id, , source] = there.scoped.undo;
    expect(await quiet(() => retireRule(engine, id, { sourceId: source }))).toMatchObject({ retired: true, withdrawn_fact_ids: [Number(there.scoped.fact_id)] });
    expect((await factsWith('kite')).filter(f => f.live).map(f => f.id)).toEqual([Number(here.scoped.fact_id)]);
  }, 60_000);

  test('on a managed brain each save and undo commits with a receipt that leaves out the words', async () => {
    const rows = await engine.executeRaw<{ operation: string; state: string; body: string }>(
      "SELECT operation, state, concat(intent::text, outcome::text, slug) AS body FROM persistence_requests WHERE operation LIKE 'scoped_correction_%' ORDER BY operation");
    expect([...new Set(rows.map(r => `${r.operation} ${r.state}`))]).toEqual(managed ? ['scoped_correction_save committed', 'scoped_correction_undo committed'] : []);
    for (const word of [SECRET, 'raffle', 'kite']) expect(rows.map(r => r.body).join('\n')).not.toContain(word);
  });

  test('the history of what the brain knew stays complete, also when a correction moves to another subject', async () => {
    const at = async (rule: string, entity: string, scoped = {}) => quiet(() => runCorrect(localRulesCtx(engine), { rule, entity }, { probe: OWNER_TTY, scoped }));
    const old: any = await at('Keep the quince notes brief.', 'projects/offsite-example');
    const moved: any = await at('Keep the quince notes long.', 'people/carol-example', { replaces: String(old.scoped.fact_id) });
    expect(moved.state).toBe('committed');
    expect((await scanBeliefDrift(engine, 'default', { deep: true })).drifted).toEqual([]);
    expect(await quiet(() => retireRule(engine, moved.rule_id))).toMatchObject({ retired: true });
    expect((await scanBeliefDrift(engine, 'default', { deep: true })).drifted).toEqual([]);
    expect(await unmarkedPublications(engine, 'default')).toEqual([]);
  }, 60_000);

  test('gbrain says which prompts show a correction, and those do', async () => {
    const cases: Array<[string, string | undefined, string, string, string]> = [
      ['Keep the walnut order below ten boxes.', undefined, 'prompts that use two of these words: keep, walnut, order, below, ten, boxes', 'How big is the walnut order?', 'What is a walnut?'],
      ['In the weekly update, put the problems before the wins.', undefined, 'prompts that use two of these words: update, put, problems, wins, weekly', 'Write the weekly update for the team', 'Update the team page'],
      ['Put the losses first in the quarterly letter.', undefined, 'prompts that use two of these words: put, losses, quarterly, letter', 'Draft the quarterly letter', 'Plan the quarterly offsite'],
      ['Never send notes on Monday.', undefined, 'every prompt', 'Send the notes on Monday', ''],
      ['\u6bcf\u6b21\u90fd\u7528\u4e2d\u6587\u56de\u7b54\u3002', undefined, 'every prompt', '\u4eca\u5929\u6709\u4ec0\u4e48\u4f1a\u8bae\uff1f', ''],
      ['Never call her the CTO.', 'people/dana-example', 'prompts that name people/dana-example', 'Write a bio for Dana', 'Write a bio for Erin'],
      ['Always keep it short.', 'people/\u5f20\u4f1f', 'prompts that name people/\u5f20\u4f1f', '\u7ed9\u5f20\u4f1f\u5199\u5c01\u4fe1', '\u7ed9\u674e\u5a1c\u5199\u5c01\u4fe1'],
      ['Always keep it formal.', 'people/\u4e3d', 'prompts that name people/\u4e3d', '\u7ed9\u4e3d\u5199\u5c01\u4fe1', '\u7ed9\u674e\u5a1c\u5199\u5c01\u4fe1'],
      ['Always keep it friendly.', 'people/\u0930\u093e\u0939\u0941\u0932', 'prompts that name people/\u0930\u093e\u0939\u0941\u0932', '\u0930\u093e\u0939\u0941\u0932 \u0915\u094b \u0932\u093f\u0916\u094b', '\u0938\u0940\u0924\u093e \u0915\u094b \u0932\u093f\u0916\u094b'],
      ['Always keep it kind.', 'people/\u044f\u043d-\u043f\u0440\u0438\u043c\u0435\u0440', 'prompts that name people/\u044f\u043d-\u043f\u0440\u0438\u043c\u0435\u0440', '\u041d\u0430\u043f\u0438\u0448\u0438 \u042f\u043d', '\u0434\u0435\u0440\u0435\u0432\u044f\u043d\u043d\u044b\u0439 \u0441\u0442\u043e\u043b'],
      ['Always sign off warmly.', 'People/Hana-Example', 'prompts that name people/hana-example', 'Tell Hana we are late', 'Tell Ida we are late'],
    ];
    for (const [rule, entity, shown, hit, miss] of cases) {
      const saved: any = await quiet(() => runCorrect(localRulesCtx(engine), { rule, ...(entity ? { entity } : {}) }, { probe: OWNER_TTY, scoped: {} }));
      expect(saved.scoped).toMatchObject({ saved: true, shown_with: shown });
      expect(human(saved)).toContain(`show it with ${shown} (fact`);
      expect(await ownTurn(hit)).toContain(rule);
      if (miss) expect(await ownTurn(miss)).not.toContain(rule);
      expect(await ownTurn(hit, { remote: true, ownerBrainAllowed: true })).not.toContain(rule);
      await quiet(() => retireRule(engine, saved.rule_id));
      expect(await ownTurn(hit)).not.toContain(rule);
    }
  }, 60_000);

  test('a correction saved without naming a source shows in sessions of every source, one saved in a source only there', async () => {
    const everywhere = await save('Keep the pistachio invoice in euros.');
    const there: any = await quiet(() => runCorrect(localRulesCtx(engine, 'side-notes'), { rule: 'Keep the pecan invoice in euros.', source_id: 'side-notes' }, { probe: OWNER_TTY, scoped: {} }));
    expect([everywhere.state, there.state]).toEqual(['committed', 'committed']);
    const own = { remote: false, ownerBrainAllowed: true };
    expect(await ownTurn('Write the pistachio invoice', own, 'side-notes')).toContain('pistachio invoice in euros');
    expect(await ownTurn('Write the pecan invoice', own, 'side-notes')).toContain('pecan invoice in euros');
    expect(await ownTurn('Write the pecan invoice')).not.toContain('pecan invoice in euros');
    expect(await ownTurn('Write the pistachio invoice', { remote: true, ownerBrainAllowed: true }, 'side-notes')).not.toContain('pistachio invoice in euros');
  }, 60_000);

  test('approving a page the owner edited saves its new words in place of the old ones, once', async () => {
    const saved = await save('Prepare the almond report as a draft only.', { sends: 'draft-only' });
    const slug = `rules/${saved.rule_id}`;
    const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
    const rule = readRule({ ...snap.page, source_id: 'default' })!;
    const ctx = localRulesCtx(engine);
    const content = renderRulePage({ scope: 'me', status: 'active', text: 'Never send the almond report, Alice-example sends it herself.', corrects: null, attribution: rule.attribution, receipt: rule.receipt!, checks: [], visibility: 'private', scoped: { ...rule.scoped!, disposition: 'deny' } });
    await submitPageMutation(ctx, { operation: 'put_page', params: { slug, source_id: 'default', content, expected_revision: String(snap.revision) } });
    const at = async () => `${saved.rule_id}@${(await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision}`;
    expect(await quiet(async () => approveRule(engine, await at(), { probe: OWNER_TTY }))).toMatchObject({ approved: true });
    const turn = await ownTurn('Prepare the almond report');
    expect(turn).toContain('[deny] Never send the almond report');
    expect(turn).not.toContain('as a draft only');
    expect((await factsWith('almond')).map(f => f.live)).toEqual([false, true]);
    expect((await engine.getPage(slug, { sourceId: 'default' }))?.frontmatter?.status).toBe('active');
    expect(await quiet(async () => approveRule(engine, await at(), { probe: OWNER_TTY }))).toMatchObject({ approved: true });
    expect(await factsWith('almond')).toHaveLength(2);
    expect(await quiet(() => retireRule(engine, saved.rule_id))).toMatchObject({ retired: true });
    expect((await factsWith('almond')).some(f => f.live)).toBe(false);
  }, 60_000);

  test('undo works after its page was deleted, and after a stop in the middle of a replacement', async () => {
    const gone = await save('Keep the hazelnut tray on the left.');
    const page = (await engine.readPageSnapshot(`rules/${gone.rule_id}`, { sourceId: 'default' }))!;
    await submitPageMutation(localRulesCtx(engine), { operation: 'delete_page', params: { slug: `rules/${gone.rule_id}`, source_id: 'default', expected_revision: String(page.revision) } });
    expect(await quiet(() => retireRule(engine, gone.rule_id))).toMatchObject({ retired: true, withdrawn_fact_ids: [Number(gone.scoped.fact_id)] });
    expect(await ownTurn('Where is the hazelnut tray?')).not.toContain('hazelnut tray on the left');
    expect(await quiet(() => retireRule(engine, gone.rule_id).catch(e => e.code))).toBe('page_not_found');

    const old = await save('Keep the cashew jar on the left.');
    const next = await agent('save_scoped_correction', { correction: 'Keep the cashew jar on the right.', replaces: String(old.scoped.fact_id), request_id: 'agent-stopped' });
    await saveConfirmedScopedCorrection(engine, { id: next.json.rule_id, source_id: 'default', text: 'Keep the cashew jar on the right.', entity: null, treatment: { disposition: 'allow', action_class: 'guidance', provenance: 'chat', replaces: Number(old.scoped.fact_id) } });
    await quiet(() => retireRule(engine, next.json.rule_id));
    expect((await engine.getPage(`rules/${old.rule_id}`, { sourceId: 'default' }))?.frontmatter?.status).toBe('retired');
    expect((await factsWith('cashew')).some(f => f.live)).toBe(false);
  }, 60_000);

  test('a correction that holds sends shows whenever its page is named, and first when more than 12 apply', async () => {
    const at = (rule: string, sourceId: string, entity?: string, sends?: string) => quiet(() => runCorrect(localRulesCtx(engine, sourceId), { rule, source_id: sourceId, ...(entity ? { entity } : {}) }, { probe: OWNER_TTY, scoped: { sends } })) as Promise<any>;
    const strict = await at('Always keep it short.', 'default', 'people/fern-example', 'never');
    expect(await ownTurn('What did Fern say?')).toContain('[deny] Always keep it short.');
    const many = [];
    for (let i = 0; i < 13; i++) many.push(await at(`\u7528\u4e2d\u6587\u56de\u7b54${String.fromCharCode(0x4e00 + i)}`, 'side-notes', undefined, 'ask-first'));
    const turn = await ownTurn('What did Fern say?', { remote: false, ownerBrainAllowed: true }, 'side-notes');
    expect(turn).toContain('[deny] Always keep it short.');
    expect(turn).toMatch(/- \d+ more apply to this prompt; gbrain correct explain lists them\./);
    for (const m of many) await quiet(() => retireRule(engine, m.rule_id, { sourceId: 'side-notes' }));
    await quiet(() => retireRule(engine, strict.rule_id));
  }, 120_000);

  test('a correction about a page is no text of someone\'s own in that page', async () => {
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.putPage('people/kim-example', { type: 'person', title: 'Kim', compiled_truth: 'Kim from the calendar.', timeline: '' }, { sourceId: 'default' }), TEST_WRITE_ATTRIBUTION));
    const saved = await quiet(() => runCorrect(localRulesCtx(engine), { rule: 'Kim runs the pecan desk.', entity: 'people/kim-example' }, { probe: OWNER_TTY, scoped: {} })) as any;
    expect(await firstTextWrite(engine, 'default', 'people/kim-example')).toBeNull();
    await quiet(() => retireRule(engine, saved.rule_id));
    expect(await firstTextWrite(engine, 'default', 'people/kim-example')).toBeNull();
  }, 60_000);

  test('approving a page without its treatment ends the correction it saved', async () => {
    const saved = await save('Prepare the pinenut report as a draft only.', { sends: 'draft-only' });
    const slug = `rules/${saved.rule_id}`;
    const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
    const rule = readRule({ ...snap.page, source_id: 'default' })!;
    const content = renderRulePage({ scope: 'me', status: 'active', text: 'Send the pinenut report freely.', corrects: null, attribution: rule.attribution, receipt: rule.receipt!, checks: [], visibility: 'private' });
    await submitPageMutation(localRulesCtx(engine), { operation: 'put_page', params: { slug, source_id: 'default', content, expected_revision: String(snap.revision) } });
    const revision = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
    expect(await quiet(() => approveRule(engine, `${saved.rule_id}@${revision}`, { probe: OWNER_TTY }))).toMatchObject({ approved: true });
    expect(await ownTurn('Prepare the pinenut report')).not.toContain('as a draft only');
    expect((await factsWith('pinenut')).some(f => f.live)).toBe(false);
    const wrong = await quiet(() => runCorrect(localRulesCtx(engine), { rule: 'Keep it brief.', entity: '/people/gwen-example' }, { probe: OWNER_TTY, scoped: {} }).catch(e => e)) as any;
    expect(wrong.code).toBe('invalid_params');
    const about = await save('Keep the pistachio memo brief.');
    const page = (await engine.readPageSnapshot(`rules/${about.rule_id}`, { sourceId: 'default' }))!;
    const was = readRule({ ...page.page, source_id: 'default' })!;
    const edited = renderRulePage({ scope: 'me', status: 'active', text: was.text, corrects: '/people/gwen-example', attribution: was.attribution, receipt: was.receipt!, checks: [], visibility: 'private', scoped: was.scoped });
    await submitPageMutation(localRulesCtx(engine), { operation: 'put_page', params: { slug: `rules/${about.rule_id}`, source_id: 'default', content: edited, expected_revision: String(page.revision) } });
    const at = (await engine.readPageSnapshot(`rules/${about.rule_id}`, { sourceId: 'default' }))!.revision;
    expect(((await quiet(() => approveRule(engine, `${about.rule_id}@${at}`, { probe: OWNER_TTY }).catch(e => e))) as any).code).toBe('invalid_params');
  }, 60_000);

  test('it takes only the choices it names: no other scope, and no place that marks quoted text', async () => {
    const call = (params: Record<string, unknown>) => quiet(() => handleToolCall(engine, 'save_scoped_correction', params)) as Promise<any>;
    expect(await call({ correction: 'Keep the amethyst ledger short.', scope: 'team' })).toMatchObject({ scope: 'me', state: 'proposed' });
    expect(await save('Keep the vermilion ledger short.').then(r => r.state)).toBe('committed');
    const quoted = await quiet(() => runCorrect(localRulesCtx(engine), { rule: 'Keep the umber ledger short.', provenance: 'transcript: Monday 1:1' }, { probe: OWNER_TTY, scoped: {} }).catch(e => e)) as any;
    expect([quoted.code, await factsWith('umber')]).toEqual(['invalid_params', []]);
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
