/**
 * A fact filed on no page names its page only in `context` and in the session that wrote it. It goes with that page: when
 * the page is renamed, steps aside for another one, or is erased.
 *
 * 1. Protects: src/core/persistence/context-facts.ts, called by both ways a page moves onto a deleted page's name and by
 *    every cleanup that erases a page.
 * 2. Fails when: such a fact stays under a name its page no longer has; when a page takes, or loses, a fact that another
 *    page left under a name both of them had; or when a cleanup changes how an erased page's facts read.
 * 3. Real seams: put_page, a rename onto a deleted page, the nightly cleanup, an ordered purge and recall, for the owner
 *    and a member, with managed writing on and off, on PGLite and Postgres.
 */
import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, spyOn, test } from 'bun:test';
import { renamePageOntoSlug } from '../src/commands/sync/rename-collision.ts';
import { carryRenameIdentity } from '../src/commands/sync/renames.ts';
import { recordSlugLineAlias } from '../src/core/page-state/rename-alias.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { claimContextFacts, returnContextFacts } from '../src/core/persistence/context-facts.ts';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
import { vacateTombstoneForRename } from '../src/core/persistence/sync-rename-tombstone.ts';
import { keptBrain, type KeptBrain } from './helpers/kept-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

const PLAN = 'notes/plan', MOVED = 'notes/moved', OPEN = 'notes/open', LATER = 'notes/later', ALICE = 'people/alice-example';
const PLAN_FACT = 'Alice keeps the blue folder', OPEN_FACT = 'Alice drinks green tea', OLD_FACT = 'Alice kept the red folder', SYNC_FACT = 'Alice files the green folder';
const page = (title: string, ...labels: string[]) => ['---', `title: ${title}`, 'type: note', ...labels, '---', `${title} text.`, ''].join('\n');
const PRIVATE = 'visibility: private';

/** A row as it was written before facts were filed on their page. */
const oldRow = (at: KeptBrain, fact: string, slug: string, set = '') => at.raw(async () => {
  await at.engine.executeRaw("INSERT INTO facts (source_id, fact, entity_slug, visibility, source, context) VALUES ('default', $1, $2, 'world', 'mcp:put_page', $3)", [fact, ALICE, slug]);
  if (set) await at.engine.executeRaw(`UPDATE facts SET ${set} WHERE fact = $1`, [fact]);
});
const contexts = async (at: KeptBrain) => Object.fromEntries((await at.engine.executeRaw<{ fact: string; context: string; live: boolean }>('SELECT fact, context, expired_at IS NULL AS live FROM facts')).map(row => [row.fact, [row.context, row.live]]));
const FACTS = [PLAN_FACT, OPEN_FACT, OLD_FACT, SYNC_FACT];
const memberSees = async (at: KeptBrain, params: Record<string, unknown> = {}) => {
  const text = await at.member('recall', { entity: ALICE, ...params });
  return FACTS.filter(fact => text.includes(fact));
};
const ownerSees = async (at: KeptBrain) => { const text = JSON.stringify(await at.call('recall', { entity: ALICE })); return FACTS.filter(fact => text.includes(fact)); };

/** Moves a page to a name whose page is deleted, as the sync of a renamed file does. */
async function moveOntoDeleted(at: KeptBrain, managed: boolean, from: string, to: string): Promise<void> {
  const fail = () => new Error('the deleted page could not step aside');
  const tombstoneId = await at.id(to);
  if (managed) await at.raw(() => at.engine.transaction(async tx => {
    await vacateTombstoneForRename(tx, { sourceId: 'default', slug: to, tombstoneId, onMissing: fail, onAccessRestricted: fail });
    expect(await tx.updateSlug(from, to, { sourceId: 'default' })).toBe(1);
  }));
  else expect(await at.raw(() => renamePageOntoSlug(at.engine, { sourceId: 'default', oldSlug: from, newSlug: to, to: `${to}.md` }))).toBe('renamed');
}
async function rename(at: KeptBrain, from: string, to: string): Promise<void> {
  await at.raw(() => at.engine.updateSlug(from, to, { sourceId: 'default' }));
  await at.raw(() => at.engine.executeRaw('UPDATE pages SET source_path = $2 WHERE slug = $1 AND source_path IS NOT NULL', [to, `${to}.md`]));
  if (existsSync(join(at.root, `${from}.md`))) renameSync(join(at.root, `${from}.md`), join(at.root, `${to}.md`));
}

