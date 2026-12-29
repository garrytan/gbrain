/**
 * What the owner closed or wanted gone stays that way when a deleted page comes back.
 *
 * 1. Protects: a page deleted under a folder rule comes back private after the rule is lifted, through `restore_page` and
 *    through the copy the cleanup keeps; an answer made from a note the owner ordered purged is not brought back by
 *    `gbrain repair hidden-derived-pages`, also when the order was refused because the note had expired already.
 * 2. Fails when: lifting a rule opens deleted pages, or the repair takes such a note for one that only expired.
 * 3. Real seams: the rulebook, delete_page, restore_page, the nightly cleanup, the repair and a member's token through MCP
 *    dispatch, on PGLite and Postgres.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { applyApproved, previewApply, proposeRevision } from '../src/core/access/policy.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { resolveRepairScope, runRepair } from '../src/core/repair/core.ts';
import { hiddenDerivedPagesRepair } from '../src/core/repair/hidden-derived-pages.ts';
import { keptBrain, note, PAGE, type KeptBrain } from './helpers/kept-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

const rules = (at: KeptBrain, readers: string[] | null) => proposeRevision(at.engine, 'default',
  readers ? [{ id: 'notes', prefix: 'notes/', readable_by: readers }] : [], { origin: 'cli', store: 'database' });
const lift = async (at: KeptBrain) => {
  await rules(at, null);
  const preview = await previewApply(at.engine, 'default');
  expect(preview.widening.map(change => change.pages)).toEqual([1]);
  await applyApproved(at.engine, 'default', { expect: preview.plan_hash! });
};
const reads = async (at: KeptBrain, slug: string, text: string) => (await at.member('get_page', { slug })).includes(text)
  || (await at.member('search', { query: text })).includes(text);

for (const backend of testBackends()) {
  for (const managed of [true, false]) for (const way of ['restore_page', 'the kept copy'] as const) {
    test(`${backend}, managed writing ${managed ? 'on' : 'off'}: a page deleted under a folder rule comes back private through ${way} after the rule is lifted`, () => keptBrain(backend, managed, async at => {
      await rules(at, ['member:owner-example']);
      await at.put(PAGE, note('The harbour plan.'));
      await at.put('notes/open', note('The orchard plan.'));
      expect(await reads(at, PAGE, 'harbour')).toBe(false);
      await at.remove(PAGE);
      await lift(at);
      expect(await reads(at, 'notes/open', 'orchard')).toBe(true);
      if (way === 'restore_page') await at.call('restore_page', { slug: PAGE });
      else {
        await at.night();
        const [copy] = await at.copies(PAGE);
        await at.cli('kept', 'restore', String(copy!.id));
      }
      const back = (await at.engine.readPageSnapshot(PAGE, { sourceId: 'default' }))!;
      expect(back.page.compiled_truth).toContain('harbour');
      expect(back.page.frontmatter).toMatchObject({ visibility: 'private' });
      expect(await reads(at, PAGE, 'harbour')).toBe(false);
      await proposeRevision(at.engine, 'default', [{ id: 'other', prefix: 'other/', readable_by: ['member:owner-example'] }], { origin: 'cli', store: 'database' });
      expect(await reads(at, PAGE, 'harbour')).toBe(false);
    }), 240_000);
  }

  const ANSWER = 'answers/route', EXPIRED = 'notes/expired', SECOND = 'notes/second', LIVE = 'notes/live';
  const refused = async (at: KeptBrain, slug: string, expected_revision?: string) => {
    const said = await at.call('delete_page', { slug, purge: true, expected_revision }).then(value => JSON.stringify(value), error => String((error as { code?: string }).code ?? error));
    expect(said).toMatch(/page_not_found|revision_conflict/);
  };
  const cases: Record<string, { run: (at: KeptBrain) => Promise<void>; back: boolean }> = {
    'comes back when its note only expired': { run: async at => { await at.remove(EXPIRED); await at.night(); }, back: true },
    'stays hidden when a purge of the expired note was ordered and refused': { run: async at => { await at.remove(EXPIRED); await at.night(); await refused(at, EXPIRED); }, back: false },
    'stays hidden when the purge was refused while the note was in the trash': { run: async at => { await at.remove(EXPIRED); await refused(at, EXPIRED, randomUUID()); await at.night(); }, back: false },
    'stays hidden when a second note in the trash was ordered purged': { run: async at => { await at.remove(EXPIRED); await at.night(); await at.call('delete_page', { slug: SECOND }); await refused(at, SECOND, randomUUID()); }, back: false },
  };
  for (const [name, { run, back }] of Object.entries(cases)) {
    test(`${backend}: an answer an expired note took with it ${name}`, () => keptBrain(backend, true, async at => {
      const { engine } = at;
      for (const slug of [EXPIRED, SECOND, LIVE]) await at.put(slug, note(`Part of ${slug}.`));
      await at.put(ANSWER, note('The lantern route.'));
      const answer = await at.id(ANSWER), inputs = await Promise.all([EXPIRED, SECOND, LIVE].map(at.id));
      await at.raw(() => recordDerivationInputs(engine, { table: 'pages', id: answer, sourceId: 'default' }, inputs.map(id => ({ table: 'pages' as const, id }))));
      await run(at);
      const [expiry] = await engine.executeRaw<{ id: string }>(`SELECT id::text AS id FROM persistence_requests
        WHERE slug = $1 AND operation = 'delete_page' AND intent->>'retention' = 'true' AND state = 'committed'`, [EXPIRED]);
      // An earlier version's cleanup hid the answer together with the note.
      await at.raw(() => engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, request_id, reason, marked_at)
          SELECT 'pages', $1::text, 'default', id, 'page purge', completed_at FROM persistence_requests WHERE id = $2::uuid`, [String(answer), expiry!.id]);
        await tx.executeRaw(`UPDATE pages SET deleted_at = (SELECT completed_at FROM persistence_requests WHERE id = $2::uuid) WHERE id = $1`, [answer, expiry!.id]);
      }));
      const ctx = { ...at.ctx, viaSubagent: false };
      const scope = await resolveRepairScope(engine, 'default');
      const preview = await runRepair(ctx, hiddenDerivedPagesRepair, scope, { apply: false, explicit: true });
      expect(preview.residuals?.restorable).toBe(back ? 1 : 0);
      if (back) return;
      expect(preview.residuals?.explicit_purge_held).toBe(1);
      const named = await runRepair(ctx, hiddenDerivedPagesRepair, scope, { apply: false, explicit: true, slugs: [ANSWER] });
      expect(named.residuals?.restorable).toBe(1);
    }), 240_000);
  }
}
