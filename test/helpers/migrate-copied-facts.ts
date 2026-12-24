import type { BrainEngine } from '../../src/core/engine.ts';
import { renderFactsTable } from '../../src/core/facts-fence.ts';
import { drainProjections, queuePageProjection } from '../../src/core/page-state/projections.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { privateLinkOriginFilterForCaller, privatePagesFilterForCaller, privateTimelineEventFilterForCaller, withCallerAccess, withSchemaVersion } from '../../src/core/search/private-visibility.ts';
import { deleteSourceRow } from '../../src/core/source-delete.ts';

const page = (frontmatter: Record<string, unknown> = {}, type = 'note') => ({ type, title: 'Note', compiled_truth: 'body', timeline: '', frontmatter });
const PRIVATE = { visibility: 'private' }, ALICE = { readable_by: ['member:alice-example'] }, BOB = { readable_by: ['member:bob-example'] };
const GONE = ['notes/public-gone', 'notes/private-gone', 'notes/bob-gone', 'notes/aliased-gone'];

/** Pages of every kind, some deleted, and rows of every kind that belong to one, were made from one or name one. */
export async function seedRelatedRows(source: BrainEngine): Promise<void> {
  const fact = async (text: string, entity: string, columns: Record<string, string> = {}): Promise<string> => {
    const { id } = await source.insertFact({ fact: text, kind: 'fact', entity_slug: entity, visibility: 'world', source: 'test' }, { source_id: 'default' });
    for (const [column, value] of Object.entries(columns)) await source.executeRaw(`UPDATE facts SET ${column} = $1 WHERE id = $2`, [value, id]);
    return String(id);
  };
  const idOf = async (slug: string) => String((await source.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [slug]))[0]!.id);
  const derive = async (table: string, id: string, input: string) => source.executeRaw(
    `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ($1, $2, 'pages', $3, 'default')`, [table, id, input]);

  await source.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('mine', 'mine', '{"owner_only": true}'), ('mine-gone', 'mine-gone', '{"owner_only": true}')`);
  for (const [slug, frontmatter] of [['notes/public', {}], ['notes/other', {}], ['notes/private', PRIVATE], ['notes/alice', ALICE], ['notes/bob', BOB], ['memory/members/alice-example', ALICE],
    ['notes/public-gone', {}], ['notes/private-gone', PRIVATE], ['notes/bob-gone', BOB], ['notes/aliased-gone', { private: true }]] as const) await source.putPage(slug, page(frontmatter));
  await source.executeRaw(`INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'notes/old-name', 'notes/private')`);
  await source.executeRaw(`INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ('default', 'notes/older-name', 'notes/bob-gone')`);

  for (const slug of ['notes/public', 'notes/private', 'notes/alice', 'notes/bob', 'memory/members/alice-example', ...GONE]) await fact(`about ${slug}`, slug);
  for (const holder of ['notes/public', 'notes/private', 'notes/alice', 'memory/members/alice-example']) {
    for (const gone of GONE) {
      await fact(`about ${gone}, held on ${holder}`, gone, { source_markdown_slug: holder });
      await fact(`about ${holder}, held on ${gone}`, holder, { source_markdown_slug: gone });
      await fact(`about ${holder}, written with ${gone}`, holder, { source: 'mcp:put_page', source_session: `put_page:${gone}` });
      await fact(`private, about ${gone}, held on ${holder}`, gone, { source_markdown_slug: holder, visibility: 'private' });
    }
  }
  for (const origin of ['notes/old-name', 'notes/older-name']) await fact(`written with ${origin}`, 'notes/public', { source: 'mcp:put_page', source_session: `put_page:${origin}` });
  for (const input of ['notes/private', 'notes/private-gone', 'notes/public']) await derive('facts', await fact(`made from ${input}`, 'notes/public'), await idOf(input));
  await source.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('facts', $1, 'default', 'test')`, [await fact('held for a check', 'notes/public')]);

  for (const [slug, frontmatter, type] of [['made/of-private-gone', { derived_from: 'notes/private-gone' }], ['made/of-bob-gone', { derived_from: ['notes/bob-gone'] }], ['made/of-public', { derived_from: 'notes/public' }],
    ['made/of-older-name', { derived_from: 'notes/older-name' }], ['made/atom', { visibility: 'world', source_slug: 'notes/private-gone' }, 'atom'], ['made/concept', { synthesized_by: 'test' }, 'concept'],
    ['made/of-mine', {}], ['made/of-mine-gone', {}]] as const) await source.putPage(slug, page(frontmatter, type));
  await source.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source) VALUES ($1, $2, 'synthesized_from', '', 'concept-provenance')`, [await idOf('made/concept'), await idOf('notes/bob-gone')]);
  for (const id of ['mine', 'mine-gone']) {
    await source.putPage(`${id}/secret`, page(), { sourceId: id });
    await derive('pages', await idOf(`made/of-${id}`), await idOf(`${id}/secret`));
    await derive('facts', await fact(`made from ${id}`, 'notes/public'), await idOf(`${id}/secret`));
    await source.addTimelineEntry('notes/public', { date: '2026-01-05', source: 'test', summary: `made from ${id}`, detail: '' });
    await derive('timeline_entries', String((await source.executeRaw<{ id: number }>('SELECT id FROM timeline_entries WHERE summary = $1', [`made from ${id}`]))[0]!.id), await idOf(`${id}/secret`));
  }
  await deleteSourceRow(source, 'mine-gone');

  await source.addTimelineEntry('notes/private-gone', { date: '2026-01-02', source: 'test', summary: 'entry on a deleted page', detail: '' });
  await source.executeRaw(`INSERT INTO timeline_entries (page_id, event_page_id, date, source, summary, detail)
    SELECT k.id, e.id, '2026-01-03', 'life-chronicle:event:notes/private-gone', 'entry from a deleted page', '' FROM pages k, pages e WHERE k.slug = 'notes/public' AND e.slug = 'notes/private-gone'`);
  await source.addTag('notes/private-gone', 'kept-tag');
  await source.putRawData('notes/private-gone', 'test', { deleted: true }, { sourceId: 'default' });
  await source.addLink('notes/public', 'notes/private-gone', 'to a deleted page', 'mentions', 'manual');
  await source.addLink('notes/private-gone', 'notes/public', 'from a deleted page', 'mentions', 'manual');
  await source.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, origin_field)
    SELECT f.id, t.id, 'mentions', 'written on a deleted page', 'frontmatter', o.id, 'related' FROM pages f, pages t, pages o WHERE f.slug = 'notes/public' AND t.slug = 'notes/other' AND o.slug = 'notes/private-gone'`);
  for (const slug of GONE) await source.softDeletePage(slug);
}

