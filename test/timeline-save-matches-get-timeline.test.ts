/** The timeline text a save writes into a page holds the stored entries `get_timeline` returns for that page's readers. */
import { expect, test } from 'bun:test';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { timelineRepair } from '../src/core/repair/timeline.ts';
import { withheldTimelineRows } from '../src/core/trust/fence-guard.ts';
import { publishMutation } from '../src/core/persistence/coordinator.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { claimNextWrite } from '../src/core/persistence/journal.ts';
import { acquireWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { preparePageMutation } from '../src/core/persistence/page-prepare.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withCoordinatedWrite, withTrustPromotion } from '../src/core/persistence/context.ts';
import { renderMaterializedBullet } from '../src/core/persistence/canonical-projections.ts';
import { propagateTierLowering } from '../src/core/trust/propagation.ts';
import { extractTimelineFromDB } from '../src/commands/extract-timeline-db.ts';
import { pruneTimelineOrphans } from '../src/core/timeline-extract.ts';
import { text, timelineBrains, type TimelineBrain } from './helpers/timeline-rows-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const brain = timelineBrains(testBackends());
const OPEN = 'Kickoff held', DERIVED = 'Budget talk held';
const named = (entries: string[]) => entries.map(entry => [OPEN, DERIVED].find(name => entry.includes(name)) ?? entry).sort();

/** What `get_timeline` filters `DERIVED` by: a page of the second source it was derived from, its source label, or a `needs_rederive` mark. */
const KINDS = ['input', 'label', 'mark'] as const;
type Kind = typeof KINDS[number];

/** A page with two stored entries its text lacks. */
async function seed(b: TimelineBrain, kind: Kind, summary = DERIVED): Promise<number> {
  await b.put(text('Draft.'));
  await b.store(OPEN);
  const id = await b.store(summary);
  await b.engine.transaction(tx => withCoordinatedWrite(tx, [b.ownerSource, b.sourceId], async () => {
    if (kind === 'label') { await tx.executeRaw(`UPDATE timeline_entries SET source = 'life/diary/2026-07-01' WHERE id = $1`, [id]); return; }
    if (kind === 'mark') { await tx.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('timeline_entries', $1, $2, 'test')`, [String(id), b.sourceId]); return; }
    const [origin] = await tx.executeRaw<{ id: number }>(`INSERT INTO pages (slug, type, title, source_id) VALUES ('notes/origin', 'note', 'Origin', $1) RETURNING id`, [b.ownerSource]);
    await tx.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('timeline_entries', $1, 'pages', $2, $3)`, [String(id), String(origin!.id), b.sourceId]);
  }, TEST_WRITE_ATTRIBUTION));
  expect(named((await b.read(b.remote)).timeline)).toEqual([OPEN]);
  return id;
}

async function matches(b: TimelineBrain, kind: Kind): Promise<void> {
  const remote = await b.read(b.remote), owner = await b.read(b.local);
  expect(named(remote.timeline)).toEqual([OPEN]);
  for (const page of [remote.page, owner.page, b.file()]) { expect(page).toContain(OPEN); expect(page).not.toContain(DERIVED); }
  expect(named(owner.timeline)).toEqual(kind === 'mark' ? [OPEN] : [DERIVED, OPEN]);
  expect(await b.rows()).toEqual([DERIVED, OPEN]);
}

for (const kind of KINDS) for (const [name, save] of [
  ['a put without a revision', (b: TimelineBrain) => b.put(text('Second.'), { force: true })],
  ['a put with the revision', async (b: TimelineBrain) => b.put(text('Second.'), { expected_revision: await b.revision() })],
  ['a remote put', (b: TimelineBrain) => b.remotePut(text('Second.'))],
  ['an edit', (b: TimelineBrain) => b.edit('Draft.', 'Second.')],
] as const) test(`${name} writes the entries get_timeline returns, and keeps every stored entry (${kind})`, brain(async b => {
  await seed(b, kind);
  await save(b);
  await matches(b, kind);
  await b.put(b.file().replace('Second.', 'Third.'), { expected_revision: await b.revision() });
  await matches(b, kind);
}), 240_000);

for (const kind of KINDS) test(`gbrain repair timeline counts and writes the same entries (${kind})`, brain(async b => {
  await seed(b, kind);
  const scope = await resolveRepairScope(b.engine, b.sourceId);
  expect((await timelineRepair.plan(b.engine, scope, null)).residuals).toMatchObject({ materializable_rows: 1 });
  await timelineRepair.apply(b.local as never, { source_id: b.sourceId, slug: 'projects/example', cursor: { phase: 0, id: 0 }, action: '', chars: 0 } as never);
  await matches(b, kind);
  expect((await timelineRepair.plan(b.engine, scope, null)).residuals).toMatchObject({ materializable_rows: 0 });
}), 240_000);

const row = async (b: TimelineBrain, id: number) => (await b.engine.executeRaw('SELECT source, summary, detail FROM timeline_entries WHERE id = $1', [id]))[0];
/** Every later pass that removes stored entries whose bullet left the page. */
async function reconcile(b: TimelineBrain): Promise<void> {
  await extractTimelineFromDB(b.engine, { dryRun: false, jsonMode: true, sourceIdFilter: b.sourceId } as never);
  await pruneTimelineOrphans(b.engine, { sourceId: b.sourceId, dryRun: false, coordinated: true });
}
const saves: Array<[string, (b: TimelineBrain, content: string) => Promise<unknown>]> = [
  ['a remote put', (b, content) => b.remotePut(content)],
  ['a synced file edit', (b, content) => b.sync(content)],
];
for (const kind of KINDS) for (const [stored, written] of [['Budget  talk held', DERIVED], [DERIVED, 'Budget  talk held'], [DERIVED, DERIVED]] as const) for (const [name, save] of saves) {
  test(`${name} that writes ${JSON.stringify(written)} leaves the stored entry ${JSON.stringify(stored)} as it was (${kind})`, brain(async b => {
    const id = await seed(b, kind, stored);
    await b.engine.transaction(tx => withCoordinatedWrite(tx, [b.sourceId], () => tx.executeRaw(`UPDATE timeline_entries SET detail = 'Agenda draft' WHERE id = $1`, [id]), TEST_WRITE_ATTRIBUTION));
    const before = await row(b, id);
    const bullet = `- **2026-07-01** | ${kind === 'label' ? 'life/diary/2026-07-01' : 'legacy'} — ${written}`;
    for (const body of ['Second.', 'Third.', 'Fourth.']) {
      await save(b, text(body, bullet));
      expect(b.file()).toContain(body);
      expect(await row(b, id)).toEqual(before);
      expect((await b.rows()).filter(summary => summary.startsWith('Budget'))).toEqual([stored]);
    }
    await save(b, text('Fifth.', '- **2026-08-01** | markdown — Launch review'));
    expect(await row(b, id)).toEqual(before);
    await reconcile(b);
    expect(await row(b, id)).toEqual(before);
    const remote = await b.read(b.remote);
    expect(JSON.stringify([remote, b.file()])).not.toContain('Agenda draft');
  }), 240_000);
}

for (const kind of KINDS) for (const [name, save] of saves) for (const change of ['removed', 'respaced', 'given a detail']) {
  test(`${name} keeps the stored entry when the bullet written from it is ${change} (${kind})`, brain(async b => {
    const id = await seed(b, kind);
    const before = await row(b, id) as { source: string; summary: string; detail: string };
    const bullet = renderMaterializedBullet({ date: '2026-07-01', ...before }, 'projects/example')!;
    await save(b, text('Second.', bullet));
    expect(b.file()).toContain(DERIVED);
    const at = b.file().indexOf('<!-- timeline -->'), below = at === -1 ? '' : `\n${b.file().slice(at)}`;
    const launch = '- **2026-08-01** | markdown — Launch review';
    await save(b, text('Third.', change === 'removed' ? launch : change === 'respaced' ? bullet.replace('Budget talk', 'Budget  talk') : `${bullet}\n  Agenda sent`) + below);
    expect(b.file()).toContain('Third.');
    await save(b, text('Fourth.', launch) + below);
    await reconcile(b);
    expect(await row(b, id)).toEqual(before);
    expect((await b.rows()).filter(summary => summary.startsWith('Budget'))).toEqual([DERIVED]);
    expect(b.file()).not.toContain('Budget');
  }), 240_000);
}

for (const [name, save] of saves) for (const [stored, written] of [['', 'Agenda sent'], ['Agenda draft', '']] as const) {
  test(`${name} that lists and drops an entry with the detail ${JSON.stringify(written)} keeps the stored one with ${JSON.stringify(stored)}`, brain(async b => {
    const id = await seed(b, 'label');
    await b.engine.transaction(tx => withCoordinatedWrite(tx, [b.sourceId], () => tx.executeRaw('UPDATE timeline_entries SET detail = $2 WHERE id = $1', [id, stored]), TEST_WRITE_ATTRIBUTION));
    const before = await row(b, id);
    await save(b, text('Second.', `- **2026-07-01** | life/diary/2026-07-01 — ${DERIVED}${written && `\n  ${written}`}`));
    await save(b, text('Third.', '- **2026-08-01** | markdown — Launch review'));
    await reconcile(b);
    expect(await row(b, id)).toEqual(before);
  }), 240_000);
}

for (const [name, run] of [
  ['gbrain extract timeline', b => extractTimelineFromDB(b.engine, { dryRun: false, jsonMode: true, sourceIdFilter: b.sourceId } as never)],
  ['a coordinated prune', b => pruneTimelineOrphans(b.engine, { sourceId: b.sourceId, dryRun: false, coordinated: true })],
  ['a prune without a coordinator', b => pruneTimelineOrphans(b.engine, { sourceId: b.sourceId, dryRun: false })],
] as Array<[string, (b: TimelineBrain) => Promise<unknown>]>) test(`${name} keeps an entry that is being marked while it runs`, brain(async b => {
  if (b.engine.kind !== 'postgres') return;
  await b.put(text('Draft.', `- **2026-07-01** | legacy — ${OPEN}`));
  await b.put(text('Second.', '- **2026-08-01** | markdown — Launch review'), { expected_revision: await b.revision() });
  const id = await b.store(OPEN);
  const input = await b.engine.transaction(tx => withCoordinatedWrite(tx, [b.otherSource, b.sourceId], async () => {
    const [origin] = await tx.executeRaw<{ id: number }>(`INSERT INTO pages (slug, type, title, source_id) VALUES ('notes/origin', 'note', 'Origin', $1) RETURNING id`, [b.otherSource]);
    await tx.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('timeline_entries', $1, 'pages', $2, $3)`, [String(id), String(origin!.id), b.sourceId]);
    await withTrustPromotion(tx, 'operator_curated', async () => {
      await tx.executeRaw(`UPDATE pages SET trust_tier = 'operator_curated' WHERE source_id = $1`, [b.sourceId]);
      await tx.executeRaw(`UPDATE timeline_entries SET trust_tier = 'agent_written', detail = 'Agenda draft' WHERE id = $1`, [id]);
    });
    return Number(origin!.id);
  }, TEST_WRITE_ATTRIBUTION));
  const before = await row(b, id);
  const written = Promise.withResolvers<void>();
  const mark = b.engine.transaction(tx => withCoordinatedWrite(tx, [b.otherSource], async () => {
    await propagateTierLowering(tx, [{ table: 'pages', id: String(input) }]);
    written.resolve();
    await lockWaited(tx, true);
  }, TEST_WRITE_ATTRIBUTION));
  await written.promise;
  if (name.endsWith('coordinator')) await b.engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
  await run(b);
  await mark;
  expect(await b.engine.executeRaw(`SELECT reason FROM needs_rederive WHERE derived_table = 'timeline_entries' AND derived_id = $1`, [String(id)])).toEqual([{ reason: 'input_lowered' }]);
  expect(await row(b, id)).toEqual(before);
}), 240_000);

for (const kind of ['input', 'mark'] as const) test(`a page that lists a stored entry and drops it keeps the entry (${kind})`, brain(async b => {
  const id = await seed(b, kind);
  await b.remotePut(text('Second.', `- **2026-07-01** | legacy — ${DERIVED}`));
  await b.remotePut(text('Third.', '- **2026-08-01** | markdown — Launch review'));
  await reconcile(b);
  expect(await row(b, id)).toMatchObject({ summary: DERIVED });
}), 240_000);

test('an entry the page lists as stored follows its bullet', brain(async b => {
  await b.put(text('Draft.', '- **2026-07-01** | life/diary/2026-07-01 — Budget talk held'));
  const [{ id }] = await b.engine.executeRaw<{ id: number }>('SELECT t.id FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1', [b.sourceId]) as [{ id: number }];
  await b.edit('Budget talk held', 'Budget talk held\n  Agenda sent');
  expect(await row(b, id)).toMatchObject({ detail: 'Agenda sent' });
  await b.edit('- **2026-07-01** | life/diary/2026-07-01 — Budget talk held\n  Agenda sent', '');
  expect(await b.rows()).toEqual([]);
  await b.engine.transaction(tx => withCoordinatedWrite(tx, [b.sourceId], () => tx.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary, detail)
    SELECT id, '2026-07-01', 'life/diary/2026-07-01', 'Budget talk held', 'Agenda sent' FROM pages WHERE source_id = $1`, [b.sourceId]), TEST_WRITE_ATTRIBUTION));
  await reconcile(b);
  expect(await b.rows()).toEqual([]);
}), 240_000);

for (const [name, save] of saves) for (const detail of ['', 'Agenda sent']) {
  test(`${name} that respaces a listed bullet with the detail ${JSON.stringify(detail)} updates its entry`, brain(async b => {
    const bullet = (summary: string, more: string) => `- **2026-07-01** | life/diary/2026-07-01 — ${summary}${more && `\n  ${more}`}`;
    await b.put(text('Draft.', bullet('Budget talk held', detail)));
    await save(b, text('Second.', bullet('Budget  talk held', 'Agenda approved')));
    const stored = await b.engine.executeRaw('SELECT t.source, t.summary, t.detail FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1', [b.sourceId]);
    expect(stored).toEqual([{ source: 'life/diary/2026-07-01', summary: 'Budget  talk held', detail: 'Agenda approved' }]);
    expect((await b.read(b.remote)).timeline).toEqual([]);
  }), 240_000);

  test(`${name} that respaces a listed bullet with the detail ${JSON.stringify(detail)} keeps both entries that differ from it by spacing`, brain(async b => {
    const bullet = (summary: string, more: string) => `- **2026-07-01** | life/diary/2026-07-01 — ${summary}${more && `\n  ${more}`}`;
    await b.put(text('Draft.', bullet('Budget talk held', detail)));
    const id = await b.store('Budget  talk held');
    await b.engine.transaction(tx => withCoordinatedWrite(tx, [b.sourceId], () => tx.executeRaw(`UPDATE timeline_entries SET source = 'life/diary/2026-07-01', detail = 'Agenda draft' WHERE id = $1`, [id]), TEST_WRITE_ATTRIBUTION));
    await save(b, text('Second.', bullet('Budget   talk held', 'Agenda approved')));
    const stored = await b.engine.executeRaw('SELECT t.summary, t.detail FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1 ORDER BY t.id', [b.sourceId]);
    expect(stored).toEqual([{ summary: 'Budget talk held', detail }, { summary: 'Budget  talk held', detail: 'Agenda draft' }]);
  }), 240_000);
}

test('a concept saved as a note writes the entries get_timeline returns for the note', brain(async b => {
  await b.put(text('Draft.').replace('type: note', 'type: concept'));
  await b.store(OPEN);
  const id = await b.store(DERIVED);
  await b.engine.transaction(tx => withCoordinatedWrite(tx, [b.ownerSource, b.sourceId], async () => {
    const [origin] = await tx.executeRaw<{ id: number }>(`INSERT INTO pages (slug, type, title, source_id) VALUES ('notes/origin', 'note', 'Origin', $1) RETURNING id`, [b.ownerSource]);
    await tx.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('timeline_entries', $1, 'pages', $2, $3)`, [String(id), String(origin!.id), b.sourceId]);
    await tx.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source) SELECT id, $1, 'synthesized_from', 'concept-provenance' FROM pages WHERE source_id = $2`, [origin!.id, b.sourceId]);
  }, TEST_WRITE_ATTRIBUTION));
  await b.put(text('Second.'), { expected_revision: await b.revision() });
  await matches(b, 'input');
}), 240_000);