for (const backend of testBackends()) for (const managed of [true, false]) describe(`${backend}, managed writing ${managed ? 'on' : 'off'}`, () => {
  const brain = (name: string, run: (at: KeptBrain) => Promise<void>) => test(name, () => keptBrain(backend, managed, run), 180_000);

  for (const labels of [[], [PRIVATE]]) brain(`a confirmed public fact of a renamed ${labels.length ? 'private page opens to nobody' : 'open page stays'} when a cleanup erases the page (#13276)`, async at => {
    await at.put(LATER, page('Plan', ...labels));
    await oldRow(at, PLAN_FACT, LATER, "source_session = 'put_page:notes/later'");
    const [fact] = await at.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact = $1', [PLAN_FACT]);
    expect(await at.raw(() => setRowTier(at.engine, { table: 'facts', id: Number(fact!.id), sourceId: 'default', tier: 'user_confirmed', ceiling: 'user_confirmed' }))).toBe(true);
    await rename(at, LATER, PLAN);
    await at.remove(PLAN);
    await at.night();
    for (const params of [{}, { include_expired: true }]) expect(await memberSees(at, params)).toEqual(labels.length ? [] : [PLAN_FACT]);
    if (!labels.length) expect(await ownerSees(at)).toEqual([PLAN_FACT]);
  });

  brain('a page moved onto the name of a deleted one keeps its own facts and takes none', async at => {
    await at.put(PLAN, page('Plan', PRIVATE));
    await at.put(OPEN, page('Open'));
    await oldRow(at, PLAN_FACT, `${PLAN} — from the note`);
    await oldRow(at, OLD_FACT, PLAN, 'valid_until = now()');
    await oldRow(at, SYNC_FACT, PLAN, `source = 'sync:import', source_session = 'sync:${PLAN}'`);
    await oldRow(at, OPEN_FACT, `${OPEN} — from the note`, `source_session = 'put_page:${OPEN}'`);
    expect(await memberSees(at)).toEqual([OPEN_FACT]);
    await at.remove(PLAN);
    const gone = `${PLAN}~purged-${await at.id(PLAN)}`;
    await moveOntoDeleted(at, managed, OPEN, PLAN);
    const rows = await contexts(at);
    expect([rows[PLAN_FACT], rows[OLD_FACT], rows[SYNC_FACT]]).toEqual([[`${gone} — from the note`, true], [gone, true], [gone, true]]);
    for (const params of [{}, { include_expired: true }]) expect(await memberSees(at, params)).toEqual([OPEN_FACT]);
    await at.night();
    for (const params of [{}, { include_expired: true }]) expect(await memberSees(at, params)).toEqual([OPEN_FACT]);
    expect(await ownerSees(at)).toEqual([OPEN_FACT]);
  });

  brain('a page that had another name before it stepped aside brings the facts written under that one', async at => {
    await at.put(LATER, page('Plan', PRIVATE));
    await at.put(OPEN, page('Open'));
    await oldRow(at, PLAN_FACT, LATER, `source_session = 'put_page:${LATER}'`);
    await rename(at, LATER, PLAN);
    await at.remove(PLAN);
    await moveOntoDeleted(at, managed, OPEN, PLAN);
    if (!managed) expect(await at.engine.executeRaw("SELECT alias_slug FROM slug_aliases WHERE canonical_slug LIKE '%~purged-%'")).toEqual([]);
    for (const params of [{}, { include_expired: true }]) expect(await memberSees(at, params)).toEqual([]);
    await at.night();
    for (const params of [{}, { include_expired: true }]) expect(await memberSees(at, params)).toEqual([]);
    expect(await ownerSees(at)).toEqual([]);
  });

  brain('the facts of an erased page read as before', async at => {
    await at.put(PLAN, page('Plan', PRIVATE));
    await at.put(OPEN, page('Open'));
    await oldRow(at, PLAN_FACT, PLAN);
    await oldRow(at, OLD_FACT, PLAN, `source_markdown_slug = '${PLAN}'`);
    await oldRow(at, OPEN_FACT, OPEN);
    await at.remove(PLAN);
    await at.remove(OPEN);
    const before = (await at.engine.executeRaw('SELECT 1 FROM facts')).length;
    await at.night();
    const kept = (await at.engine.executeRaw('SELECT 1 FROM facts')).length === before;
    expect(await memberSees(at)).toEqual([]);
    expect(await memberSees(at, { include_expired: true })).toEqual(kept ? [OPEN_FACT] : []);
  });

  for (const how of ['the nightly cleanup', 'an ordered purge']) brain(`${how} reaches the facts a page left under its old name`, async at => {
    await at.put(PLAN, page('Plan', PRIVATE));
    await at.put(OPEN, page('Open'));
    await oldRow(at, PLAN_FACT, PLAN);
    await oldRow(at, OPEN_FACT, OPEN);
    await rename(at, PLAN, MOVED);
    expect(await memberSees(at)).toEqual([OPEN_FACT]);
    if (how === 'an ordered purge') await at.call('delete_page', { slug: MOVED, purge: true });
    else { await at.remove(MOVED); await at.night(); }
    await rename(at, OPEN, PLAN);
    expect((await contexts(at))[PLAN_FACT]?.[1] ?? false).toBe(false);
    for (const params of [{}, { include_expired: true }]) expect(await memberSees(at, params)).toEqual([OPEN_FACT]);
    expect(await ownerSees(at)).toEqual([OPEN_FACT]);
  });

  brain('a fact another page left under the name stays with that page', async at => {
    await at.put(PLAN, page('Open'));
    await oldRow(at, OPEN_FACT, PLAN);
    await rename(at, PLAN, OPEN);
    await at.put(PLAN, page('Plan', PRIVATE));
    await oldRow(at, PLAN_FACT, PLAN);
    await rename(at, PLAN, MOVED);
    await at.remove(MOVED);
    await at.night();
    const rows = await contexts(at);
    expect(rows[OPEN_FACT]).toEqual([PLAN, true]);
    for (const params of [{}, { include_expired: true }]) expect(await memberSees(at, params)).toEqual([OPEN_FACT]);
  });

  const purge = (at: KeptBrain, slug: string) => at.call('delete_page', { slug, purge: true });

  brain('a page that came back to its name keeps its facts when another one that had it is erased', async at => {
    await at.put(PLAN, page('Open'));
    await oldRow(at, OPEN_FACT, PLAN);
    await rename(at, PLAN, OPEN);
    await at.put(PLAN, page('Other'));
    await rename(at, PLAN, MOVED);
    await rename(at, OPEN, PLAN);
    await purge(at, MOVED);
    expect((await contexts(at))[OPEN_FACT]).toEqual([PLAN, true]);
    expect(await memberSees(at)).toEqual([OPEN_FACT]);
  });

  brain('a fact written on a page that came back and left again is not erased with a later page of that name', async at => {
    await at.put(PLAN, page('Open'));
    await rename(at, PLAN, OPEN);
    await rename(at, OPEN, PLAN);
    await oldRow(at, OPEN_FACT, PLAN);
    await rename(at, PLAN, OPEN);
    await at.put(PLAN, page('Other'));
    await rename(at, PLAN, MOVED);
    await purge(at, MOVED);
    expect((await contexts(at))[OPEN_FACT]).toEqual([PLAN, true]);
  });

  brain('a page keeps its facts when a page that only has its name as an alias is erased', async at => {
    await at.put(PLAN, page('Open'));
    await oldRow(at, OPEN_FACT, PLAN);
    await at.put(MOVED, page('Other'));
    await at.remove(PLAN);
    await at.raw(() => at.engine.transaction(tx => recordSlugLineAlias(tx, 'default', PLAN, MOVED)));
    await purge(at, MOVED);
    await at.call('restore_page', { slug: PLAN });
    expect((await contexts(at))[OPEN_FACT]).toEqual([PLAN, true]);
    expect(await memberSees(at)).toEqual([OPEN_FACT]);
  });

  brain('a deleted page that took over a name another page left keeps the facts it brought along', async at => {
    await at.put(LATER, page('Plan', PRIVATE));
    await oldRow(at, PLAN_FACT, LATER);
    await at.put(PLAN, page('Open'));
    await rename(at, PLAN, OPEN);
    await rename(at, LATER, PLAN);
    await at.remove(PLAN);
    const gone = `${PLAN}~purged-${await at.id(PLAN)}`;
    await at.put(MOVED, page('Other'));
    await moveOntoDeleted(at, managed, MOVED, PLAN);
    await purge(at, PLAN);
    expect((await contexts(at))[PLAN_FACT]).toEqual([gone, true]);
    expect(await memberSees(at)).toEqual([]);
  });

  brain('a name that several pages had, one of them erased, still tells whose a later fact is', async at => {
    for (const [title, to] of [['First', OPEN], ['Second', LATER]] as const) { await at.put(PLAN, page(title)); await rename(at, PLAN, to); }
    await purge(at, OPEN);
    await at.put(PLAN, page('Plan', PRIVATE));
    await oldRow(at, PLAN_FACT, PLAN);
    await rename(at, PLAN, MOVED);
    await at.put(PLAN, page('Third'));
    await purge(at, MOVED);
    for (const params of [{}, { include_expired: true }]) expect(await memberSees(at, params)).toEqual([]);
  });

  brain('a deleted page takes no fact along that was written before it was there', async at => {
    for (const [title, to] of [['First', LATER], ['Second', MOVED]] as const) { await at.put(PLAN, page(title)); await rename(at, PLAN, to); }
    await purge(at, LATER);
    await at.put(PLAN, page('Open'));
    await oldRow(at, OPEN_FACT, PLAN);
    await rename(at, PLAN, OPEN);
    await at.put(PLAN, page('Third'));
    await at.remove(PLAN);
    await at.put(LATER, page('Fourth'));
    await moveOntoDeleted(at, managed, LATER, PLAN);
    expect((await contexts(at))[OPEN_FACT]).toEqual([PLAN, true]);
    await at.night();
    expect((await contexts(at))[OPEN_FACT]).toEqual([PLAN, true]);
  });

  brain('a restored page keeps its facts when the page its name was an alias of is erased', async at => {
    await at.put(MOVED, page('Other'));
    await at.put(PLAN, page('Open'));
    await oldRow(at, OPEN_FACT, PLAN);
    await at.remove(PLAN);
    await at.raw(() => at.engine.transaction(tx => recordSlugLineAlias(tx, 'default', PLAN, MOVED)));
    await at.call('restore_page', { slug: PLAN });
    await purge(at, MOVED);
    expect((await contexts(at))[OPEN_FACT]).toEqual([PLAN, true]);
    expect(await memberSees(at)).toEqual([OPEN_FACT]);
  });

  brain('an older page that only passed through a name takes no fact from it', async at => {
    await at.put(LATER, page('Other'));
    await at.put(PLAN, page('Open'));
    await rename(at, PLAN, OPEN);
    await rename(at, OPEN, PLAN);
    await oldRow(at, OPEN_FACT, PLAN);
    await rename(at, PLAN, OPEN);
    await rename(at, LATER, PLAN);
    await rename(at, PLAN, MOVED);
    await purge(at, MOVED);
    expect((await contexts(at))[OPEN_FACT]).toEqual([PLAN, true]);
    expect(await ownerSees(at)).toEqual([OPEN_FACT]);
  });

  brain('a page that goes on as a newer one takes its facts along', async at => {
    await at.put(LATER, page('Other'));
    await at.put(PLAN, page('Plan', PRIVATE));
    await oldRow(at, PLAN_FACT, PLAN);
    await at.put(OPEN, page('Plan', PRIVATE));
    await at.raw(() => carryRenameIdentity(at.engine, 'default', PLAN, OPEN));
    await at.remove(PLAN);
    await moveOntoDeleted(at, managed, LATER, PLAN);
    await rename(at, PLAN, MOVED);
    await at.put(PLAN, page('Third'));
    await purge(at, OPEN);
    for (const params of [{}, { include_expired: true }]) expect(await memberSees(at, params)).toEqual([]);
  });

  brain('when it is unclear whose a fact is, erasing one of the pages keeps the row and that page\'s setting', async at => {
    await at.put(PLAN, page('Plan', PRIVATE));
    await rename(at, PLAN, MOVED);
    await rename(at, MOVED, PLAN);
    await oldRow(at, PLAN_FACT, PLAN);
    await rename(at, PLAN, MOVED);
    // A brain that went through this before the page behind the name was told apart: the last leave is not on record.
    await at.raw(() => at.engine.executeRaw("UPDATE slug_aliases SET created_at = (SELECT min(created_at) FROM slug_rename_history) WHERE alias_slug = $1", [PLAN]));
    await at.put(PLAN, page('Open'));
    await at.raw(() => at.engine.executeRaw("UPDATE pages SET created_at = created_at - interval '1 day' WHERE slug = $1", [PLAN]));
    await rename(at, PLAN, OPEN);
    await at.put(PLAN, page('Third'));
    await purge(at, MOVED);
    expect(await memberSees(at)).toEqual([]);
    expect(await ownerSees(at)).toEqual([PLAN_FACT]);
  });

  brain('a new page on the name of an erased one never takes over its fact, whatever happened to the name', async at => {
    await at.put(LATER, page('Older'));
    await at.put(PLAN, page('First'));
    await rename(at, PLAN, OPEN);
    await at.put(PLAN, page('Plan', PRIVATE));
    await oldRow(at, PLAN_FACT, PLAN);
    await rename(at, PLAN, MOVED);
    await purge(at, OPEN);
    await rename(at, LATER, PLAN);
    await purge(at, MOVED);
    for (const params of [{}, { include_expired: true }]) expect(await memberSees(at, params)).toEqual([]);
  });

  brain('a page keeps the facts it brought along as a newer row when a page that had its name is erased', async at => {
    await at.put(PLAN, page('First'));
    await rename(at, PLAN, MOVED);
    await at.put(LATER, page('Open'));
    await oldRow(at, OPEN_FACT, LATER);
    await at.put(PLAN, page('Open'));
    await at.raw(() => carryRenameIdentity(at.engine, 'default', LATER, PLAN));
    await purge(at, MOVED);
    expect((await contexts(at))[OPEN_FACT]).toEqual([PLAN, true]);
    expect(await memberSees(at)).toEqual([OPEN_FACT]);
  });

  brain('a page that left its name and came back twice keeps its facts when a page that had the name is erased', async at => {
    await at.put(PLAN, page('First'));
    await rename(at, PLAN, OPEN);
    await at.put(PLAN, page('Open'));
    await rename(at, PLAN, LATER);
    await rename(at, LATER, PLAN);
    await oldRow(at, OPEN_FACT, PLAN);
    await rename(at, PLAN, LATER);
    await rename(at, LATER, PLAN);
    await purge(at, OPEN);
    expect((await contexts(at))[OPEN_FACT]).toEqual([PLAN, true]);
    expect(await memberSees(at)).toEqual([OPEN_FACT]);
  });

  brain('a page that goes on as a newer row settles what it left under earlier names too', async at => {
    await at.put(LATER, page('Plan', PRIVATE));
    await oldRow(at, PLAN_FACT, LATER);
    await rename(at, LATER, PLAN);
    await at.put(LATER, page('Other'));
    await rename(at, LATER, OPEN);
    await at.put(MOVED, page('Plan', PRIVATE));
    await at.raw(() => carryRenameIdentity(at.engine, 'default', PLAN, MOVED));
    await at.put(LATER, page('Third'));
    await purge(at, MOVED);
    for (const params of [{}, { include_expired: true }]) expect(await memberSees(at, params)).toEqual([]);
  });

  brain('erasing a page changes nothing that another page wrote before or after it had the name', async at => {
    await at.put(PLAN, page('Plan', PRIVATE));
    await rename(at, PLAN, MOVED);
    await at.put(PLAN, page('Open'));
    await oldRow(at, OPEN_FACT, PLAN);
    await rename(at, PLAN, OPEN);
    await at.put(PLAN, page('Later', PRIVATE));
    await rename(at, PLAN, LATER);
    await purge(at, MOVED);
    await purge(at, LATER);
    expect((await contexts(at))[OPEN_FACT]).toEqual([PLAN, true]);
    expect(await memberSees(at)).toEqual([OPEN_FACT]);
  });

  brain('a page that goes on as a row from after the fact settles what it left under its first name', async at => {
    await at.put(LATER, page('Plan'));
    await oldRow(at, PLAN_FACT, LATER);
    await at.put(MOVED, page('Plan'));
    await rename(at, LATER, PLAN);
    await at.raw(() => carryRenameIdentity(at.engine, 'default', PLAN, MOVED));
    await at.put(MOVED, page('Plan', PRIVATE));
    await purge(at, MOVED);
    for (const params of [{}, { include_expired: true }]) expect(await memberSees(at, params)).toEqual([]);
  });

  brain('a page that another page was merged into settles its own fact when it is erased', async at => {
    await at.put(PLAN, page('Open'));
    await rename(at, PLAN, OPEN);
    await at.put(PLAN, page('Plan', PRIVATE));
    await oldRow(at, PLAN_FACT, PLAN);
    await at.put(LATER, page('Plan', PRIVATE));
    await at.raw(() => carryRenameIdentity(at.engine, 'default', LATER, PLAN));
    await rename(at, PLAN, MOVED);
    await purge(at, MOVED);
    for (const params of [{}, { include_expired: true }]) expect(await memberSees(at, params)).toEqual([]);
  });

  brain('a new page in the row of one that went on elsewhere does not claim its fact', async at => {
    await at.put(LATER, page('Open'));
    await rename(at, LATER, OPEN);
    await at.put(LATER, page('Plan'));
    await oldRow(at, PLAN_FACT, LATER);
    await at.put(PLAN, page('Plan'));
    await at.raw(() => carryRenameIdentity(at.engine, 'default', LATER, PLAN));
    await at.remove(LATER);
    await at.put(PLAN, page('Plan', PRIVATE));
    await at.put(LATER, page('Third'));
    await purge(at, PLAN);
    for (const params of [{}, { include_expired: true }]) expect(await memberSees(at, params)).toEqual([]);
  });

  brain('a page that came from another name after the first one had left keeps its fact as it was', async at => {
    await at.put(PLAN, page('Plan', PRIVATE));
    await at.put(LATER, page('Open'));
    await rename(at, PLAN, OPEN);
    await rename(at, OPEN, MOVED);
    await rename(at, LATER, PLAN);
    await oldRow(at, OPEN_FACT, PLAN);
    await purge(at, MOVED);
    expect((await contexts(at))[OPEN_FACT]).toEqual([PLAN, true]);
    expect(await memberSees(at)).toEqual([OPEN_FACT]);
  });

  brain('a deleted page that stepped aside keeps its fact when an older page of that name is erased', async at => {
    await at.put(PLAN, page('Plan'));
    await rename(at, PLAN, MOVED);
    await at.put(PLAN, page('Open'));
    await oldRow(at, OPEN_FACT, PLAN);
    await at.remove(PLAN);
    await at.put(LATER, page('Third'));
    await moveOntoDeleted(at, managed, LATER, PLAN);
    await rename(at, PLAN, OPEN);
    await purge(at, OPEN);
    await purge(at, MOVED);
    expect((await contexts(at))[OPEN_FACT]).toEqual([PLAN, true]);
  });

  brain('a redirect older than the page does not read as a page that left the name later', async at => {
    await at.put(OPEN, page('Open'));
    await at.raw(() => at.engine.transaction(tx => recordSlugLineAlias(tx, 'default', PLAN, OPEN)));
    await at.put(PLAN, page('Plan', PRIVATE));
    await oldRow(at, PLAN_FACT, PLAN);
    await at.put(LATER, page('Plan', PRIVATE));
    await at.raw(() => carryRenameIdentity(at.engine, 'default', LATER, PLAN));
    await rename(at, PLAN, MOVED);
    await purge(at, MOVED);
    for (const params of [{}, { include_expired: true }]) expect(await memberSees(at, params)).toEqual([]);
  });

  if (!managed) brain('a page restored and renamed while the cleanup starts keeps its fact when another deleted page has its name', async at => {
    await at.put(PLAN, page('Plan'));
    await oldRow(at, PLAN_FACT, PLAN);
    await rename(at, PLAN, MOVED);
    await at.put(OPEN, page('Other'));
    await at.remove(MOVED);
    await at.remove(OPEN);
    let moved = 0;
    let proto = Object.getPrototypeOf(at.engine) as BrainEngine;
    while (!Object.hasOwn(proto, 'executeRaw')) proto = Object.getPrototypeOf(proto) as BrainEngine;
    const read = proto.executeRaw;
    const hook = spyOn(proto, 'executeRaw').mockImplementation(async function (this: BrainEngine, sql: string, params?: unknown[]) {
      if (!moved && sql.includes('AS deleted_us FROM pages') && sql.endsWith('FOR UPDATE')) {
        moved++;
        await read.call(this, 'UPDATE pages SET slug = $1, deleted_at = NULL WHERE slug = $2', [LATER, MOVED]);
        await read.call(this, 'UPDATE pages SET slug = $1 WHERE slug = $2', [MOVED, OPEN]);
      }
      return read.call(this, sql, params);
    } as never);
    try { await at.night(); } finally { hook.mockRestore(); }
    expect(moved).toBe(1);
    expect((await contexts(at))[PLAN_FACT]).toEqual([PLAN, true]);
  });

  brain('a page the cleanup leaves alone after all has its facts as they were', async at => {
    await at.put(PLAN, page('Plan'));
    await oldRow(at, PLAN_FACT, `${PLAN} — from the note`, `source_session = 'put_page:${PLAN}'`);
    await rename(at, PLAN, MOVED);
    const row = () => at.engine.executeRaw('SELECT context, source_session FROM facts');
    const before = await row();
    await at.raw(() => at.engine.transaction(async tx => {
      const claimed = await claimContextFacts(tx, 'default', [MOVED]);
      expect(await tx.executeRaw('SELECT context, source_session FROM facts')).toEqual([{ context: `${MOVED} — from the note`, source_session: `put_page:${MOVED}` }]);
      await returnContextFacts(tx, claimed);
    }));
    expect(await row()).toEqual(before);
  });

  brain('the copy the cleanup keeps holds the facts the page left under its old name', async at => {
    await at.put(PLAN, page('Plan'));
    await oldRow(at, PLAN_FACT, PLAN);
    await rename(at, PLAN, MOVED);
    await at.remove(MOVED);
    await at.night();
    expect(await memberSees(at)).toEqual([]);
    const [copy] = await at.copies(MOVED);
    expect(copy!.rows.facts!.map(row => [row.fact, row.visibility])).toEqual([[PLAN_FACT, 'world']]);
  });
});