const RESTRICTED = { hidePrivate: true, restricted: true, owner: false, identity: [] as string[] };
const READERS = {
  anyone: RESTRICTED,
  alice: { ...RESTRICTED, identity: ['member:alice-example'] },
  'alice, labelled pages only': { ...RESTRICTED, identity: ['member:alice-example'], labelledOnly: true, lineage: true },
  bob: { ...RESTRICTED, identity: ['member:bob-example'] },
  'private pages granted': { ...RESTRICTED, privateReadableSources: ['default'] },
  'private pages shown': { ...RESTRICTED, hidePrivate: false },
  'private facts granted': { ...RESTRICTED, privateFactSources: ['default'] },
};

/** Every row each kind of reader gets, and what the owner's own list shows. */
export async function readAsEveryone(engine: BrainEngine): Promise<Record<string, string[]>> {
  const version = Number(await engine.getConfig('version')), result: Record<string, string[]> = {};
  const slugs = (await engine.executeRaw<{ slug: string }>('SELECT DISTINCT entity_slug AS slug FROM facts ORDER BY 1')).map((row) => row.slug);
  for (const [name, access] of Object.entries(READERS)) {
    result[name] = await withCallerAccess(access, () => withSchemaVersion(version, async () => {
      const seen: string[] = [];
      for (const slug of slugs) for (const row of await engine.listFactsByEntity('default', slug, { visibility: ['world'], excludePrivate: true, eligibility: {} })) seen.push(`fact: ${row.fact}`);
      const own = (alias: string) => `${alias}.deleted_at IS NULL AND ${privatePagesFilterForCaller(alias)}`;
      for (const [kind, sql] of Object.entries({
        page: `SELECT p.slug AS row FROM pages p WHERE ${own('p')}`,
        entry: `SELECT te.summary AS row FROM timeline_entries te JOIN pages p ON p.id = te.page_id WHERE ${own('p')} AND ${privateTimelineEventFilterForCaller('te')}`,
        raw: `SELECT p.slug AS row FROM raw_data r JOIN pages p ON p.id = r.page_id WHERE ${own('p')}`,
        link: `SELECT l.context AS row FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE ${own('f')} AND ${own('t')} AND ${privateLinkOriginFilterForCaller('l')}`,
      })) for (const { row } of await engine.executeRaw<{ row: string }>(sql)) seen.push(`${kind}: ${row}`);
      return seen.sort();
    }));
  }
  result.owner = [];
  for (const slug of slugs) for (const row of await engine.listFactsByEntity('default', slug)) result.owner.push(row.fact);
  result.owner.sort();
  return result;
}