test('a save of a diary page leaves out the entries get_timeline leaves out', brain(async b => {
  await b.put(text('Draft.'));
  await b.store(OPEN);
  await b.put(text('Second.'), { expected_revision: await b.revision() });
  expect((await b.read(b.remote)).timeline).toEqual([]);
  expect(b.file()).not.toContain(OPEN);
  expect((await b.read(b.local)).timeline).toEqual([OPEN]);
}, 'life/diary/2026-07-01'), 240_000);

for (const [name, table, policy] of [
  ['derivation_inputs', 'derivation_inputs', "USING (derived_table = 'pages')"],
  ['needs_rederive', 'needs_rederive', "USING (derived_table <> 'timeline_entries')"],
  ['a restricted needs_rederive', 'needs_rederive', 'USING (true)'],
  ['owner_only_marks', 'owner_only_marks', "USING (row_table = 'pages')"],
] as const) test(`a login that reads part of ${name} withholds every entry`, brain(async b => {
  if (b.engine.kind !== 'postgres') return;
  await b.put(text('Draft.'));
  const id = await b.store(OPEN);
  expect(await withheldTimelineRows(b.engine, [id])).toEqual([]);
  const role = `timeline_reader_${Math.random().toString(36).slice(2, 10)}`;
  await b.engine.executeRaw(`CREATE ROLE ${role}`);
  try {
    await b.engine.executeRaw(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${role}`);
    await b.engine.executeRaw(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
    await b.engine.executeRaw(`CREATE POLICY ${role} ON ${table} FOR SELECT TO ${role} ${policy}`);
    if (name.startsWith('a restricted')) await b.engine.executeRaw(`CREATE POLICY ${role}_r ON ${table} AS RESTRICTIVE FOR SELECT TO ${role} USING (derived_table <> 'timeline_entries')`);
    for (const open of await b.engine.executeRaw<{ t: string }>(`SELECT relname AS t FROM pg_class WHERE relrowsecurity AND relnamespace = 'public'::regnamespace AND relname <> '${table}'`)) {
      await b.engine.executeRaw(`CREATE POLICY ${role} ON ${open.t} FOR SELECT TO ${role} USING (true)`);
    }
    await b.engine.transaction(async tx => {
      await tx.executeRaw(`SET LOCAL ROLE ${role}`);
      expect((await withheldTimelineRows(tx, [id])).map(r => Number(r.id))).toEqual([id]);
    });
  } finally {
    await disposePersistenceConsumer(b.engine);
    await b.engine.transaction(async tx => {
      // Every table's lock before DROP OWNED touches its pg_class row: autovacuum holds the lock and then wants the row, so the other order can deadlock.
      const [{ tables }] = await tx.executeRaw<{ tables: string }>(`SELECT string_agg(quote_ident(relname), ', ') AS tables FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'`) as [{ tables: string }];
      await tx.executeRaw(`LOCK TABLE ${tables} IN ACCESS EXCLUSIVE MODE`);
      await tx.executeRaw(`DROP OWNED BY ${role}`);
      await tx.executeRaw(`DROP ROLE ${role}`);
    });
  }
}), 240_000);

