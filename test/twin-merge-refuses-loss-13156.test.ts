/**
 * #13156: folding a duplicate page into the page that survives hides the duplicate. `twinMergeConflicts` must name each
 * row the merge would leave there and the survivor does not hold, and `mergeTwinInto` must refuse before it writes. For
 * whatever that check misses, the merge deletes no row and the automatic purge keeps the merged page, so a restore
 * brings everything back however late. PGLite and, with DATABASE_URL, Postgres.
 * Synthetic content only.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync } from '../src/commands/sync/perform.ts';
import { importFile } from '../src/core/import-file.ts';
import { gitHoldFix, readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { consentedPurgeDeletedPages, purgeConsentRequest, purgeDeletedPagesCoordinated, selectPurgeCandidates } from '../src/core/persistence/purge-deleted.ts';
import { mergeTwinInto, readMergedCopies, readMergedTwinIds, twinMergeConflicts, TWIN_PAGE_TABLES } from '../src/core/persistence/twin-merge.ts';
import { withCoordinatedWrite, withWriteTrust } from '../src/core/persistence/context.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { recordSyncDeleteTombstone, syncDeleteOrigin } from '../src/core/persistence/sync-delete-tombstones.ts';
import { purgeStaleCheckpoints } from '../src/core/op-checkpoint.ts';
import { renamePageOntoSlug } from '../src/commands/sync/rename-collision.ts';
import { readEmbeddingState } from '../src/core/embedding-state.ts';
import { runPages } from '../src/commands/pages.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { dropOriginIndex } from './helpers/origin-index.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { withEnv } from './helpers/with-env.ts';
import { purgeLinesFromDatabase, purgeMirrorPath, readPurgeMirror, replayPurges, type PurgeMirrorLine } from '../src/core/belief/purge-mirror.ts';
import { operationsByName } from '../src/core/operations.ts';

const sourceId = 'default';

for (const backend of testBackends()) describe(`[${backend}] #13156 a duplicate that holds something of its own is not merged`, () => {
  let engine: BrainEngine;
  let closePostgres: (() => Promise<void>) | undefined;
  const write = <T>(fn: (tx: BrainEngine) => Promise<T>) => engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], () => fn(tx), TEST_WRITE_ATTRIBUTION));
  const run = (sql: string, params: unknown[]) => write(tx => tx.executeRaw(sql, params));

  async function put(slug: string, body: string, origin?: string): Promise<{ page_id: number; slug: string }> {
    await write(async tx => {
      await tx.putPage(slug, { type: 'note', title: slug, compiled_truth: body, timeline: '', frontmatter: {}, content_hash: randomUUID() }, { sourceId });
      if (origin) await tx.executeRaw('UPDATE pages SET source_path=$3 WHERE source_id=$1 AND slug=$2', [sourceId, slug, origin]);
    });
    const [row] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id=$1 AND slug=$2', [sourceId, slug]);
    return { page_id: Number(row!.id), slug };
  }
  async function trio() {
    const tag = randomUUID().slice(0, 8), origin = `notes/note-${tag}.md`;
    return { origin, survivor: await put(`notes/note-${tag}`, 'One shared body.', origin), twin: await put(`notes/note-${tag}-copy`, 'One shared body.', origin),
      third: await put(`people/alice-example-${tag}`, 'Alice, a person.') };
  }
  type Trio = Awaited<ReturnType<typeof trio>>;
  const merge = (t: Trio) => write(async tx => {
    const [source] = await tx.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [sourceId]);
    return mergeTwinInto(tx, { sourceId, incarnation: source!.incarnation, survivor: t.survivor, twin: t.twin });
  });
  const take = (page: number, row: number, claim: string, holder = 'user') =>
    run("INSERT INTO takes (page_id,row_num,claim,kind,holder,source) VALUES ($1,$2,$3,'take',$4,'test')", [page, row, claim, holder]);
  const fact = (page: string, row: number | null, text: string, over: { by?: string; entity?: string; from?: string; value?: string } = {}) =>
    run(`INSERT INTO facts (source_id,source_markdown_slug,entity_slug,row_num,fact,source,attributed_to,valid_from,dimension,value,value_hash)
      VALUES ($1,$2,$3,$4,$5,'test',$6,$7::timestamptz,$8,$9,$9)`, [sourceId, page, over.entity ?? page, row, text, over.by ?? 'user', over.from ?? '2026-01-02', over.value ? 'role' : null, over.value ?? null]);
  const link = (from: number, to: number, source: string, context = '') =>
    run("INSERT INTO links (from_page_id,to_page_id,link_type,link_source,context) VALUES ($1,$2,'related_to',$3,$4)", [from, to, source, context]);

  beforeAll(async () => {
    if (backend === 'pglite') { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    else { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!); engine = pg.engine; closePostgres = pg.close; }
    await dropOriginIndex(engine);
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); await closePostgres?.(); }, 60_000);

  const cases: Array<[name: string, table: string, seed: (t: Trio) => Promise<unknown>]> = [
    ['a take only the duplicate holds', 'takes', t => take(t.twin.page_id, 1, 'Acme Example will grow')],
    ['a take with the same row number and another claim', 'takes', async t => { await take(t.survivor.page_id, 1, 'Acme Example will grow'); await take(t.twin.page_id, 1, 'Acme Example will shrink'); }],
    ['a fact saved only in the database', 'facts', t => fact(t.twin.slug, null, 'Prefers mornings')],
    ['a fact with the same row number and another claim', 'facts', async t => { await fact(t.survivor.slug, 1, 'Prefers mornings'); await fact(t.twin.slug, 1, 'Prefers evenings'); }],
    ['the same claim from the user and from the assistant', 'facts', async t => { await fact(t.survivor.slug, 1, 'Prefers mornings', { by: 'user' }); await fact(t.twin.slug, 1, 'Prefers mornings', { by: 'assistant' }); }],
    ['a third page that states one value about both, from two people', 'facts', async t => {
      await fact(t.third.slug, 1, 'Is the lead', { entity: t.survivor.slug, value: 'lead', by: 'user' });
      await fact(t.third.slug, 2, 'Is the lead', { entity: t.twin.slug, value: 'lead', by: 'assistant' });
    }],
    ['a link a person made between the two pages', 'links', t => link(t.twin.page_id, t.survivor.page_id, 'manual', 'different people, see the note')],
    ['a relationship date a person set between the two pages', 'link_transitions', t => run(`INSERT INTO link_transitions (source_id,from_page_id,to_page_id,link_type,kind,occurred_on,producer)
      VALUES ($1,$2,$3,'works_at','start','2024-01-01','explicit')`, [sourceId, t.twin.page_id, t.survivor.page_id])],
    ['an identity record', 'entity_identities', t => run('INSERT INTO entity_identities (entity_id,source_id,page_id) VALUES ($1,$2,$3)', [randomUUID(), sourceId, t.twin.page_id])],
    ['a guest record', 'guest_marks', t => run(`INSERT INTO guest_marks (page_id,source_id,slug_at_write,audience_member,group_slug,sender_label,saved_at,writer_kind,writer_id)
      VALUES ($1,$2,$3,'member-a','group-a','Guest',now(),'mcp','client-a')`, [t.twin.page_id, sourceId, t.twin.slug])],
    ['a privacy label guard', 'page_label_guards', t => run("INSERT INTO page_label_guards (page_id,tier) VALUES ($1,'operator_curated')", [t.twin.page_id])],
    ['a cited take', 'synthesis_evidence', async t => { await take(t.third.page_id, 1, 'Cited'); await run('INSERT INTO synthesis_evidence (synthesis_page_id,take_page_id,take_row_num,citation_index) VALUES ($1,$2,1,1)', [t.twin.page_id, t.third.page_id]); }],
    ["another page's timeline entry about the duplicate, for a day the survivor has one too", 'timeline_entries', async t => {
      for (const page of [t.survivor, t.twin]) await run("INSERT INTO timeline_entries (page_id,date,summary,source,event_page_id) VALUES ($1,'2026-01-03',$2,'test',$3)", [t.third.page_id, `Seen at ${page.slug}`, page.page_id]);
    }],
    ['an attachment that names the duplicate but not its page', 'files', t => run("INSERT INTO files (source_id,page_slug,filename,storage_path,content_hash) VALUES ($1,$2,'plan.txt',$3,'hash')", [sourceId, t.twin.slug, `test/${randomUUID()}`])],
    ['a take of the duplicate that another page cites', 'takes', async t => {
      for (const page of [t.survivor, t.twin]) await take(page.page_id, 1, 'Acme Example will grow');
      await run('INSERT INTO synthesis_evidence (synthesis_page_id,take_page_id,take_row_num,citation_index) VALUES ($1,$2,1,1)', [t.third.page_id, t.twin.page_id]);
    }],
    ['an open loop', 'open_loops', t => run(`INSERT INTO open_loops (source_id,dedup_key,loop_type,summary,page_slug,status,detector) VALUES ($1,$2,'commitment_owed_by_me','Send the draft',$3,'open','manual')`, [sourceId, randomUUID(), t.twin.slug])],
  ];
  for (const [name, table, seed] of cases) test(`${name}: the merge refuses, says so, and changes nothing`, async () => {
    const t = await trio();
    await seed(t);
    const conflicts = await twinMergeConflicts(engine, t.survivor.page_id, t.twin.page_id);
    expect(conflicts.map(c => c.table)).toEqual([table as never]);
    const error = await merge(t).then(() => null, e => e as Error & { code?: string; reason?: string; suggestion?: string });
    expect(error).toMatchObject({ code: 'revision_conflict', reason: 'twin_evidence_conflicts' });
    expect(JSON.stringify(error)).toContain(conflicts[0]!.detail);
    const [twin] = await engine.executeRaw<{ deleted_at: string | null; source_path: string | null }>('SELECT deleted_at, source_path FROM pages WHERE id=$1', [t.twin.page_id]);
    expect(twin).toEqual({ deleted_at: null, source_path: t.origin });
  });

  /** The pages an automatic purge of v0.60.881.0 keeps: its own query (persistence/sync-delete-tombstones.ts there), unchanged. */
  const olderPurgeKeeps = async (id: number) => (await engine.executeRaw(`SELECT p.id FROM pages p
    WHERE p.deleted_at IS NOT NULL AND EXISTS (SELECT 1 FROM op_checkpoints sdt WHERE sdt.op='sync-delete-tombstone'
        AND sdt.fingerprint=p.id::text AND p.deleted_at=(sdt.completed_keys->0->>'deleted_at')::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM pages tw WHERE tw.source_id=p.source_id AND tw.deleted_at IS NULL AND tw.content_hash=p.content_hash) AND p.id=$1`, [id])).length === 1;

  for (const [restored, older] of [[false, ''], [true, ''], [false, 'merged'], [true, 'merged'], [false, 'merged and imported'], [false, 'merged, under a name the kept page had before, and imported']] as const) test(`a file imported over the hidden copy${restored ? ' after its restore' : ''}${older ? ` that an older version ${older}, then renamed,` : ''} and undone: the copy is a merged page again, so the automatic purge keeps its versions`, async () => {
    const t = await trio();
    await run("INSERT INTO page_versions (page_id,compiled_truth) VALUES ($1,'An older text only the copy had.')", [t.twin.page_id]);
    await merge(t);
    const ctx = { engine, sourceId, remote: true, transport: 'http', dryRun: false, config: { engine: engine.kind, embedding_disabled: true }, takesHoldersAllowList: ['world'], logger: { info() {}, warn() {}, error() {} } } as never;
    let slug = t.twin.slug;
    const call = (operation: string, more: Record<string, unknown>, by = ctx) => operationsByName[operation]!.handler(by, { slug, source_id: sourceId, request_id: randomUUID(), ...more });
    if (older) {
      await run("DELETE FROM op_checkpoints WHERE op='sync-delete-tombstone' AND fingerprint=$1", [String(t.twin.page_id)]);
      await run("UPDATE pages SET content_hash=regexp_replace(content_hash, '^merged:[0-9]+:', '') WHERE id=$1", [t.twin.page_id]);
    }
    if (restored) await call('restore_page', { force: true });
    const file = join(mkdtempSync(join(tmpdir(), 'gbrain-twin-import-')), 'copy.md');
    writeFileSync(file, `---\ntype: note\ntitle: ${t.twin.slug}\n---\n\nText from a file.\n`);
    expect((await importFile(engine, file, `${t.twin.slug}.md`, { sourceId, noEmbed: true })).status).toBe('imported');
    // An older version leaves no record, and its import clears the mark; the kept page's earlier rename gives the pair an older history row.
    if (older.includes('imported')) await run("DELETE FROM op_checkpoints WHERE op='sync-delete-tombstone' AND fingerprint=$1", [String(t.twin.page_id)]);
    if (older.includes('before')) await run("UPDATE slug_rename_history SET created_at=created_at-interval '30 days' WHERE source_id=$1 AND old_slug=$2", [sourceId, slug]);
    if (older) {
      expect(await renamePageOntoSlug(engine, { sourceId, oldSlug: slug, newSlug: `${slug}-renamed`, to: `${slug}-renamed.md` })).toBe('renamed');
      slug = `${slug}-renamed`;
    }
    // Restored for more than a week: the checkpoint cleanup leaves the record.
    await run("UPDATE op_checkpoints SET updated_at=now()-interval '30 days' WHERE op='sync-delete-tombstone' AND fingerprint=$1", [String(t.twin.page_id)]);
    await run('DELETE FROM slug_aliases WHERE source_id=$1 AND alias_slug=$2', [sourceId, t.twin.slug]);
    await purgeStaleCheckpoints(engine);
    const [hidden] = await engine.executeRaw<{ id: number }>('SELECT id FROM page_versions WHERE page_id=$1 AND is_deleted ORDER BY id DESC LIMIT 1', [t.twin.page_id]);
    await call('revert_version', { version_id: Number(hidden!.id), expected_revision: (await engine.readPageSnapshot(slug, { sourceId, includeDeleted: true }))!.revision });
    expect((await readMergedTwinIds(engine, [t.twin.page_id])).has(t.twin.page_id)).toBe(true);
    await purgeDeletedPagesCoordinated(engine, 0, { automatic: true, allowBulkPurge: true });
    expect((await engine.executeRaw<{ body: string }>('SELECT compiled_truth AS body FROM page_versions WHERE page_id=$1', [t.twin.page_id])).map(v => v.body)).toContain('An older text only the copy had.');
    // Its text is the kept page's text, so an owner's purge of the copy waits for the kept page's.
    const purge = await call('delete_page', { purge: true, expected_revision: (await engine.readPageSnapshot(slug, { sourceId, includeDeleted: true }))!.revision }, { ...(ctx as object), remote: false, transport: 'cli' } as never)
      .then(() => 'purged', error => (error as Error).message);
    expect(purge).toContain('purge the page it was merged into first');
    // It still has its history from before the merge, so a later delete doesn't let it expire either.
    await call('restore_page', { force: true });
    await write(tx => tx.softDeletePage(slug, { sourceId }));
    expect((await readMergedTwinIds(engine, [t.twin.page_id])).has(t.twin.page_id)).toBe(true);
  });

  for (const [restored, older, managed] of [[false, false, false], [true, false, false], [false, true, false], [false, false, true], [true, false, true], [false, true, true]] as const) test(`a new file under the name of a merged page${older ? ' that an older version made' : ''}${restored ? ' after its restore' : ''} is removed again${managed ? ' by a managed sync, while another page has the same text' : ''}: the page keeps its versions from before the merge until a person purges it`, async () => {
    const t = await trio();
    await run("INSERT INTO page_versions (page_id,compiled_truth) VALUES ($1,'An older text only the copy had.')", [t.twin.page_id]);
    await merge(t);
    if (older) await run("DELETE FROM op_checkpoints WHERE op='sync-delete-tombstone' AND fingerprint=$1", [String(t.twin.page_id)]);
    if (restored) await write(async tx => { await tx.restorePage(t.twin.slug, { sourceId }); });
    const file = join(mkdtempSync(join(tmpdir(), 'gbrain-twin-import-')), 'copy.md');
    writeFileSync(file, `---\ntype: note\ntitle: ${t.twin.slug}\n---\n\nText from a new file.\n`);
    expect((await importFile(engine, file, `${t.twin.slug}.md`, { sourceId, noEmbed: true })).status).toBe('imported');
    // One of its versions is the kept page's text, which an owner's purge would withdraw everywhere, also from a restored backup.
    const ctx = { engine, sourceId, remote: false, transport: 'cli', dryRun: false, config: { engine: engine.kind, embedding_disabled: true }, logger: { info() {}, warn() {}, error() {} } } as never;
    const ownerPurge = async () => operationsByName.delete_page!.handler(ctx, { slug: t.twin.slug, source_id: sourceId, request_id: randomUUID(), purge: true, expected_revision: (await engine.readPageSnapshot(t.twin.slug, { sourceId, includeDeleted: true }))!.revision }).then(() => 'purged', error => (error as Error).message);
    expect(await ownerPurge()).toContain('purge the page it was merged into first');
    if (managed) await run('UPDATE pages SET content_hash=(SELECT content_hash FROM pages WHERE id=$1) WHERE id=$2', [t.twin.page_id, t.third.page_id]);
    await write(async tx => {
      await tx.softDeletePages([t.twin.slug], { sourceId });
      if (managed) await recordSyncDeleteTombstone(tx, { source_id: sourceId, slug: t.twin.slug }, {});
    });
    const syncDeleted = async () => (await engine.executeRaw<{ sync: boolean }>(`SELECT ${syncDeleteOrigin('p')} AS sync FROM pages p WHERE p.id=$1`, [t.twin.page_id]))[0]!.sync;
    expect(await syncDeleted()).toBe(managed);
    await run("UPDATE pages SET deleted_at=now()-interval '10 days' WHERE id=$1", [t.twin.page_id]);
    if (managed) await run("UPDATE op_checkpoints SET completed_keys=jsonb_set(completed_keys, '{0,deleted_at}', (SELECT to_jsonb(deleted_at) FROM pages WHERE id=$1)), updated_at=now()-interval '10 days' WHERE op='sync-delete-tombstone' AND fingerprint=$2", [t.twin.page_id, String(t.twin.page_id)]);
    for (const pass of [1, 2]) {
      await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
      await purgeStaleCheckpoints(engine);
      expect([pass, await state(t.twin.page_id), await olderPurgeKeeps(t.twin.page_id)]).toEqual([pass, 'hidden', true]);
    }
    expect((await engine.executeRaw<{ body: string }>('SELECT compiled_truth AS body FROM page_versions WHERE page_id=$1', [t.twin.page_id])).map(v => v.body)).toContain('An older text only the copy had.');
    // Its file may come back, so it still counts as deleted by a sync.
    expect(await syncDeleted()).toBe(managed);
    expect(await ownerPurge()).toContain('purge the page it was merged into first');
    const [kept] = await engine.executeRaw<{ hash: string }>('SELECT content_hash AS hash FROM pages WHERE id=$1', [t.survivor.page_id]);
    await purgeDeletedPagesCoordinated(engine, 72, { allowBulkPurge: true, only: row => row.source_id === sourceId && row.slug === t.twin.slug });
    expect([await state(t.twin.page_id), await state(t.survivor.page_id)]).toEqual(['purged', 'live']);
    expect(await engine.executeRaw('SELECT 1 FROM page_purges WHERE source_id=$1 AND content_hash=$2', [sourceId, kept!.hash])).toEqual([]);
  });

  for (const first of ['the other page had the name first', 'the page had the name first'] as const) test(`a page that shared a name with another page and was never merged stays after an undone restore until a person purges it: ${first}`, async () => {
    const tag = randomUUID().slice(0, 8), name = `notes/shared-${tag}`, moved = `${name}-moved`;
    const rename = async (to: string) => { expect(await renamePageOntoSlug(engine, { sourceId, oldSlug: name, newSlug: to, to: `${to}.md` })).toBe('renamed'); };
    let page: { page_id: number; slug: string }, other: { page_id: number; slug: string };
    if (first === 'the other page had the name first') { other = await put(name, 'Another page.', `${name}.md`); await rename(moved); page = await put(name, 'A page of its own.'); }
    else { page = await put(name, 'A page of its own.', `${name}.md`); await rename(moved); page.slug = moved; other = await put(name, 'Another page.', `${name}.md`); await rename(`${name}-other`); }
    const ctx = { engine, sourceId, remote: true, transport: 'http', dryRun: false, config: { engine: engine.kind, embedding_disabled: true }, takesHoldersAllowList: ['world'], logger: { info() {}, warn() {}, error() {} } } as never;
    const call = (operation: string, more: Record<string, unknown>) => operationsByName[operation]!.handler(ctx, { slug: page.slug, source_id: sourceId, request_id: randomUUID(), ...more });
    await write(tx => tx.softDeletePage(page.slug, { sourceId }));
    await call('restore_page', { force: true });
    const [hidden] = await engine.executeRaw<{ id: number }>('SELECT id FROM page_versions WHERE page_id=$1 AND is_deleted ORDER BY id DESC LIMIT 1', [page.page_id]);
    await call('revert_version', { version_id: Number(hidden!.id), expected_revision: (await engine.readPageSnapshot(page.slug, { sourceId, includeDeleted: true }))!.revision });
    expect((await engine.executeRaw<{ hidden: boolean }>('SELECT deleted_at IS NOT NULL AS hidden FROM pages WHERE id=$1', [page.page_id]))[0]).toEqual({ hidden: true });
    await purgeDeletedPagesCoordinated(engine, 0, { automatic: true, allowBulkPurge: true });
    expect((await engine.executeRaw('SELECT 1 FROM pages WHERE id=$1', [page.page_id])).length).toBe(1);
    // No page is guessed as the one it was merged into, so its purge neither waits for that page nor names this one.
    expect(await readMergedCopies(engine, sourceId, other.page_id)).toEqual([]);
    await operationsByName.delete_page!.handler({ ...(ctx as object), remote: false, transport: 'cli' } as never, { slug: page.slug, source_id: sourceId, request_id: randomUUID(), purge: true,
      expected_revision: (await engine.readPageSnapshot(page.slug, { sourceId, includeDeleted: true }))!.revision });
    expect((await engine.executeRaw('SELECT 1 FROM pages WHERE id=$1', [page.page_id])).length).toBe(0);
  });

  test('a duplicate whose takes, facts and links the survivor holds too is still merged, whatever the row numbers', async () => {
    const t = await trio();
    await take(t.survivor.page_id, 1, 'Acme Example will grow'); await take(t.twin.page_id, 4, 'Acme Example will grow');
    await fact(t.survivor.slug, 1, 'Prefers mornings'); await fact(t.twin.slug, 3, 'Prefers mornings');
    await link(t.twin.page_id, t.survivor.page_id, 'markdown', 'see [[note]]');
    const entity = randomUUID();
    for (const page of [t.survivor, t.twin]) await run('INSERT INTO entity_identities (entity_id,source_id,page_id) VALUES ($1,$2,$3)', [entity, sourceId, page.page_id]);
    expect(await twinMergeConflicts(engine, t.survivor.page_id, t.twin.page_id)).toEqual([]);
    await merge(t);
    const [twin] = await engine.executeRaw<{ gone: boolean }>('SELECT deleted_at IS NOT NULL AS gone FROM pages WHERE id=$1', [t.twin.page_id]);
    expect(twin!.gone).toBe(true);
    expect((await engine.executeRaw<{ claim: string }>('SELECT claim FROM takes WHERE page_id=$1', [t.survivor.page_id])).map(r => r.claim)).toEqual(['Acme Example will grow']);
  });

  /** Every row of every table but the embeddings' and bookkeeping's own, by table and primary key. */
  const rowIds = async () => {
    const out: Record<string, string[]> = {};
    for (const table of [...Object.keys(TWIN_PAGE_TABLES), 'pages', 'facts', 'take_proposals', 'open_loops', 'page_aliases', 'slug_aliases', 'secret_store', 'trust_proposals', 'write_gate_holds']) {
      if (table === 'link_relationships') continue; // derived from links and link_transitions, recomputed by the merge
      const keys = (await engine.executeRaw<{ name: string }>(`SELECT a.attname AS name FROM pg_index i JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=ANY(i.indkey)
        WHERE i.indisprimary AND i.indrelid=$1::regclass ORDER BY 1`, [table])).map(row => row.name);
      out[table] = (await engine.executeRaw<{ key: string }>(`SELECT concat_ws('|', ${keys.map(key => `"${key}"`).join(', ')}) AS key FROM "${table}" ORDER BY 1`)).map(row => row.key);
    }
    return out;
  };
  const missing = (before: Record<string, string[]>, after: Record<string, string[]>) =>
    Object.entries(before).flatMap(([table, keys]) => keys.filter(key => !after[table]!.includes(key)).map(key => `${table} ${key}`));
  const age = (t: Trio) => write(async tx => {
    await tx.executeRaw("UPDATE pages SET deleted_at=deleted_at-interval '100 days' WHERE id=$1", [t.twin.page_id]);
    await tx.executeRaw("UPDATE slug_aliases SET created_at=created_at-interval '100 days' WHERE source_id=$1 AND alias_slug=$2", [sourceId, t.twin.slug]);
    await tx.executeRaw(`UPDATE op_checkpoints c SET updated_at=c.updated_at-interval '100 days', completed_keys=jsonb_set(c.completed_keys, '{0,deleted_at}', to_jsonb(p.deleted_at))
      FROM pages p WHERE p.id=$1 AND c.op='sync-delete-tombstone' AND c.fingerprint=p.id::text AND (c.completed_keys->0->>'deleted_at')::timestamptz=p.deleted_at+interval '100 days'`, [t.twin.page_id]);
  });
  const state = async (id: number): Promise<string> => (await engine.executeRaw<{ state: string }>("SELECT CASE WHEN deleted_at IS NULL THEN 'live' ELSE 'hidden' END AS state FROM pages WHERE id=$1", [id]))[0]?.state ?? 'purged';

  test('the merge deletes no row, and neither does the automatic purge, not even a row the check does not know', async () => {
    const t = await trio(), entity = randomUUID();
    const both = [t.survivor, t.twin];
    for (const page of both) {
      await take(page.page_id, page === t.twin ? 4 : 1, 'Acme Example will grow');
      await fact(page.slug, 1, 'Prefers mornings');
      await fact(t.third.slug, null, 'Is the lead', { entity: page.slug, value: 'lead' });
      await run('INSERT INTO entity_identities (entity_id,source_id,page_id) VALUES ($1,$2,$3)', [entity, sourceId, page.page_id]);
      await link(t.third.page_id, page.page_id, 'manual', 'the same note');
      await run(`INSERT INTO link_transitions (source_id,from_page_id,to_page_id,link_type,link_source,kind,occurred_on,producer) VALUES ($1,$2,$3,'works_at','manual','start','2024-01-01','explicit')`, [sourceId, t.third.page_id, page.page_id]);
      await run("INSERT INTO timeline_entries (page_id,date,summary,source) VALUES ($1,'2026-01-01','Joined the club','test')", [page.page_id]);
      await run("INSERT INTO timeline_entries (page_id,date,summary,source,event_page_id) VALUES ($1,'2026-01-03','The event took place','test',$1)", [page.page_id]);
      await run("INSERT INTO raw_data (page_id,source,data) VALUES ($1,'test','{\"kept\":true}'::jsonb)", [page.page_id]);
    }
    await run(`INSERT INTO link_transitions (source_id,from_page_id,to_page_id,link_type,link_source,kind,occurred_on,producer) VALUES ($1,$2,$3,'works_at','another','start','2024-01-01','explicit')`, [sourceId, t.third.page_id, t.twin.page_id]);
    // Rows only the twin holds and the check does not look at: a finished loop, an ended fact, a link to itself, an edge proposal.
    await run(`INSERT INTO open_loops (source_id,dedup_key,loop_type,summary,page_slug,status,detector) VALUES ($1,$2,'commitment_owed_by_me','Sent the draft',$3,'done','manual')`, [sourceId, randomUUID(), t.twin.slug]);
    await fact(t.twin.slug, null, 'Lived abroad'); await run("UPDATE facts SET expired_at=now() WHERE source_markdown_slug=$1 AND fact='Lived abroad'", [t.twin.slug]);
    await link(t.twin.page_id, t.twin.page_id, 'manual', 'see below');
    await write(tx => tx.createVersion(t.twin.slug, { sourceId }));

    const before = await rowIds();
    await merge(t);
    expect(missing(before, await rowIds())).toEqual([]);
    expect((await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM link_transitions WHERE to_page_id=$1 AND link_source='another'", [t.survivor.page_id]))[0]!.n).toBe(1);

    await age(t);
    await purgeDeletedPagesCoordinated(engine, 72, { automatic: true });
    expect(missing(before, await rowIds())).toEqual([]);
    expect(await state(t.twin.page_id)).toBe('hidden');
    const preview = await selectPurgeCandidates(engine, 72, { model: false });
    expect(preview.slugs).toContain(t.twin.slug);
    expect(preview.merged_twins).toBeGreaterThan(0);

    await write(tx => tx.restorePage(t.twin.slug, { sourceId }));
    expect((await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE source_markdown_slug=$1 AND expired_at IS NULL', [t.twin.slug])).map(row => row.fact)).toEqual(['Prefers mornings']);
  });

  for (const [name, older, undone] of [['', false, false], [' that an older version made', true, false], [' that an older version made under a name with an alias', 'alias', false], [', restored and hidden again by an undo', false, true]] as const) test(`a merged page${name} stays when the automatic purge removes the page it was merged into`, async () => {
    const t = await trio();
    await run("INSERT INTO page_versions (page_id,compiled_truth) VALUES ($1,'An older text only the copy had.')", [t.twin.page_id]);
    await merge(t);
    if (older) {
      await run("DELETE FROM op_checkpoints WHERE op='sync-delete-tombstone' AND fingerprint=$1", [String(t.twin.page_id)]);
      await run("UPDATE pages SET content_hash=regexp_replace(content_hash, '^merged:[0-9]+:', '') WHERE id=$1", [t.twin.page_id]);
    }
    // A merge leaves the date of an alias that was there before.
    if (older === 'alias') await run("UPDATE slug_aliases SET created_at=created_at-interval '30 days' WHERE source_id=$1 AND alias_slug=$2", [sourceId, t.twin.slug]);
    if (undone) {
      const ctx = { engine, sourceId, remote: true, transport: 'http', dryRun: false, config: { engine: engine.kind, embedding_disabled: true }, takesHoldersAllowList: ['world'], logger: { info() {}, warn() {}, error() {} } } as never;
      const call = (operation: string, more: Record<string, unknown>) => operationsByName[operation]!.handler(ctx, { slug: t.twin.slug, source_id: sourceId, request_id: randomUUID(), ...more });
      await call('restore_page', { force: true });
      const [hidden] = await engine.executeRaw<{ id: number }>('SELECT id FROM page_versions WHERE page_id=$1 AND is_deleted ORDER BY id DESC LIMIT 1', [t.twin.page_id]);
      await call('revert_version', { version_id: Number(hidden!.id), expected_revision: (await engine.readPageSnapshot(t.twin.slug, { sourceId, includeDeleted: true }))!.revision });
    }
    await purgeDeletedPagesCoordinated(engine, 0, { automatic: true, allowBulkPurge: true });
    expect(await state(t.twin.page_id)).toBe('hidden');
    expect(await readMergedCopies(engine, sourceId, t.survivor.page_id)).toEqual([t.twin.slug]);
    await write(tx => tx.softDeletePage(t.survivor.slug, { sourceId }));
    for (const pass of [1, 2]) {
      await purgeDeletedPagesCoordinated(engine, 0, { automatic: true, allowBulkPurge: true });
      await purgeStaleCheckpoints(engine);
      expect([pass, await state(t.survivor.page_id), await state(t.twin.page_id)]).toEqual([pass, 'purged', 'hidden']);
    }
    expect((await engine.executeRaw<{ body: string }>('SELECT compiled_truth AS body FROM page_versions WHERE page_id=$1', [t.twin.page_id])).map(v => v.body)).toContain('An older text only the copy had.');
    expect((await selectPurgeCandidates(engine, 0, { model: false })).slugs).toContain(t.twin.slug);
  });

  test('a page someone deletes expires as usual; one that was merged before stays, also when it is merged again', async () => {
    const t = await trio();
    await merge(t);
    await write(async tx => { await tx.restorePage(t.twin.slug, { sourceId }); });
    await run("UPDATE slug_aliases SET created_at=created_at-interval '1 day' WHERE source_id=$1 AND alias_slug=$2", [sourceId, t.twin.slug]);
    await run('UPDATE pages SET source_path=$2 WHERE id=$1', [t.twin.page_id, t.origin]);
    await merge(t);
    await age(t);
    await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
    expect(await state(t.twin.page_id)).toBe('hidden');

    await write(async tx => { await tx.restorePage(t.twin.slug, { sourceId }); await tx.softDeletePage(t.twin.slug, { sourceId }); });
    await run("UPDATE pages SET deleted_at=deleted_at-interval '10 days' WHERE id=$1", [t.twin.page_id]);
    await run("UPDATE pages SET deleted_at=now()-interval '10 days' WHERE id=$1", [t.third.page_id]);
    await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
    expect(await state(t.third.page_id)).toBe('purged');
    // An older gbrain that merges a restored page again writes no record, so nothing tells its delete from a person's.
    expect(await state(t.twin.page_id)).toBe('hidden');
  });

  for (const [name, since] of [['a merge', 'record'], ['a merge from before the record existed', 'alias'], ['a merge from before the record existed, seen by one purge', 'purge']] as const) {
    test(`${name}: the merged page outlives a file that a sync renames onto its old name`, async () => {
      const t = await trio();
      await merge(t);
      await age(t);
      if (since !== 'record') await run("DELETE FROM op_checkpoints WHERE op='sync-delete-tombstone' AND fingerprint=$1", [String(t.twin.page_id)]);
      if (since === 'purge') {
        await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
        await run('DELETE FROM slug_aliases WHERE source_id=$1 AND alias_slug=$2', [sourceId, t.twin.slug]);
      }
      const other = await put(`notes/other-${randomUUID().slice(0, 8)}`, 'Another note.', 'notes/other.md');
      expect(await renamePageOntoSlug(engine, { sourceId, oldSlug: other.slug, newSlug: t.twin.slug, to: `${t.twin.slug}.md` })).toBe('renamed');
      await purgeStaleCheckpoints(engine);
      await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
      expect(await state(t.twin.page_id)).toBe('hidden');
      expect(await state(t.survivor.page_id)).toBe('live');
      await run('UPDATE pages SET source_path=NULL WHERE id=$1', [other.page_id]);
    });
  }

  for (const since of ['this version', 'an older version'] as const) test(`an older gbrain on the same brain keeps a page that ${since} merged, also when the kept page has the same hash`, async () => {
    const t = await trio(), hash = randomUUID();
    const hashOf = async (id: number) => (await engine.executeRaw<{ hash: string }>('SELECT content_hash AS hash FROM pages WHERE id=$1', [id]))[0]!.hash;
    await run('UPDATE pages SET content_hash=$3 WHERE id IN ($1,$2)', [t.survivor.page_id, t.twin.page_id, hash]);
    await merge(t);
    if (since === 'an older version') {
      await run("DELETE FROM op_checkpoints WHERE op='sync-delete-tombstone' AND fingerprint=$1", [String(t.twin.page_id)]);
      await run('UPDATE pages SET content_hash=$2 WHERE id=$1', [t.twin.page_id, hash]);
      expect(await olderPurgeKeeps(t.twin.page_id)).toBe(false);
      await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
    } else await age(t);
    await purgeStaleCheckpoints(engine);
    expect(await olderPurgeKeeps(t.twin.page_id)).toBe(true);
    expect((await selectPurgeCandidates(engine, 0, { model: false })).sync_unreviewed).toBe(0);
    await write(tx => tx.restorePage(t.twin.slug, { sourceId }));
    expect(await hashOf(t.twin.page_id)).toBe(hash);
    await write(tx => tx.softDeletePage(t.twin.slug, { sourceId }));
    expect(await olderPurgeKeeps(t.twin.page_id)).toBe(false);
  });

  test('an older gbrain that restores one copy and cleans up its checkpoints still keeps the other copy, and it stays a merged page', async () => {
    const t = await trio(), hash = randomUUID(), second = await put(`${t.twin.slug}-2`, 'One shared body.', t.origin);
    await run('UPDATE pages SET content_hash=$4 WHERE id IN ($1,$2,$3)', [t.survivor.page_id, t.twin.page_id, second.page_id, hash]);
    await merge(t); await merge({ ...t, twin: second });
    await age(t);
    await run('UPDATE pages SET deleted_at=NULL, updated_at=now() WHERE id=$1', [second.page_id]); // v0.60.881.0's restorePage
    expect(await olderPurgeKeeps(t.twin.page_id)).toBe(true);
    const other = await put(`notes/other-${hash.slice(0, 8)}`, 'Another note.', 'notes/other.md');
    expect(await renamePageOntoSlug(engine, { sourceId, oldSlug: other.slug, newSlug: t.twin.slug, to: `${t.twin.slug}.md` })).toBe('renamed');
    await run("DELETE FROM op_checkpoints WHERE op<>'sync-delete-tombstone' AND updated_at<now()-interval '7 days'", []);
    expect(await readMergedTwinIds(engine, [t.twin.page_id])).toEqual(new Set([t.twin.page_id]));
    await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
    expect(await state(t.twin.page_id)).toBe('hidden');
    await run('UPDATE pages SET source_path=NULL WHERE id=$1', [other.page_id]);
  });

  test('a conversation fact gives up its slot only to an equal one, and keeps what the slot said', async () => {
    const say = (entity: string, value: string, expired: boolean, t: Trio, row: number, over: { text?: string; source?: string; until?: string; slot?: string; context?: string } = {}) => run(`INSERT INTO facts (source_id,source_markdown_slug,entity_slug,row_num,fact,source,valid_from,dimension,value,value_hash,dim_status,expired_at,valid_until,context)
      VALUES ($1,$2,$3,$4,$5,$8,'2026-01-02',$10,$6,'same-hash','active',CASE WHEN $7::boolean THEN now() END,$9::timestamptz,$11)`,
    [sourceId, t.third.slug, entity, row, over.text ?? `Asked for ${value} in session ${row}`, value, expired, over.source ?? 'cli:extract-conversation-facts', over.until ?? null, over.slot ?? 'compensation', over.context ?? null]);
    const slots = async (t: Trio) => (await engine.executeRaw<{ entity: string; value: string | null }>('SELECT entity_slug AS entity, value FROM facts WHERE source_markdown_slug=$1 ORDER BY row_num', [t.third.slug])).map(row => [row.entity === t.survivor.slug ? 'kept' : 'copy', row.value]);
    for (const [value, expired] of [['10m', false], ['10M', true]] as const) {
      const t = await trio();
      await say(t.survivor.slug, value, expired, t, 1); await say(t.twin.slug, '10M', false, t, 2);
      await expect(merge(t)).rejects.toMatchObject({ reason: 'twin_evidence_conflicts' });
      expect(await slots(t)).toEqual([['kept', value], ['copy', '10M']]);
    }
    const ended = await trio(); // An observation that has ended is no equal of an active conversation fact.
    await say(ended.survivor.slug, '10M', false, ended, 1, { source: 'manual', until: '2026-02-01' }); await say(ended.twin.slug, '10M', false, ended, 2);
    await expect(merge(ended)).rejects.toMatchObject({ reason: 'twin_evidence_conflicts' });
    expect(await slots(ended)).toEqual([['kept', '10M'], ['copy', '10M']]);
    const t = await trio();
    await say(t.survivor.slug, '10M', false, t, 1); await say(t.twin.slug, '10M', false, t, 2, { text: 'The offer was approved' });
    await merge(t);
    expect(await engine.executeRaw('SELECT fact, context FROM facts WHERE source_markdown_slug=$1 AND row_num=2', [t.third.slug])).toEqual([{ fact: 'The offer was approved', context: '{"slot": "compensation", "value": "10M", "status": "active"}' }]);
    expect(await slots(t)).toEqual([['kept', '10M'], ['kept', null]]);

    // Two facts whose context and slot would read the same if they were only joined.
    const joined = await trio(), split = [['plan', 'Enterprise; budget: 20M', 'Previous terms'], ['budget', '20M', 'Previous terms; plan: Enterprise']] as const;
    for (const [i, [slot, value, context]] of split.entries()) {
      await say(joined.survivor.slug, value, false, joined, i + 1, { slot }); await say(joined.twin.slug, value, false, joined, i + 3, { slot, context });
    }
    await merge(joined);
    const contexts = await engine.executeRaw<{ context: string }>('SELECT context FROM facts WHERE source_markdown_slug=$1 AND row_num>2 ORDER BY row_num', [joined.third.slug]);
    expect(contexts.map(row => row.context)).toEqual(split.map(([slot, value, context]) => `${context}; {"slot": "${slot}", "value": "${value}", "status": "active"}`));
  });

  test('a merge drops no saved version of a large page', async () => {
    const t = await trio();
    await run("UPDATE pages SET compiled_truth=repeat('x ',524289) WHERE id IN ($1,$2)", [t.survivor.page_id, t.twin.page_id]);
    await run("INSERT INTO page_versions (page_id,compiled_truth) SELECT $1, 'version '||n||repeat(' y',524289) FROM generate_series(1,5) n", [t.twin.page_id]);
    const versions = () => engine.executeRaw<{ head: string }>('SELECT left(compiled_truth,9) AS head FROM page_versions WHERE page_id=$1 ORDER BY id', [t.twin.page_id]);
    const before = await versions();
    expect(before).toHaveLength(5);
    await merge(t);
    expect(await state(t.twin.page_id)).toBe('hidden');
    expect(await versions()).toEqual(before);
  });

  test("the merged page, and another page's fact about it, keep their trust tier and who wrote them", async () => {
    const t = await trio();
    await write(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli' } }, () => tx.executeRaw(
      "INSERT INTO facts (source_id,source_markdown_slug,entity_slug,fact,source) VALUES ($1,$2,$3,'Runs the club','test')", [sourceId, t.third.slug, t.twin.slug])));
    const read = async () => (await engine.executeRaw<{ entity_slug: string; trust_tier: string; write_origin: unknown }>('SELECT entity_slug, trust_tier::text AS trust_tier, write_origin FROM facts WHERE source_markdown_slug=$1', [t.third.slug]))[0]!;
    const tier = async () => (await engine.executeRaw<{ trust_tier: string; write_origin: unknown }>('SELECT trust_tier::text AS trust_tier, write_origin FROM pages WHERE id=$1', [t.twin.page_id]))[0]!;
    await write(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'cli' } }, () => tx.executeRaw("UPDATE pages SET compiled_truth='One shared body, checked.' WHERE id=$1", [t.twin.page_id])));
    const page = await tier();
    expect(page.trust_tier).toBe('operator_curated');
    const before = await read();
    expect(before).toMatchObject({ entity_slug: t.twin.slug, trust_tier: 'operator_curated' });
    await maintenanceTransaction(engine, async tx => {
      const [source] = await tx.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [sourceId]);
      await tx.lockPageKeys([t.survivor, t.twin].map(page => ({ sourceId, slug: page.slug })));
      await mergeTwinInto(tx, { sourceId, incarnation: source!.incarnation, survivor: t.survivor, twin: t.twin });
    });
    expect(await read()).toEqual({ ...before, entity_slug: t.survivor.slug });
    expect(await tier()).toEqual(page);
  });

  for (const command of ['gbrain pages purge-deleted --yes', 'the purge_deleted_pages operation']) test(`${command} purges only the pages it asked about, not one that expires after the question, and keeps merged pages`, async () => {
    const t = await trio(), asked = await put(`notes/asked-${randomUUID().slice(0, 8)}`, 'Deleted by a person.'), late = await put(`notes/late-${randomUUID().slice(0, 8)}`, 'Deleted by a person later.');
    await merge(t);
    await age(t);
    for (const page of [asked, late]) await write(tx => tx.softDeletePage(page.slug, { sourceId }));
    await run("UPDATE pages SET deleted_at=deleted_at-interval '100 days' WHERE id=$1", [asked.page_id]);
    const purge = engine.purgeDeletedPages;
    let previews = 0;
    engine.purgeDeletedPages = async function (this: BrainEngine, hours, opts) {
      if (opts?.dryRun && ++previews === 2) await run("UPDATE pages SET deleted_at=deleted_at-interval '100 days' WHERE id=$1", [late.page_id]);
      return purge.call(this, hours, opts);
    };
    const log = spyOn(console, 'log').mockImplementation(() => {});
    let answer: { merged_kept?: number };
    try {
      if (command.startsWith('gbrain')) { await runPages(engine, ['purge-deleted', '--yes', '--json']); answer = JSON.parse(String(log.mock.calls[0]![0])); }
      else answer = await consentedPurgeDeletedPages(engine, 72, true);
    } finally { log.mockRestore(); engine.purgeDeletedPages = purge; }
    expect([await state(asked.page_id), await state(late.page_id), await state(t.twin.page_id)]).toEqual(['purged', 'hidden', 'hidden']);
    expect(previews).toBeGreaterThan(1);
    expect(answer.merged_kept).toBeGreaterThan(0);
  });

  test('a purge removes a merged page only when the question named merged pages', async () => {
    const t = await trio();
    await merge(t);
    expect(purgeConsentRequest(1, 72, true, []).argv).not.toContain('--include-merged');
    expect(purgeConsentRequest(2, 72, true, [], false, 0, 0, [], 0, [], 1)).toMatchObject({ argv: expect.arrayContaining(['--include-merged', '--yes']), user_message: expect.stringContaining('1 of them were merged into another page or hidden again by an undo') });
    const purgeable = async () => ((await readEmbeddingState(engine, { mode: 'full' })).deleted_page_chunks as { purgeable: number }).purgeable;
    await run("INSERT INTO content_chunks (page_id,chunk_index,chunk_text) VALUES ($1,0,'One shared body.')", [t.twin.page_id]);
    const before = await purgeable();
    await age(t);
    expect(await purgeable()).toBe(before);
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runPages(engine, ['purge-deleted', '--yes', '--allow-bulk-purge']);
      expect(await state(t.twin.page_id)).toBe('hidden');
      expect(log.mock.calls.join('\n')).toContain('add --include-merged to purge them too');
      await runPages(engine, ['purge-deleted', '--yes', '--include-merged', '--allow-bulk-purge']);
    } finally { log.mockRestore(); }
    expect(await state(t.twin.page_id)).toBe('purged');
  });

  test('what names a merged page only by its slug outlives a page that took that slug, was deleted and expired', async () => {
    const t = await trio(), entry = randomUUID();
    await run("INSERT INTO retrieval_events (id,op) VALUES ($1,'query')", [entry]);
    for (const [kind, key] of [['page', t.twin.slug], ['link', `${t.twin.slug}|cites|${t.third.slug}`], ['link', `${t.third.slug}|cites|${t.twin.slug}`]]) {
      await run("INSERT INTO retrieval_feedback (event_id,signal,element_kind,source_id,element_key,rating,weight_before,weight_after) VALUES ($1,'explicit',$2,$3,$4,5,0.5,0.6)", [entry, kind, sourceId, key]);
    }
    await run("INSERT INTO open_loops (source_id,dedup_key,loop_type,summary,page_slug,status,detector) VALUES ($1,$2,'commitment_owed_by_me','Sent the draft',$3,'done','manual')", [sourceId, entry, t.twin.slug]);
    await run("INSERT INTO take_proposals (source_id,page_slug,content_hash,prompt_version,proposal_run_id,status,claim_text,kind,holder,weight,model_id) VALUES ($1,$2,'a','b','c','rejected','Proposed','take','user',0.4,'example')", [sourceId, t.twin.slug]);
    await run("INSERT INTO core_edit_notices (source_id,slug,page_id,base_text,actor) VALUES ($1,$2,$3,'Prior text','example')", [sourceId, t.twin.slug, t.twin.page_id]);
    await fact(t.third.slug, 1, 'Joined the club');
    await run("INSERT INTO people_promotion_receipts (id,source_id,source_incarnation,candidate_id,digest,mode,target_slug,state,plan) VALUES ($1,$2,'x',$1,'d','into',$3,'committed',jsonb_build_object('moves', jsonb_build_array(jsonb_build_object('id', (SELECT id FROM facts WHERE source_markdown_slug=$4), 'page', $3::text))))", [entry, sourceId, t.twin.slug, t.third.slug]);
    await merge(t);
    const other = await put(`notes/other-${entry.slice(0, 8)}`, 'Another note.', 'notes/other.md');
    expect(await renamePageOntoSlug(engine, { sourceId, oldSlug: other.slug, newSlug: t.twin.slug, to: `${t.twin.slug}.md` })).toBe('renamed');
    await write(tx => tx.softDeletePage(t.twin.slug, { sourceId }));
    await run("UPDATE pages SET deleted_at=deleted_at-interval '100 days' WHERE id=$1", [other.page_id]);
    await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true });
    expect([await state(other.page_id), await state(t.twin.page_id)]).toEqual(['purged', 'hidden']);
    const moved = `${t.twin.slug}~purged-${t.twin.page_id}`;
    expect((await engine.executeRaw<{ key: string }>('SELECT element_key AS key FROM retrieval_feedback WHERE event_id=$1', [entry])).map(row => row.key).sort()).toEqual([moved, `${moved}|cites|${t.third.slug}`, `${t.third.slug}|cites|${moved}`].sort());
    for (const [table, column] of [['open_loops', 'page_slug'], ['take_proposals', 'page_slug'], ['core_edit_notices', 'slug']]) {
      expect([table, (await engine.executeRaw(`SELECT 1 FROM ${table} WHERE ${column}=$1`, [moved])).length]).toEqual([table, 1]);
    }
    expect(await engine.executeRaw("SELECT target_slug, state, plan->'moves'->0->>'page' AS page FROM people_promotion_receipts WHERE id=$1", [entry])).toEqual([{ target_slug: moved, state: 'committed', page: moved }]);
  });

  for (const [taken, live] of [['after', false], ['before', true]] as const) for (const from of ['the tombstones', 'the purge log'] as const) {
    test(`a backup from ${taken} the merge, restored after both pages were purged, gets neither back (${from})`, () => withEnv({ GBRAIN_HOME: mkdtempSync(join(tmpdir(), 'gbrain-merge-purge-')) }, async () => {
      const hash = randomUUID(), unrelated = await put(`notes/before-${hash.slice(0, 8)}`, 'Edited since the backup.');
      const t = await trio(), pages = [t.survivor, { ...t.twin, slug: `${t.twin.slug}~purged-${t.twin.page_id}` }];
      const ctx = { engine, config: { engine: engine.kind }, remote: false, transport: 'cli', dryRun: false, sourceId, logger: { info() {}, warn() {}, error() {} } } as never;
      await run('UPDATE pages SET content_hash=$3, compiled_truth=$4, source_path=NULL WHERE id IN ($1,$2)', [t.survivor.page_id, t.twin.page_id, hash, `Private text ${hash}`]);
      const read = () => engine.executeRaw<{ id: number; slug: string; hash: string }>('SELECT id, slug, content_hash AS hash FROM pages WHERE id=ANY($1::int[]) ORDER BY id', [pages.map(page => page.page_id)]);
      let backup = await read();
      await merge(t);
      if (!live) backup = await read();
      const incoming = await put(`notes/incoming-${hash.slice(0, 8)}`, 'Another note.', 'notes/incoming.md');
      expect(await renamePageOntoSlug(engine, { sourceId, oldSlug: incoming.slug, newSlug: t.twin.slug, to: `${t.twin.slug}.md` })).toBe('renamed');
      const archivedAt = new Date(Date.now() - 60_000).toISOString();
      const mirror: PurgeMirrorLine[] = [];
      for (const page of pages) {
        const revision = (await engine.readPageSnapshot(page.slug, { sourceId, includeDeleted: true }))!.revision;
        await operationsByName.delete_page!.handler(ctx, { slug: page.slug, source_id: sourceId, purge: true, expected_revision: revision, request_id: randomUUID() });
      }
      const mine = (line: PurgeMirrorLine, requests: Set<string>) => requests.has(line.request);
      const database = await purgeLinesFromDatabase(engine);
      const requests = new Set(database.flatMap(line => line.kind === 'intent' && pages.some(page => page.slug === line.slug) ? [line.request] : []));
      expect(requests.size).toBe(2);
      mirror.push(...(from === 'the tombstones' ? database : readPurgeMirror(purgeMirrorPath())!).filter(line => mine(line, requests)));
      expect(mirror.filter(line => line.kind === 'intent').map(line => (line as { slug?: string }).slug)).toEqual(pages.map(page => page.slug));
      // The restored backup: both pages under their hashes, no tombstone of these purges.
      await run('DELETE FROM page_purges WHERE request_id=ANY($1::uuid[])', [[...requests]]);
      await write(tx => tx.deletePages([t.twin.slug], { sourceId }));
      for (const page of backup) await run(`INSERT INTO pages (id,source_id,slug,type,title,compiled_truth,timeline,frontmatter,content_hash,deleted_at)
        VALUES ($1,$2,$3,'note','Note',$4,'','{}'::jsonb,$5,CASE WHEN $6::boolean THEN now() END)`, [page.id, sourceId, page.slug, `Private text ${hash}`, page.hash, page.slug === t.twin.slug && !live]);
      await run('UPDATE pages SET content_hash=$2 WHERE id=$1', [unrelated.page_id, hash]);
      expect((await replayPurges(engine, { lines: mirror, archivedAt, apply: true })).state).not.toBe('unavailable');
      expect(await engine.executeRaw('SELECT id FROM pages WHERE id=ANY($1::int[])', [[unrelated, ...pages].map(page => page.page_id)])).toEqual([{ id: unrelated.page_id }]);
      const again = (await purgeLinesFromDatabase(engine)).flatMap(line => line.kind === 'intent' && requests.has(line.request) ? [line.slug] : []);
      expect(again.sort()).toEqual(pages.map(page => page.slug).sort());
    }));
  }

  test('every table that references a page has an answer', async () => {
    const tables = await engine.executeRaw<{ name: string }>(`SELECT DISTINCT conrelid::regclass::text AS name FROM pg_constraint WHERE contype='f' AND confrelid='pages'::regclass ORDER BY 1`);
    expect(tables.map(t => t.name.replaceAll('"', '')).sort()).toEqual(Object.keys(TWIN_PAGE_TABLES).sort());
  });
});

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'pipe' });