/** Everything stored about facts and pages, whoever may read it. */
export async function storedRows(engine: BrainEngine): Promise<Record<string, unknown[]>> {
  return {
    facts: await engine.executeRaw('SELECT id::text AS id, fact, visibility FROM facts ORDER BY id'),
    pages: await engine.executeRaw('SELECT source_id, slug, deleted_at::text AS deleted_at FROM pages ORDER BY 1, 2'),
    tags: await engine.executeRaw('SELECT p.slug, t.tag FROM tags t JOIN pages p ON p.id = t.page_id ORDER BY 1, 2'),
    raw: await engine.executeRaw('SELECT p.slug, r.source FROM raw_data r JOIN pages p ON p.id = r.page_id ORDER BY 1, 2'),
    entries: await engine.executeRaw('SELECT p.slug, e.slug AS event, t.summary FROM timeline_entries t JOIN pages p ON p.id = t.page_id LEFT JOIN pages e ON e.id = t.event_page_id ORDER BY 3'),
    lineage: await engine.executeRaw(`SELECT d.derived_table, COALESCE(dp.slug, f.fact, e.summary) AS derived, i.slug AS input, i.deleted_at IS NOT NULL AS deleted FROM derivation_inputs d
      JOIN pages i ON d.input_table = 'pages' AND i.id::text = d.input_id LEFT JOIN pages dp ON d.derived_table = 'pages' AND dp.id::text = d.derived_id
      LEFT JOIN facts f ON d.derived_table = 'facts' AND f.id::text = d.derived_id LEFT JOIN timeline_entries e ON d.derived_table = 'timeline_entries' AND e.id::text = d.derived_id ORDER BY 1, 2, 3`),
    links: await engine.executeRaw('SELECT f.slug AS a, t.slug AS b, l.context, o.slug AS origin FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id LEFT JOIN pages o ON o.id = l.origin_page_id ORDER BY 1, 2, 3'),
  };
}

/** Two takes and an attachment on a page that stays and on one that is deleted, and what the command says about the second. */
export async function seedTakesAndFiles(source: BrainEngine): Promise<void> {
  for (const slug of ['notes/kept', 'notes/gone']) {
    const { id } = await source.putPage(slug, page());
    await source.addTakesBatch([1, 2].map((row_num) => ({ page_id: id, row_num, claim: `claim ${row_num} on ${slug}`, kind: 'take', holder: 'people/alice-example' })));
    await source.executeRaw("INSERT INTO files (source_id, page_id, page_slug, filename, storage_path, content_hash) VALUES ('default', $1, $2, 'a.pdf', $3, 'hash')", [id, slug, `${slug}/a.pdf`]);
  }
  await source.softDeletePage('notes/gone');
}
export const LEFT_BEHIND = "2 take(s) and 1 attachment(s) on them don't. Those stay in the old database";
export const takesAndFiles = async (engine: BrainEngine) =>
  (await engine.executeRaw<{ takes: number; files: number }>('SELECT (SELECT count(*)::int FROM takes) AS takes, (SELECT count(*)::int FROM files) AS files'))[0];