/** Claims and prepares a save of `content` without publishing it. */
async function preparedSave(b: TimelineBrain, content: string) {
  const lock = (await acquireWorktree((await getWorktreeBinding(b.engine, b.sourceId))!, 5000))!;
  try {
    await expect(b.put(content, { expected_revision: await b.revision() })).rejects.toMatchObject({ code: 'write_pending' });
    await disposePersistenceConsumer(b.engine);
  } finally { await lock.release(); }
  const claimed = (await claimNextWrite(b.engine, localHostId()))!;
  return { claimed, prepared: await preparePageMutation(b.engine, claimed, { engine: b.engine.kind, embedding_disabled: true }) };
}

test('an entry get_timeline starts to filter between preparation and publication stops the save', brain(async b => {
  await b.put(text('Draft.'));
  const id = await b.store(OPEN);
  const before = b.file(), revision = await b.revision();
  const { claimed, prepared } = await preparedSave(b, text('Second.'));
  expect(prepared.file!.content).toContain(OPEN);
  const outcome = await publishMutation(b.engine, claimed, prepared, localHostId(), { boundary: async name => {
    if (name === 'prepared') await b.engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('timeline_entries', $1, $2, 'test')`, [String(id), b.sourceId]);
  } });
  expect(outcome).toMatchObject({ state: 'conflict', error_code: 'revision_conflict' });
  expect(b.file()).toBe(before);
  expect(await b.revision()).toBe(revision);
  await b.put(text('Second.'), { expected_revision: revision });
  expect(b.file()).toContain('Second.');
  expect(b.file()).not.toContain(OPEN);
  expect(await b.rows()).toEqual([OPEN]);
}), 240_000);

for (const [name, first, next] of [
  ['drops', `- **2026-07-01** | legacy — ${OPEN}`, '- **2026-08-01** | markdown — Launch review'],
  ['respaces', `- **2026-07-01** | legacy — ${OPEN}`, '- **2026-07-01** | legacy — Kickoff  held'],
  ['gives a detail to', `- **2026-07-01** | legacy — ${OPEN}`, `- **2026-07-01** | legacy — ${OPEN}\n  Agenda sent`],
] as const) test(`a save that ${name} a bullet keeps the entry get_timeline started to filter after preparation`, brain(async b => {
  await b.put(text('Draft.', first));
  const [{ id }] = await b.engine.executeRaw<{ id: number }>('SELECT t.id FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1', [b.sourceId]) as [{ id: number }];
  const before = await row(b, id);
  const { claimed, prepared } = await preparedSave(b, text('Second.', next));
  const outcome = await publishMutation(b.engine, claimed, prepared, localHostId(), { boundary: async at => {
    if (at === 'prepared') await b.engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('timeline_entries', $1, $2, 'test')`, [String(id), b.sourceId]);
  } });
  expect(outcome).toMatchObject({ state: 'committed' });
  expect(await row(b, id)).toEqual(before);
  expect((await b.rows()).filter(summary => summary.startsWith('Kickoff'))).toEqual([OPEN]);
}), 240_000);

