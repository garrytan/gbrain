/** A small made-up brain with a row of every kind `gbrain engine copy` brings over, written as SQL so that no save path decides what is in it. */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';

export const FENCED = `Alice works at Acme.

## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | Alice works at Acme | fact | 0.9 | world | medium | 2026-01-01 |  | test |  |
| 2 | Alice wants to leave quietly | fact | 0.9 | private | medium | 2026-01-01 |  | test |  |
<!--- gbrain:facts:end -->
`;
const TAKES = `He builds bridges.

## Takes

<!--- gbrain:takes:begin -->
| # | claim | kind | who | weight | since | source |
|---|-------|------|-----|--------|-------|--------|
| 1 | The bridge will hold | bet | world | 0.6 | 2026-02 | test |
| 2 | The bridge will fall quietly | bet | people/bob | 0.4 | 2026-02 | test |
<!--- gbrain:takes:end -->
`;
/** Numbers that JavaScript rounds, among some that it doesn't. */
export const LONG_NUMBERS = '{"id": 1234567890123456789, "of": [{"deep": -9223372036854775807}, 9007199254740991], "half": 1.50, "huge": 1e30, "said": "a \\"12345678901234567891\\" b", "share": 0.12345678901234567891, "rating": 12345678901234567890}';
/** What a file and the Rust engine say of them. */
export const LONG_NUMBERS_SAID = { id: '1234567890123456789', of: [{ deep: '-9223372036854775807' }, 9007199254740991], half: 1.5, huge: 1e30, said: 'a "12345678901234567891" b', share: '0.12345678901234567891', rating: '12345678901234567890' };
const PIECES = ['# Long\n\nThe first half.\n', 'The second half, with an ü.\n', '- 2026-02-01 | It was long.\n'];
const vector = (dims: number, at: number) => `[${Array.from({ length: dims }, (_, i) => (i === at ? 0.6 : i === at + 1 ? 0.8 : 0)).join(',')}]`;