/** The mark that closes every derived page and row of a brain, those made later too. */
export async function seedWholeBrainMark(source: BrainEngine): Promise<void> {
  await source.executeRaw('SELECT gbrain_owner_only_hold()');
  await source.executeRaw("INSERT INTO owner_only_marks (row_table, row_id) VALUES ('*', 'row_security')");
  await source.putPage('notes/open', page());
  await source.putPage('concepts/before', page({}, 'concept'));
}
/** What a stranger sees once a concept page is made after the move. */
export async function afterNewConcept(engine: BrainEngine): Promise<string[]> {
  await engine.putPage('concepts/after', page({}, 'concept'));
  return (await readAsEveryone(engine)).anyone!;
}

/** A fact at every level of trust, each with where it came from, and one that another replaced. */
export async function seedTrustedFacts(source: BrainEngine): Promise<void> {
  for (const tier of ['user_confirmed', 'operator_curated', 'tool_observed', 'agent_written', 'unknown', 'external_untrusted']) {
    await source.transaction(async (tx) => {
      await tx.executeRaw("SELECT set_config('gbrain.write_trust_backfill', 'on', true), set_config('gbrain.write_trust_promotion', 'user_confirmed', true)");
      await tx.executeRaw(`INSERT INTO facts (source_id, fact, kind, source, trust_tier, write_origin, source_window) VALUES ('default', $1, 'fact', 'test', $1, $2::text::jsonb, '{"from": [1, 2]}')`,
        [tier, JSON.stringify({ op: 'remember', by: { tier } })]);
      await tx.executeRaw("UPDATE facts SET superseded_by = (SELECT max(id) FROM facts), expired_at = '2026-01-01' WHERE fact = 'operator_curated' AND $1 = 'tool_observed'", [tier]);
    });
  }
}
export const trustOfFacts = (engine: BrainEngine) =>
  engine.executeRaw('SELECT fact, trust_tier, write_origin, source_window, superseded_by::int AS by, expired_at IS NOT NULL AS expired FROM facts ORDER BY id');

const LEVELS = ['user_confirmed', 'operator_curated', 'tool_observed', 'agent_written', 'unknown', 'external_untrusted'] as const;
/** Gives a page a level of trust and an origin, as its owner's decision would. */
export const setPageTrust = (engine: BrainEngine, slug: string, tier: string) => engine.transaction(async (tx) => {
  await tx.executeRaw("SELECT set_config('gbrain.write_trust_backfill', 'on', true), set_config('gbrain.write_trust_promotion', 'user_confirmed', true)");
  await tx.executeRaw('UPDATE pages SET trust_tier = $2, write_origin = $3::text::jsonb WHERE slug = $1', [slug, tier, JSON.stringify({ op: 'put_page', by: { tier } })]);
});
/** A page at every level of trust, and one in the trash. */
export async function seedTrustedPages(source: BrainEngine): Promise<void> {
  for (const tier of LEVELS) {
    await source.putPage(`notes/${tier}`, page());
    await setPageTrust(source, `notes/${tier}`, tier);
  }
  await source.putPage('notes/confirmed-gone', page());
  await source.softDeletePage('notes/confirmed-gone');
  await setPageTrust(source, 'notes/confirmed-gone', 'user_confirmed');
  await source.executeRaw("UPDATE pages SET content_hash = NULL WHERE slug = 'notes/operator_curated'");
}
/** What is stored about each page's trust, and the pages a remote caller gets who asks for confirmed ones only. */
export async function trustOfPages(engine: BrainEngine): Promise<{ stored: unknown[]; confirmed: string[] }> {
  const context = { engine, config: { engine: engine.kind }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: true, sourceId: 'default',
    auth: { token: 't', clientId: 'c', scopes: ['read'], sourceId: 'default' } };
  const confirmed: string[] = [];
  for (const slug of [...LEVELS.map((tier) => `notes/${tier}`), 'notes/confirmed-gone']) {
    if (await operationsByName.get_page!.handler(context as never, { slug, min_trust: 'user_confirmed' }).then(() => true, () => false)) confirmed.push(slug);
  }
  return { confirmed, stored: await engine.executeRaw(`SELECT slug, trust_tier, write_origin, date_trunc('milliseconds', updated_at)::text AS updated, deleted_at IS NOT NULL AS deleted,
    text_projection_revision IS NOT DISTINCT FROM knowledge_revision AS sealed FROM pages ORDER BY slug`) };
}