/** Resolves once a connection waits for a lock (asked on a transaction's own connection: for one of its locks), so no test depends on how long that wait may last. */
async function lockWaited(engine: TimelineBrain['engine'], own = false): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if ((await engine.executeRaw(`SELECT 1 FROM pg_locks l WHERE NOT l.granted${own ? ' AND pg_backend_pid() = ANY(pg_blocking_pids(l.pid))' : ''}`)).length) return;
    await Bun.sleep(10);
  }
  throw new Error('no connection waited for a lock');
}

for (const [name, from] of [['is being marked while the save checks it stops the save', 'prepared'], ['is marked after the save checked it is marked after the save', 'before_publication']] as const) {
  test(`an entry that ${name}`, brain(async b => {
    if (b.engine.kind !== 'postgres') return;
    await b.put(text('Draft.'));
    const id = await b.store(OPEN, { confirmed: true }), other = b.otherSource, before = b.file();
    const input = await b.engine.transaction(tx => withCoordinatedWrite(tx, [other, b.sourceId], async () => {
      const [origin] = await tx.executeRaw<{ id: number }>(`INSERT INTO pages (slug, type, title, source_id) VALUES ('notes/origin', 'note', 'Origin', $1) RETURNING id`, [other]);
      await tx.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('timeline_entries', $1, 'pages', $2, $3)`, [String(id), String(origin!.id), b.sourceId]);
      return Number(origin!.id);
    }, TEST_WRITE_ATTRIBUTION));
    const { claimed, prepared } = await preparedSave(b, text('Second.'));
    expect(prepared.file!.content).toContain(OPEN);
    const order: string[] = [];
    let mark: Promise<unknown> | undefined;
    const outcome = await publishMutation(b.engine, claimed, prepared, localHostId(), { boundary: async at => {
      if (at === 'before_commit') order.push('saved');
      if (at !== from) return;
      const written = Promise.withResolvers<void>();
      mark = b.engine.transaction(tx => withCoordinatedWrite(tx, [other], async () => {
        await propagateTierLowering(tx, [{ table: 'pages', id: String(input) }]);
        written.resolve();
        if (at === 'prepared') await lockWaited(tx, true);
        order.push('marked');
      }, TEST_WRITE_ATTRIBUTION));
      await (at === 'prepared' ? written.promise : lockWaited(b.engine));
    } });
    await mark;
    expect(await b.engine.executeRaw(`SELECT reason FROM needs_rederive WHERE derived_table = 'timeline_entries' AND derived_id = $1`, [String(id)])).toEqual([{ reason: 'input_lowered' }]);
    expect(order).toEqual(from === 'prepared' ? ['marked'] : ['saved', 'marked']);
    if (from === 'prepared') { expect(outcome).toMatchObject({ state: 'conflict', error_code: 'revision_conflict' }); expect(b.file()).toBe(before); }
    else expect(outcome).toMatchObject({ state: 'committed' });
  }), 240_000);
}