/** Returns the numbers of the pages by slug. */
export async function fillBrain(engine: BrainEngine, more = 0): Promise<Record<string, number>> {
  const run = (sql: string, params: unknown[] = []) => engine.executeRaw<Record<string, unknown>>(sql, params);
  const [{ dims }] = await run("SELECT atttypmod AS dims FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = 'embedding'") as [{ dims: number }];
  await run("INSERT INTO config (key, value) VALUES ('access.owner_member', 'alice') ON CONFLICT (key) DO UPDATE SET value = excluded.value");
  await run("INSERT INTO access_members (id, email, display_name) VALUES ('alice', 'alice@example.com', 'Alice'), ('bob', 'bob@example.com', 'Bob')");
  await run("INSERT INTO access_members (id, disabled_at) VALUES ('charlie-example', '2026-01-01Z')");
  // Somebody whose name is `owner`, and who isn't the brain's owner.
  await run("INSERT INTO access_members (id) VALUES ('owner')");
  await run("INSERT INTO access_groups (id) VALUES ('team')");
  await run("INSERT INTO access_group_members (group_id, member_id) VALUES ('team', 'bob')");
  await run(`INSERT INTO sources (id, name, config, archived) VALUES ('hers', 'hers', '{"private_to": "alice"}', false), ('ledger', 'ledger', '{"federated": true, "owner_only": true}', false),
    ('alone', 'alone', '{}', false), ('work', 'work', '{"federated": true}', false), ('old', 'old', '{"federated": true}', true), ('desk', 'desk', '{"federated": true}', false),
    ('shelf', 'shelf', '{"federated": true}', false), ('bench', 'bench', '{"federated": true}', false), ('till', 'till', '{"federated": true}', false)`);
  await run("INSERT INTO access_member_sources (member_id, source_id) VALUES ('bob', 'work'), ('bob', 'desk'), ('bob', 'shelf'), ('bob', 'bench'), ('owner', 'till')");
  const page = async (source: string, slug: string, truth: string, fields = '{}', timeline = '', type = 'note') => {
    const [row] = await run(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, content_hash, trust_tier, chunker_version) VALUES ($1, $2, $3, $4, $5, $6, $7::text::jsonb, $8, 'agent_written', 4) RETURNING id`,
      [source, slug, type, slug.split('/').at(-1), truth, timeline, fields, createHash('sha256').update(truth).digest('hex')]);
    ids[`${source}/${slug}`] = ids[slug] = Number(row!.id);
    return Number(row!.id);
  };
  const ids: Record<string, number> = {};
  const alice = await page('default', 'people/alice-example', FENCED, '{"rating": 7, "tags": ["x"]}', '- 2026-01-02 | Met Alice.\n', 'person');
  const acme = await page('default', 'companies/acme-example', 'Acme makes harbour cranes.', '{}', '', 'company');
  const secret = await page('default', 'meetings/secret', 'Nobody may know about the lighthouse.', '{"visibility": "private"}', '', 'meeting');
  const exact = await page('default', 'notes/exact', 'It was counted.', LONG_NUMBERS);
  await page('default', 'notes/numbers', 'It was counted too.', LONG_NUMBERS);
  await run("INSERT INTO page_versions (page_id, compiled_truth, timeline, frontmatter, title, type) VALUES ($1, 'It was counted once.', '', $2::text::jsonb, 'exact', 'note')", [exact, LONG_NUMBERS]);
  // A name that no file can have as it is.
  await page('default', 'notes/what?', 'A question.');
  // Some readers of lines end one here too: in a title, a text, a fact, a tag and an entry, and in names, with which a page has no file.
  const cut = await page('default', 'notes/cut', 'One half\u2028and the other.\u2029\nAnd more.', '{"about": "a\u2028b\u2029c"}', '- 2026-01-03 | Cut\u2028in two.\n');
  await run("INSERT INTO tags (page_id, tag) VALUES ($1, 'cut\u2028tag')", [cut]);
  await run('UPDATE pages SET title = $2 WHERE id = $1', [cut, 'Cut\u2028in\u2029three']);
  await page('default', 'notes/line\u2028cut', 'No file has this name.');
  await page('default', 'notes/line\u2029cut', '---\u2028---');
  const labelled = await page('default', 'notes/labelled', 'Marked with another word: submarine.', '{"confidentiality": "Secret"}');
  const gone = await page('default', 'notes/deleted', 'Was here.');
  await run('UPDATE pages SET deleted_at = now() WHERE id = $1', [gone]);
  const salary = await page('work', 'notes/salary', 'What Bob may not read about the payroll.', '{"visibility": "private"}');
  for (const source of ['hers', 'ledger', 'alone', 'work', 'old', 'desk']) await page(source, 'notes/plan', `The plan in ${source} is about zebras.`);
  // Bob's own folders with nothing private but what search never shows him: a row in a page, a version for somebody else, and one of a stranger called `owner`.
  await page('shelf', 'notes/fenced', FENCED);
  const bench = await page('bench', 'notes/plan', 'The bench is painted.');
  await run(`INSERT INTO page_versions (page_id, compiled_truth, timeline, frontmatter, title, type) VALUES ($1, 'Only Alice reads of the parachute.', '', '{"readable_by": ["member:alice"]}', 'Plan', 'note')`, [bench]);
  await page('till', 'notes/till', 'The till is short.', '{"visibility": "private"}');
  const long = await page('default', 'notes/long', 'x');
  await run(`UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, truth_lead = 'Long', body_bytes = $2, truth_bytes = $3, body_generation = 3 WHERE id = $1`,
    [long, Buffer.byteLength(PIECES.join('')), Buffer.byteLength(PIECES[0]! + PIECES[1]!)]);
  for (const [i, text] of PIECES.entries()) {
    const sha = createHash('sha256').update(text).digest('hex');
    await run(`INSERT INTO page_segment_texts (source_id, sha256, byte_len, line_count, body) VALUES ('default', decode($1, 'hex'), $2, 1, convert_to($3, 'UTF8'))`, [sha, Buffer.byteLength(text), text]);
    await run(`INSERT INTO page_body_manifest (page_id, occurrence_id, gen_from, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, static_proj_bytes, static_proj_lines, hash_state)
      VALUES ($1, $2::int, 1, $2::int, $3, 'default', decode($4, 'hex'), $5, $6, 0, 1, 'blank', '{}', 0, 0, ''::bytea)`, [long, i, i === 2 ? 'timeline' : 'truth', sha, Buffer.byteLength(PIECES.slice(0, i).join('')), Buffer.byteLength(text)]);
  }
  await run(`INSERT INTO page_body_manifest (page_id, occurrence_id, gen_from, gen_to, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, static_proj_bytes, static_proj_lines, hash_state)
    SELECT page_id, 9, 1, 3, 9, region, source_id, sha256, 0, byte_len, 0, 1, cut_kind, entry_state, 0, 0, hash_state FROM page_body_manifest WHERE page_id = $1 AND occurrence_id = 0`, [long]);

  const chunk = (id: number, index: number, text: string, embedding: string | null) => run(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, embedding, embedded_at) VALUES ($1, $2, $3, 'compiled_truth', $4::text::vector, now())`, [id, index, text, embedding]);
  await chunk(alice, 0, 'Alice works at Acme.', vector(dims, 0));
  // A row that was opened in the text and whose fact is still private, and a passage that was cut before private rows were taken out first.
  const held = await page('default', 'people/held', FENCED.replaceAll('Alice', 'Zed').replace('| private |', '| world |'));
  await chunk(held, 0, FENCED.replaceAll('Alice', 'Zed'), vector(dims, 9));
  const older = await page('default', 'notes/older', FENCED.replaceAll('Alice', 'Yan'));
  await run('UPDATE pages SET chunker_version = 3 WHERE id = $1', [older]);
  await chunk(older, 0, 'Yan wants to leave quietly', vector(dims, 11));
  await chunk(alice, 2, 'Met Alice.', vector(dims, 3));
  await chunk(acme, 0, 'Acme makes harbour cranes.', vector(dims, 5));
  await chunk(secret, 0, 'Nobody may know about the lighthouse.', vector(dims, 7));
  await chunk(salary, 0, 'What Bob may not read about the payroll.', vector(dims, 13));
  await chunk(labelled, 0, 'Marked with another word: submarine.', `[${Array(dims).fill(0).join(',')}]`);
  // Made from something purged since, and a page whose passages are still those of its older text.
  const remade = await page('default', 'notes/remade', 'A purged page said there is a windmill.');
  await chunk(remade, 0, 'A purged page said there is a windmill.', vector(dims, 15));
  await run("INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'input_purged')", [String(remade)]);
  const changed = await page('default', 'notes/changed', 'Nothing to see here.');
  await chunk(changed, 0, 'There was an orchard here.', vector(dims, 17));
  const diary = await page('default', 'notes/diary', 'Nothing in it.', '{"visibility": "private"}');
  await chunk(diary, 0, 'A word taken out: sextant.', vector(dims, 21));
  // What came from outside, in a brain that is set to read none of it.
  await run("INSERT INTO config (key, value) VALUES ('trust.read_policy', 'filter')");
  const outside = await page('default', 'notes/outside', 'The marzipan is in the shed.');
  await chunk(outside, 0, 'The marzipan is in the shed.', vector(dims, 23));
  await run("UPDATE pages SET trust_tier = 'external_untrusted' WHERE id = $1", [outside]);
  await run('INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, body_generation, occurrence_id) VALUES ($1, 0, $2, $3, 3, 0)', [long, 'The first half.', 'compiled_truth']);
  await run('INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, body_generation, occurrence_id) VALUES ($1, 1, $2, $3, 1, 9)', [long, 'An older half.', 'compiled_truth']);

  await run(`INSERT INTO page_versions (page_id, compiled_truth, timeline, frontmatter, title, type, change_reason) VALUES ($1, 'Alice was at Widget.', NULL, '{}', 'Alice', 'person', 'moved'),
    ($1, 'Alice has a secret plan.', '', '{"visibility": "private"}', 'Alice', 'person', NULL), ($1, $2, '', '{}', 'Alice', 'person', NULL)`, [alice, FENCED]);
  await run(`INSERT INTO page_versions (page_id, frontmatter, title, type, body_storage, body_generation, body_bytes) VALUES ($1, '{}', 'Long', 'note', 'segmented', 3, $2), ($1, '{}', 'Long', 'note', 'segmented', 2, 7)`, [long, Buffer.byteLength(PIECES.join(''))]);
  await run(`INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, link_kind, assertion_tense) VALUES ($1, $2, 'works_at', 'Alice works at Acme.', 'markdown', 'plain', 'past'),
    ($1, $3, 'mentions', 'Alice wants to leave quietly', 'markdown', 'plain', NULL), ($2, $1, 'employs', 'said so', 'manual', NULL, NULL)`, [alice, acme, secret]);
  await run("INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id) VALUES ($1, $2, 'met', 'Nobody may know', 'markdown', $3)", [alice, acme, secret]);
  await run(`INSERT INTO timeline_entries (page_id, date, source, summary, detail, event_page_id) VALUES ($1, '2026-01-02', 'test', 'Met Alice.', '', NULL), ($1, '2026-01-03', 'test', 'Whispered about the lighthouse.', '', $2)`, [alice, secret]);
  await run(`INSERT INTO takes (page_id, row_num, claim, kind, holder, weight, since_date, superseded_by, active) VALUES ($1, 1, 'Alice will stay', 'bet', 'world', 0.7, '2026-01', 2, false), ($1, 2, 'Alice will go', 'bet', 'bob', 0.35, NULL, NULL, true)`, [alice]);
  const fact = async (subject: string, text: string, visibility: string, on: string, extra = 'NULL, NULL') => Number((await run(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, confidence, valid_from, valid_until, row_num, embedding)
    VALUES ('default', $1, $2, 'fact', $3, 'test', $4, 0.9, '2026-01-01Z', '2026-05-01T10:30:00Z', ${extra}) RETURNING id`, [subject, text, visibility, on]))[0]!.id);
  const old = await fact('people/alice-example', 'Alice works at Acme', 'world', 'people/alice-example', '1, NULL');
  await fact('people/alice-example', 'Alice wants to leave quietly', 'private', 'people/alice-example', '2, NULL');
  await fact('companies/acme-example', 'Acme owns the lighthouse', 'world', 'meetings/secret');
  await fact('meetings/secret', 'The meeting was at noon', 'world', 'people/alice-example');
  const next = await fact('people/alice-example', 'Alice works at Widget', 'world', 'people/alice-example', `NULL, ('[' || array_to_string(array_fill(0.1::real, ARRAY[${dims}]), ',') || ']')::halfvec`);
  await run('UPDATE facts SET superseded_by = $1, expired_at = now() WHERE id = $2', [next, old]);
  await fact('people/held', 'Zed works at Acme', 'world', 'people/held', '1, NULL');
  await fact('people/held', 'Zed wants to leave quietly', 'private', 'people/held', '2, NULL');
  await fact('nobody/yet', 'Somebody sails', 'world', 'people/alice-example');
  const taken = await fact('nobody/yet', 'Somebody owns a zeppelin', 'world', 'people/alice-example');
  await run('UPDATE facts SET superseded_by = $1, expired_at = now() WHERE id = $2', [next, taken]);
  // A table of takes with somebody's own in it, a table that nothing ends, links that Postgres made from the text and by hand, and a page that an agent wrote.
  const taker = await page('default', 'people/taker', TAKES);
  await run(`INSERT INTO takes (page_id, row_num, claim, kind, holder, weight, since_date) VALUES ($1, 1, 'The bridge will hold', 'bet', 'world', 0.6, '2026-02'), ($1, 2, 'The bridge will fall quietly', 'bet', 'people/bob', 0.4, '2026-02')`, [taker]);
  // No file can have the first and the last of these names, and the engine calls the first like the second.
  for (const slug of ['people/müller', 'people/muller', 'calendar:event-1']) await page('default', slug, `This is ${slug}, who keeps a gondola.`);
  await page('default', 'notes/broken', `${FENCED.slice(0, FENCED.indexOf('<!--- gbrain:facts:end'))}\nAll of this comes after it.\n`);
  const linked = await page('default', 'notes/linked', 'She works at [[companies/acme-example]].');
  await run(`INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, link_kind) VALUES ($1, $2, 'works_at', 'She works at Acme.', 'markdown', 'plain'), ($1, $2, 'invested_in', 'by hand', 'manual', NULL)`, [linked, acme]);
  await run("UPDATE pages SET trust_tier = 'agent_written' FROM (SELECT set_config('gbrain.write_trust_backfill', 'on', true)) s WHERE id = $1", [linked]);
  await run("INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ('default', 'world', 'nobody/yet', gbrain_fact_fingerprint('Somebody owns a zeppelin'))");
  const ended = await fact('nobody/yet', 'Somebody owned a kite', 'world', 'people/alice-example');
  await run('UPDATE facts SET expired_at = now() WHERE id = $1', [ended]);
  const again = await fact('nobody/yet', 'Somebody sank', 'world', 'people/alice-example');
  const before = await fact('nobody/yet', 'Somebody swam', 'world', 'people/alice-example');
  await run('UPDATE facts SET superseded_by = $1, expired_at = now() WHERE id = $2', [again, before]);
  const mailed = await fact('nobody/yet', 'Somebody mailed a harpoon', 'world', 'people/alice-example');
  await run("UPDATE facts SET trust_tier = 'external_untrusted' WHERE id = $1", [mailed]);
  await run("INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('facts', $1, 'default', 'input_purged')", [String(again)]);

  await run("INSERT INTO tags (page_id, tag) VALUES ($1, 'friend')", [alice]);
  await run(`INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'crm', '{"big": 12345678901234567890}')`, [alice]);
  await run(`INSERT INTO page_aliases (source_id, alias_norm, slug) VALUES ('default', 'ally', 'people/alice-example'), ('default', 'ghost', 'people/nobody')`);
  await run("INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'people/ally', 'people/alice-example')");
  await run("INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ('default', 'people/a', 'people/b'), ('default', 'people/b', 'people/alice-example')");
  await run("INSERT INTO wanted_links (origin_page_id, source_id, producer, ref_kind, target_source_id, target_ref, checked_at) VALUES ($1, 'default', 'body', 'slug', 'default', 'people/nobody', now())", [alice]);
  await run("INSERT INTO entity_identities (entity_id, source_id, page_id) VALUES ('e1', 'default', $1)", [alice]);
  await run("INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES ($1, $2, 1, 0)", [acme, alice]);
  await run("INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('facts', $1, 'pages', $2, 'default'), ('pages', $3, 'pages', $2, 'default'), ('facts', '999999', 'pages', $2, 'default')", [String(next), String(alice), String(acme)]);
  await run("INSERT INTO page_purges (source_id, content_hash, slug) VALUES ('default', 'aa11', 'notes/purged')");
  await run(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ('default', 'world', 'people/alice-example', 'bb22')`);
  await run(`INSERT INTO fact_purges (source_id, visibility, subject, fact_hash) VALUES ('default', 'private', 'people/alice-example', 'cc33')`);
  await run("INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, valid_from) VALUES ('default', 'notes/cut', 'It is cut\u2028in\u2029three', 'fact', 'world', 'test', '2026-01-01')");
  if (more) {
    const words = 'the quiet harbour keeps many small boats and nobody counts them twice in winter';
    await run(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, chunker_version, frontmatter) SELECT 'default', 'many/' || i, 'note', 'Note ' || i, 'Note ' || i || '. ' || repeat($2, 1 + i % 60), '', 4, CASE WHEN i % 9 = 0 THEN '{"visibility": "private"}'::jsonb ELSE '{}' END FROM generate_series(1, $1::int) i`, [more, `${words}. `]);
    await run(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, embedding) SELECT p.id, c, 'Part ' || c || ' of ' || p.title || '. ' || left(p.compiled_truth, 900), 'compiled_truth',
      (SELECT array_agg(sin(p.id * 7 + c * 3 + d))::vector FROM generate_series(1, ${dims}) d) FROM pages p, generate_series(0, 2) c WHERE p.slug LIKE 'many/%'`);
    await run(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, confidence) SELECT 'default', slug, 'Says number ' || id, 'fact', CASE WHEN id % 5 = 0 THEN 'private' ELSE 'world' END, 'test', slug, 0.5 FROM pages WHERE slug LIKE 'many/%'`);
    await run(`INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source) SELECT a.id, b.id, 'mentions', left(a.compiled_truth, 40), 'markdown' FROM pages a JOIN pages b ON b.id = a.id + 1 WHERE a.slug LIKE 'many/%' AND b.slug LIKE 'many/%'`);
    await run(`INSERT INTO page_versions (page_id, compiled_truth, timeline, frontmatter, title, type) SELECT id, compiled_truth || ' Before.', '', frontmatter, title, type FROM pages WHERE slug LIKE 'many/%'`);
  }
  await run('UPDATE pages SET text_projection_revision = knowledge_revision WHERE id NOT IN ($1, $2)', [changed, diary]);
  return ids;
}
