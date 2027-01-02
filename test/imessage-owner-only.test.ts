/**
 * Owner-only sources (access/owner-only.ts): an imessage source, and any source flagged `owner_only: true`, is read
 * only by the trusted local CLI and by credentials bound to the brain owner speaking for itself.
 *
 * 1. Protects: every other remote caller (another member, an unbound token, the owner's credential speaking for a
 *    shared room or a guest, an attested call linked to the owner) gets not_found for a page in an owner-only source
 *    (private or not), for pages and facts derived from one (recorded derivation inputs, followed transitively, and
 *    synthesized concepts), and for its timeline, through get_page, search, query, recall, list_pages, get_timeline and
 *    delta, under each operator relaxation alone and all together: granted-sources private pages and facts on the
 *    token, search.remote_private_pages visible, access.members_read_lineage, access.owner_reads_restricted and
 *    visibility.honor_aliases off. A remote write into an owner-only source from any credential but the owner's is
 *    refused like a page it may not see.
 * 2. Fails when: any of those callers sees a canary, or the owner, its delegate or the local CLI loses one.
 *    The relaxations run in test/imessage-owner-only-relaxations.test.ts and -relaxations-2, everything else here.
 * 3. Real seams: the imessage sync against a synthetic helper writes the pages; tokens minted by the token service and
 *    verified by the serve --http verifier, dispatched through MCP dispatch with remote: true, on a repo-less brain;
 *    embeddings stubbed.
 */
import { expect, test } from 'bun:test';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { OWNER_ONLY_FLAG, OWNER_ONLY_KINDS, ownerOnlyFactSql, ownerOnlyPageSql, type OwnerOnlyForm } from '../src/core/access/owner-only.ts';
import { v320 } from '../src/core/schema-migrations/v320-owner-only-lineage.ts';
import { ALL_CANARIES, CHAT_SLUG, describeOwnerOnlyBrain, FACT_DERIVED, FLAGGED, HIDDEN, IMSG, OPEN, OPEN_SRC, OWNER, pageText, TAKE_DERIVED, TIMELINE,
  TIMELINE_FANNED } from './helpers/owner-only-brain.ts';