/** Confirmed pages that also hold facts an agent wrote: a short one, and one whose facts take several chunks. */
export async function seedConfirmedPagesWithAgentFacts(source: BrainEngine): Promise<void> {
  for (const [slug, count] of [['notes/short', 1], ['notes/long', 60]] as const) {
    const facts = Array.from({ length: count }, (_, i) => ({ rowNum: i + 1, claim: `${slug.slice(6)} agent claim ${i + 1}, ${'widget-co ships crates '.repeat(4)}zebra`, kind: 'fact' as const, confidence: 0.5,
      visibility: 'world' as const, notability: 'low' as const, source: 'test', active: true }));
    await source.putPage(slug, { ...page(), compiled_truth: `Transfers need dual approval.\n\n## Facts\n\n${renderFactsTable(facts)}\n` });
    await setPageTrust(source, slug, 'user_confirmed');
    for (const fact of facts) await source.transaction(async (tx) => {
      await tx.executeRaw("SELECT set_config('gbrain.write_trust_backfill', 'on', true)");
      await tx.executeRaw(`INSERT INTO facts (source_id, fact, kind, source, trust_tier, visibility, source_markdown_slug, row_num, entity_slug) VALUES ('default', $1, 'fact', 'test', 'agent_written', 'world', $2, $3, $2)`,
        [fact.claim, slug, fact.rowNum]);
    });
    await queuePageProjection(source, 'default', slug, 'trust_tier_changed');
  }
  await drainProjections(source);
}
/** The stored chunks, and what a remote caller finds who asks for confirmed text only. */
export async function confirmedText(engine: BrainEngine): Promise<{ chunks: unknown[]; approval: string[]; zebra: string[]; waiting: number }> {
  const context = { engine, config: { engine: engine.kind }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: true, sourceId: 'default',
    auth: { token: 't', clientId: 'c', scopes: ['read'], sourceId: 'default' } };
  const find = async (query: string) => [...new Set((await operationsByName.search!.handler(context as never, { query, match: 'keyword', min_trust: 'user_confirmed' }) as Array<{ slug: string }>).map((row) => row.slug))].sort();
  return {
    chunks: await engine.executeRaw('SELECT p.slug, c.chunk_index, c.chunk_text FROM content_chunks c JOIN pages p ON p.id = c.page_id ORDER BY 1, 2'),
    approval: await find('dual approval'), zebra: await find('zebra'),
    waiting: (await engine.executeRaw('SELECT 1 FROM page_projection_jobs')).length,
  };
}

const setFactTrust = (engine: BrainEngine, tier: string) => engine.transaction(async (tx) => {
  await tx.executeRaw("SELECT set_config('gbrain.write_trust_backfill', 'on', true), set_config('gbrain.write_trust_promotion', 'user_confirmed', true)");
  await tx.executeRaw('UPDATE facts SET trust_tier = $1', [tier]);
});
const rebuildPagesWithFacts = async (engine: BrainEngine) => {
  for (const slug of ['notes/short', 'notes/long']) await queuePageProjection(engine, 'default', slug, 'trust_tier_changed');
  await drainProjections(engine);
};
/** Confirms every fact on those pages, and takes that back while the next move runs, once it has read how far the pages are trusted. */
export async function lowerFactsDuringMove(source: BrainEngine, tier: string): Promise<void> {
  await seedConfirmedPagesWithAgentFacts(source);
  await setFactTrust(source, 'user_confirmed');
  await rebuildPagesWithFacts(source);
  const run = source.executeRaw;
  source.executeRaw = async function (this: BrainEngine, ...call: Parameters<typeof run>) {
    const rows = await run.apply(this, call);
    if (/'slug', slug, 'hash'/.test(call[0])) { source.executeRaw = run; await setFactTrust(source, tier); await rebuildPagesWithFacts(source); }
    return rows;
  } as typeof run;
}

/** Saves a fact and deletes it for good, so only the counter knows its number. */
export async function goneFactId(engine: BrainEngine): Promise<number> {
  const { id } = await engine.insertFact({ fact: 'deleted for good', kind: 'fact', source: 'test' }, { source_id: 'default' });
  await engine.executeRaw('DELETE FROM facts WHERE id = $1', [id]);
  return id;
}
export const newFactId = async (engine: BrainEngine) => (await engine.insertFact({ fact: 'a new fact', kind: 'fact', source: 'test' }, { source_id: 'default' })).id;