/** A source whose file two pages record, then a sync that meets them. `facts`: which of the two pages holds the fact; with `both`, each has the same take too. */
async function syncDuplicate(engine: BrainEngine, root: string, facts: 'own' | 'both' | 'none') {
  const OPTS = { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true };
  expect((await performSync(engine, OPTS)).status).toBe('first_sync');
  await dropOriginIndex(engine);
  const [a] = await engine.executeRaw<{ compiled_truth: string; timeline: string | null; trust_tier: string }>("SELECT compiled_truth, timeline, trust_tier::text AS trust_tier FROM pages WHERE slug='notes/a'");
  await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
    await tx.executeRaw("SELECT set_config('gbrain.write_trust_tier', $1, true)", [a!.trust_tier]);
    await tx.putPage('notes/a-copy', { type: 'concept', title: 'A second title', compiled_truth: a!.compiled_truth, timeline: a!.timeline ?? '', frontmatter: {}, content_hash: randomUUID() }, { sourceId: 'default' });
    await tx.executeRaw("UPDATE pages SET source_path='notes/a.md' WHERE slug='notes/a-copy'");
    for (const slug of { own: ['notes/a-copy'], both: ['notes/a', 'notes/a-copy'], none: [] }[facts]) await tx.executeRaw("INSERT INTO facts (source_id,source_markdown_slug,entity_slug,fact,source) VALUES ('default',$1,$1,'Prefers mornings','test')", [slug]);
    if (facts === 'both') await tx.executeRaw("INSERT INTO takes (page_id,row_num,claim,kind,holder,source) SELECT id,1,'Acme Example will grow','take','world','test' FROM pages WHERE slug IN ('notes/a','notes/a-copy')");
  }, TEST_WRITE_ATTRIBUTION));
  writeFileSync(join(root, 'notes/b.md'), '---\ntype: concept\ntitle: B\n---\n\nAnother note.\n');
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'another note');
  return performSync(engine, OPTS);
}