describeOwnerOnlyBrain(brain => {
  const { tokens, call, seenBy, withoutSchemaVersion, derivedSeenBy } = brain;

  test('fixture control: the trusted local CLI reads every owner-only page, fact and timeline row', async () => {
    const local = (op: string, params: Record<string, unknown>, sourceId = OPEN_SRC) =>
      dispatchToolCall(brain.engine, op, params, { remote: false, sourceId }).then(o => o.content.map(c => c.text).join('\n'));
    for (const [key, h] of Object.entries(HIDDEN)) {
      const sourceId = key === 'chat' || key === 'plain' ? IMSG : key === 'flagged' ? FLAGGED : OPEN_SRC;
      expect({ key, seen: (await local('get_page', { slug: h.slug }, sourceId)).includes(h.canary) }).toEqual({ key, seen: true });
    }
    expect(await local('get_timeline', { slug: CHAT_SLUG }, IMSG)).toContain(TIMELINE);
    expect(await local('recall', { question: `Harbor ledger planning notes ${FACT_DERIVED}` })).toContain(FACT_DERIVED);
  }, 120_000);

  test('the owner and its delegate read the owner-only pages and facts remotely', async () => {
    for (const who of ['owner', 'delegate']) {
      const seen = new Set(Object.values(await seenBy(who)).flat());
      expect({ who, missing: ALL_CANARIES.filter(c => !seen.has(c)) }).toEqual({ who, missing: [] });
    }
  }, 240_000);

  test('a remote write into an owner-only source is refused for every credential but the owner\'s', async () => {
    const put = (who: string, sourceId: string, slug: string) => call(who, 'put_page', { slug, source_id: sourceId, content: pageText('Planted', 'canaryooplanted') });
    for (const [who, sourceId, slug] of [['bob-writes-messages', IMSG, HIDDEN.plain.slug], ['bob-writes-messages', IMSG, 'notes/planted'],
      ['unbound-writes-messages', IMSG, 'notes/planted'], ['bob-writes-flagged', FLAGGED, 'notes/planted']] as const) {
      const out = await put(who, sourceId, slug);
      expect({ who, slug, refused: out.isError, code: out.text.match(/"code": "([a-z_]+)"/)?.[1] }).toEqual({ who, slug, refused: true, code: 'page_not_found' });
      expect(out.text).not.toContain(HIDDEN.plain.canary);
    }
    // The control: the same credential writes its open source.
    expect((await put('bob', OPEN_SRC, 'notes/bob-wrote')).isError).toBe(false);
    expect((await dispatchToolCall(brain.engine, 'get_page', { slug: HIDDEN.plain.slug }, { remote: false, sourceId: IMSG })).content.map(c => c.text).join('\n')).toContain(HIDDEN.plain.canary);
    const own = await put('owner-writes-messages', IMSG, 'notes/owner-wrote');
    expect({ refused: own.isError, text: own.isError ? own.text : '' }).toEqual({ refused: false, text: '' });
  }, 120_000);
  test('the v320 functions mark exactly the owner-only rows, the fail-closed form marks every row, and the migration names the same kinds', async () => {
    const verdicts = async (table: 'pages' | 'facts', sql: (alias: string, form: OwnerOnlyForm) => string) => brain.engine.executeRaw<{ id: number; fn: boolean; closed: boolean }>(
      `SELECT r.id, ${sql('r', 'fn')} AS fn, ${sql('r', 'closed')} AS closed FROM ${table} r ORDER BY r.id`);
    const pages = await verdicts('pages', ownerOnlyPageSql);
    const facts = await verdicts('facts', ownerOnlyFactSql);
    const hiddenIds = (await brain.engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = ANY($1::text[])', [Object.values(HIDDEN).map(h => h.slug)])).map(r => r.id);
    const openId = (await brain.engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1 AND source_id = $2', [OPEN.slug, OPEN_SRC]))[0]!.id;
    expect(hiddenIds.length).toBe(Object.keys(HIDDEN).length);
    expect(pages.filter(r => hiddenIds.includes(r.id) && !r.fn)).toEqual([]);
    expect(pages.find(r => r.id === openId)?.fn).toBe(false);
    expect(facts.some(r => r.fn)).toBe(true);
    // Without the functions (a schema below v320, or none recorded) a brain holding an owner-only source hides every row.
    expect([...pages, ...facts].every(r => r.closed)).toBe(true);
    // The function's kinds and flag are frozen in the migration; a new owner-only kind needs a new migration.
    expect(v320.sql).toContain(`IN (${OWNER_ONLY_KINDS.map(k => `'${k}'`).join(', ')})`);
    expect(v320.sql).toContain(`config->>'${OWNER_ONLY_FLAG}' = 'true'`);
  }, 120_000);

  test('scorecard, calibration, the MCP-resolved count and write attribution leave out the derived take and timeline row for another member, and keep them for the owner', async () => {
    await brain.engine.executeRaw(`UPDATE takes SET weight = 0.85, resolved_at = now(), resolved_quality = 'correct', resolved_outcome = true, resolved_by = 'mcp:fixture' WHERE claim LIKE $1`, [`%${TAKE_DERIVED}%`]);
    for (const [name, member] of [['owner-admin', OWNER], ['bob-admin', 'bob-example']] as const) {
      const minted = await mintLegacyToken(brain.engine, { name, scopes: ['read', 'admin'], takesHolders: ['world'], sourceGrant: [OPEN_SRC, IMSG, FLAGGED] });
      tokens[name] = minted.token;
      await bindCredential(brain.engine, { kind: 'token', id: minted.id }, { member });
    }
    await brain.engine.executeRaw(`UPDATE access_tokens SET private_pages = 'granted_sources', private_facts = 'granted_sources'`);
    const fanned = Number((await brain.engine.executeRaw<{ id: number }>('SELECT id FROM timeline_entries WHERE summary LIKE $1', [`%${TIMELINE_FANNED}%`]))[0]!.id);
    const json = async (who: string, op: string, params: Record<string, unknown>) => {
      const out = await call(who, op, { source_id: OPEN_SRC, ...params });
      expect({ who, op, isError: out.isError }).toEqual({ who, op, isError: false });
      return JSON.parse(out.text) as Record<string, unknown>;
    };
    const numbers = async (who: string) => {
      const card = await json(who, 'takes_scorecard', {});
      const curve = await json(who, 'takes_calibration', {}) as unknown as Array<{ n: number }>;
      return { resolved: card.resolved, mcp_resolved: card.mcp_resolved, calibrated: curve.reduce((n, b) => n + Number(b.n ?? 0), 0) };
    };
    expect(await numbers('owner')).toEqual({ resolved: 1, mcp_resolved: 1, calibrated: 1 });
    expect(await numbers('bob')).toEqual({ resolved: 0, mcp_resolved: 0, calibrated: 0 });

    const attribute = (who: string, params: Record<string, unknown>) => call(who, 'get_write_attribution', { slug: OPEN.slug, ...params });
    for (const who of ['owner-admin', 'bob-admin']) expect({ who, isError: (await attribute(who, {})).isError }).toEqual({ who, isError: false });
    for (const params of [{ take: 1 }, { timeline: fanned }]) {
      expect({ params, isError: (await attribute('owner-admin', params)).isError }).toEqual({ params, isError: false });
      expect({ params, isError: (await attribute('bob-admin', params)).isError }).toEqual({ params, isError: true });
    }
  }, 120_000);

  test('find_contradictions leaves out the derived take for another member, and keeps it for the owner', async () => {
    const [take] = await brain.engine.executeRaw<{ id: number; row_num: number }>('SELECT id, row_num FROM takes WHERE claim LIKE $1', [`%${TAKE_DERIVED}%`]);
    const [chunk] = await brain.engine.executeRaw<{ id: number; chunk_text: string }>(`SELECT cc.id, cc.chunk_text FROM content_chunks cc JOIN pages p ON p.id = cc.page_id
      WHERE p.slug = $1 AND p.source_id = $2 ORDER BY cc.chunk_index LIMIT 1`, [OPEN.slug, OPEN_SRC]);
    const side = (o: Record<string, unknown>) => ({ slug: OPEN.slug, chunk_id: null, take_id: null, take_row_num: null, source_tier: 'curated', holder: null,
      effective_date: null, effective_date_source: null, ...o });
    const contradiction = { kind: 'intra_page_chunk_take', combined_score: 1, verdict: 'contradiction', severity: 'high', axis: 'harbor ledger', confidence: 0.9,
      resolution_kind: 'manual_review', resolution_command: 'gbrain get notes/open-plan',
      a: side({ chunk_id: Number(chunk!.id), text: chunk!.chunk_text }),
      b: side({ take_id: Number(take!.id), take_row_num: Number(take!.row_num), holder: 'world', text: `Harbor ledger planning notes ${TAKE_DERIVED}` }) };
    await brain.engine.writeContradictionsRun({ run_id: 'owner-only-run', judge_model: 'fixture', prompt_version: 'fixture', queries_evaluated: 1, queries_with_contradiction: 1,
      total_contradictions_flagged: 1, wilson_ci_lower: 0, wilson_ci_upper: 1, judge_errors_total: 0, cost_usd_total: 0, duration_ms: 1, source_tier_breakdown: {},
      report_json: { per_query: [{ query: 'harbor ledger', contradictions: [contradiction] }] } } as never);
    const seen = async (who: string) => (await call(who, 'find_contradictions', { source_id: OPEN_SRC, limit: 100 })).text.includes(TAKE_DERIVED);
    expect({ owner: await seen('owner'), bob: await seen('bob') }).toEqual({ owner: true, bob: false });
  }, 120_000);

  test('the owner\'s own remote callers (a bound legacy token, a bound client_credentials client with no holders list) read the derived take and timeline row, also with no readable schema version', async () => {
    for (const who of ['owner', 'owner-client']) expect({ who, seen: await derivedSeenBy(who) }).toEqual({ who, seen: [TIMELINE_FANNED, TAKE_DERIVED] });
    await withoutSchemaVersion(async () => {
      for (const who of ['owner', 'owner-client']) expect({ who, seen: await derivedSeenBy(who) }).toEqual({ who, seen: [TIMELINE_FANNED, TAKE_DERIVED] });
      expect(await seenBy('bob')).toEqual({});
      // The closed form is in effect: even the open page is owner-only for another member, and the owner still reads it.
      expect((await call('bob', 'get_page', { slug: OPEN.slug })).text).not.toContain(OPEN.canary);
      expect((await call('owner-client', 'get_page', { slug: OPEN.slug })).text).toContain(OPEN.canary);
    });
  }, 240_000);

  test('rows on an open page derived from owner-only data stay hidden from other callers after their origin is deleted, and the owner\'s remote callers keep them', async () => {
    await brain.engine.deletePage(CHAT_SLUG, { sourceId: IMSG });
    await brain.engine.executeRaw('DELETE FROM facts WHERE source_id = $1', [IMSG]);
    expect(await seenBy('bob')).toEqual({});
    for (const who of ['owner', 'owner-client']) expect({ who, seen: await derivedSeenBy(who) }).toEqual({ who, seen: [TIMELINE_FANNED, TAKE_DERIVED] });
    await withoutSchemaVersion(async () => {
      expect(await seenBy('bob')).toEqual({});
      expect((await call('bob', 'get_page', { slug: OPEN.slug })).text).not.toContain(OPEN.canary);
      for (const who of ['owner', 'owner-client']) expect({ who, seen: await derivedSeenBy(who) }).toEqual({ who, seen: [TIMELINE_FANNED, TAKE_DERIVED] });
    });
  }, 240_000);
});