for (const backend of testBackends()) describe(`[${backend}] #13156 the merge a sync runs by itself`, () => {
  const setup = ({ root }: { root: string }) => {
    mkdirSync(join(root, 'notes'), { recursive: true }); git(root, 'init', '-q');
    writeFileSync(join(root, 'notes/a.md'), '---\ntype: concept\ntitle: A\n---\n\nThe committed body.\n');
    git(root, 'add', '-A'); git(root, 'commit', '-qm', 'notes');
  };
  for (const ownFact of [true, false]) test(ownFact ? 'leaves a duplicate that holds a fact of its own, with the fact, and says it needs a person' : 'still folds a duplicate that holds nothing of its own',
    () => managedBrain(async ({ engine, root }) => {
      const result = await syncDuplicate(engine, root, ownFact ? 'own' : 'none');
      const [copy] = await engine.executeRaw<{ live: boolean }>("SELECT deleted_at IS NULL AS live FROM pages WHERE slug='notes/a-copy'");
      expect(copy!.live).toBe(ownFact);
      expect(result.origin_twins_resolved?.twins_merged).toBe(ownFact ? 0 : 1);
      if (!ownFact) {
        await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
          await tx.executeRaw("UPDATE pages SET deleted_at=deleted_at-interval '100 days' WHERE slug='notes/a-copy'");
          await tx.executeRaw("DELETE FROM op_checkpoints WHERE op='sync-delete-tombstone'");
          await tx.executeRaw("UPDATE pages SET content_hash=(SELECT content_hash FROM pages WHERE slug='notes/a') WHERE slug='notes/a-copy'");
        }, TEST_WRITE_ATTRIBUTION));
        expect((await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true })).slugs).toEqual([]);
        expect(await engine.executeRaw("SELECT count(DISTINCT content_hash)::int AS n FROM pages WHERE slug IN ('notes/a','notes/a-copy')")).toEqual([{ n: 2 }]);
        expect((await selectPurgeCandidates(engine, 72, { model: false })).merged_twins).toBe(1);
        expect((await purgeDeletedPagesCoordinated(engine, 72, { allowBulkPurge: true })).slugs).toEqual(['notes/a-copy']);
        return;
      }
      expect(result.origin_twins_resolved?.left_by_reason).toEqual({ twin_evidence_conflicts: 1 });
      expect((await engine.executeRaw<{ fact: string }>("SELECT fact FROM facts WHERE source_markdown_slug='notes/a-copy' AND expired_at IS NULL")).map(r => r.fact)).toEqual(['Prefers mornings']);
      const holds = (await readGitSourceHolds(engine, { sourceIds: ['default'] }))[0]?.holds ?? [];
      expect(holds.map(hold => [hold.path, hold.code])).toEqual([['notes/a.md', 'origin_conflict']]);
      expect(holds[0]!.meta).toMatchObject({ reason: 'twin_evidence_conflicts', canonical_slug: 'notes/a', merge_losses: [expect.stringContaining('notes/a-copy: a fact the survivor does not hold')] });
      expect(holds[0]!.message).toContain('a merge would hide notes/a-copy: a fact');
      expect(holds[0]!.message).toContain('notes/a is the page to keep');
      expect(result.status).toBe('synced');
      const keep = gitHoldFix(holds[0]!);
      expect(keep.argv).toEqual(['gbrain', 'repair', 'origin-twins', '--source', 'default', '--slug', 'notes/a']);
      expect(keep.user_message).toContain('Keep notes/a for this file');
      expect((await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE slug='notes/b' AND deleted_at IS NULL")).length).toBe(1);
    }, { ...(backend === 'postgres' ? { databaseUrl: process.env.DATABASE_URL } : {}), setup }), 180_000);

  test('a restore of the merged copy brings back its own content hash', () => managedBrain(async ({ engine, root, ctx }) => {
    expect((await syncDuplicate(engine, root, 'none')).origin_twins_resolved?.twins_merged).toBe(1);
    const read = async () => (await engine.executeRaw<{ live: boolean; hash: string }>("SELECT deleted_at IS NULL AS live, content_hash AS hash FROM pages WHERE slug='notes/a-copy'"))[0]!;
    const hidden = await read();
    expect(hidden).toEqual({ live: false, hash: expect.stringMatching(/^merged:/) });
    await operationsByName.restore_page!.handler({ ...ctx, remote: false, transport: 'cli' } as never, { slug: 'notes/a-copy', source_id: 'default', force: true, request_id: randomUUID() });
    expect(await read()).toEqual({ live: true, hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  }, { ...(backend === 'postgres' ? { databaseUrl: process.env.DATABASE_URL } : {}), setup }), 180_000);

  for (const [op, params, after] of [
    ['put_page', { content: 'New text.', force: true }, { body: 'New text.', live: true }],
    ['restore_page', { force: true }, { body: 'The committed body.', live: true }],
    ['put_page', { content: 'New text.' }, { body: 'The committed body.', live: false }],
    ['capture', { content: 'New text.' }, { body: 'The committed body.', live: false }],
    ['append_page', { text: 'New text.' }, { body: 'The committed body.', live: false }],
    ['delete_page', {}, { body: 'The committed body.', live: false }],
  ] as const) test(`a connected agent's ${op} ${JSON.stringify(params)} on a merged page's name loses no text, take or fact`, () => managedBrain(async ({ engine, root, ctx }) => {
    expect((await syncDuplicate(engine, root, 'both')).origin_twins_resolved?.twins_merged).toBe(1);
    const rows = async () => ({
      kept: await engine.executeRaw("SELECT title, compiled_truth AS body, deleted_at IS NULL AS live FROM pages WHERE slug='notes/a'"),
      takes: await engine.executeRaw('SELECT p.slug, t.claim, t.active FROM takes t JOIN pages p ON p.id=t.page_id ORDER BY p.slug'),
      facts: await engine.executeRaw('SELECT source_markdown_slug AS slug, entity_slug, fact, expired_at FROM facts ORDER BY 1'),
    });
    const before = await rows();
    expect([before.takes.length, before.facts.length]).toEqual([2, 2]);
    const remote = { ...ctx, remote: true, transport: 'http', takesHoldersAllowList: ['world'] } as never;
    const refused = await operationsByName[op]!.handler(remote, { slug: 'notes/a-copy', source_id: 'default', request_id: randomUUID(), ...params }).then(() => false, () => true);
    expect(refused).toBe(!after.live);
    expect(await rows()).toEqual(before);
    expect(await engine.executeRaw("SELECT compiled_truth AS body, deleted_at IS NULL AS live FROM pages WHERE slug='notes/a-copy'")).toEqual([after]);
    expect((await engine.executeRaw<{ body: string }>("SELECT v.compiled_truth AS body FROM page_versions v JOIN pages p ON p.id=v.page_id WHERE p.slug='notes/a-copy'")).map(v => v.body)).toContain('The committed body.');
  }, { ...(backend === 'postgres' ? { databaseUrl: process.env.DATABASE_URL } : {}), setup }), 180_000);

  for (const [name, op, params, swept] of [
    ['a write', 'put_page', { content: 'New text.', force: true }, false],
    ['a restore', 'restore_page', { force: true }, false],
    ['a write whose merge record is gone', 'put_page', { content: 'New text.', force: true }, true],
  ] as const) test(`${name} on a merged page's name that a connected agent undoes leaves the page a merged page, so the automatic purge keeps it`, () => managedBrain(async ({ engine, root, ctx }) => {
    expect((await syncDuplicate(engine, root, 'both')).origin_twins_resolved?.twins_merged).toBe(1);
    const call = async (operation: string, more: Record<string, unknown>) => operationsByName[operation]!.handler({ ...ctx, remote: true, transport: 'http', takesHoldersAllowList: ['world'] } as never,
      { slug: 'notes/a-copy', source_id: 'default', request_id: randomUUID(), ...more });
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
      await tx.executeRaw("UPDATE slug_aliases SET created_at=created_at-interval '1 day' WHERE alias_slug='notes/a-copy'");
    }, TEST_WRITE_ATTRIBUTION));
    await call(op, params);
    if (swept) await engine.executeRaw("DELETE FROM op_checkpoints WHERE op='sync-delete-tombstone'");
    const [hidden] = await engine.executeRaw<{ id: number }>("SELECT v.id FROM page_versions v JOIN pages p ON p.id=v.page_id WHERE p.slug='notes/a-copy' AND v.is_deleted ORDER BY v.id DESC LIMIT 1");
    await call('revert_version', { version_id: Number(hidden!.id), expected_revision: (await engine.readPageSnapshot('notes/a-copy', { sourceId: 'default', includeDeleted: true }))!.revision });
    const read = async () => (await engine.executeRaw<{ live: boolean; body: string; hash: string }>("SELECT deleted_at IS NULL AS live, compiled_truth AS body, content_hash AS hash FROM pages WHERE slug='notes/a-copy'"))[0];
    expect(await read()).toMatchObject({ live: false, body: 'The committed body.' });

    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
      await tx.executeRaw("UPDATE pages SET deleted_at=deleted_at-interval '10 days' WHERE slug='notes/a-copy'");
      await tx.executeRaw("UPDATE op_checkpoints SET completed_keys=jsonb_set(completed_keys, '{0,deleted_at}', to_jsonb(p.deleted_at)) FROM pages p WHERE p.slug='notes/a-copy' AND op='sync-delete-tombstone' AND fingerprint=p.id::text AND completed_keys->0->>'deleted_at' IS NOT NULL AND (completed_keys->0->>'deleted_at')::timestamptz=p.deleted_at+interval '10 days'");
    }, TEST_WRITE_ATTRIBUTION));
    expect((await purgeDeletedPagesCoordinated(engine, 72, { automatic: true, allowBulkPurge: true })).slugs).toEqual([]);
    expect(await read()).toEqual({ live: false, body: 'The committed body.', hash: expect.stringMatching(/^merged:/) });
    await call('restore_page', { force: true });
    expect(await read()).toEqual({ live: true, body: 'The committed body.', hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  }, { ...(backend === 'postgres' ? { databaseUrl: process.env.DATABASE_URL } : {}), setup }), 180_000);

  test('purging the kept page names the hidden copy and how to remove it', () => managedBrain(async ({ engine, root, ctx }) => {
    expect((await syncDuplicate(engine, root, 'both')).origin_twins_resolved?.twins_merged).toBe(1);
    const purge = async (slug: string) => {
      const revision = (await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))!.revision;
      try { return JSON.stringify(await operationsByName.delete_page!.handler({ ...ctx, remote: false, transport: 'cli' } as never, { slug, source_id: 'default', purge: true, expected_revision: revision, request_id: randomUUID() })); } catch (error) { return (error as Error).message; }
    };
    expect(await purge('notes/a-copy')).toContain('purge the page it was merged into first');
    const purged = JSON.parse(await purge('notes/a')) as { status: string; merged_copies: string[]; residuals: string };
    expect(purged).toMatchObject({ status: 'purged', merged_copies: ['notes/a-copy'] });
    expect(purged.residuals).toContain('gbrain delete notes/a-copy --source-id default --purge');
    const [stored] = await engine.executeRaw<{ hash: string }>("SELECT content_hash AS hash FROM pages WHERE slug='notes/a-copy'");
    expect(JSON.parse(await purge('notes/a-copy'))).toMatchObject({ status: 'purged' });
    // A restore of a backup from before the purge finds the copy by these hashes and purges it again; a later import of the text has the plain one.
    const purges = (await purgeLinesFromDatabase(engine)).flatMap(line => line.kind === 'intent' && line.slug === 'notes/a-copy' ? line.content_hashes ?? [] : []);
    expect(purges).toEqual(expect.arrayContaining([stored!.hash, stored!.hash.replace(/^merged:\d+:/, '')]));
    expect(await engine.executeRaw("SELECT slug FROM pages WHERE slug LIKE 'notes/a%'")).toEqual([]);
  }, { ...(backend === 'postgres' ? { databaseUrl: process.env.DATABASE_URL } : {}), setup }), 180_000);
});
