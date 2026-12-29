/**
 * What the owner is told, and what stays gone, when a deleted page can come back.
 *
 * 1. Protects: the preview of a lifted folder rule counts the deleted pages it opens, which a restore brings back open; an answer made from a note the owner ordered purged is not brought back by
 *    `gbrain repair hidden-derived-pages`, also when the order was refused because the note had expired already.
 * 2. Fails when: lifting a rule opens deleted pages the preview did not name, or the repair takes such a note for one that only expired.
 * 3. Real seams: the rulebook, delete_page, restore_page, the nightly cleanup, the repair and a member's token through MCP
 *    dispatch, on PGLite and Postgres.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { runAccessRules } from '../src/commands/access-rules.ts';
import { applyApproved, previewApply, proposeRevision } from '../src/core/access/policy.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { resolveRepairScope, runRepair } from '../src/core/repair/core.ts';
import { hiddenDerivedPagesRepair } from '../src/core/repair/hidden-derived-pages.ts';
import { keptBrain, note, PAGE, type KeptBrain } from './helpers/kept-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

const rules = (at: KeptBrain, readers: string[] | null) => proposeRevision(at.engine, 'default',
  readers ? [{ id: 'notes', prefix: 'notes/', readable_by: readers }] : [], { origin: 'cli', store: 'database' });

for (const backend of testBackends()) {
  test(`${backend}: the preview of a change that opens a folder counts its deleted pages, which come back as open as the rest`, () => keptBrain(backend, true, async at => {
    const reads = async () => (await at.member('get_page', { slug: PAGE })).includes('harbour');
    await rules(at, ['member:owner-example']);
    await at.put(PAGE, note('The harbour plan.'));
    await at.put('notes/open', note('The orchard plan.'));
    await at.remove(PAGE);
    await at.call('restore_page', { slug: PAGE });
    expect(await reads()).toBe(false);
    await at.remove(PAGE);
    await rules(at, null);
    const lines: string[] = [], log = console.log;
    console.log = (...said: unknown[]) => { lines.push(said.join(' ')); };
    try { await runAccessRules(at.engine, 'apply', ['--source', 'default'], false); } finally { console.log = log; }
    expect(lines.join('\n')).toContain('2 page(s) gain readers');
    expect(lines.join('\n')).toContain('1 of them deleted');
    const preview = await previewApply(at.engine, 'default');
    expect(preview.widening).toMatchObject([{ pages: 2, deleted: 1, sample: ['notes/open', PAGE].sort() }]);
    await applyApproved(at.engine, 'default', { expect: preview.plan_hash! });
    await at.call('restore_page', { slug: PAGE });
    expect(await reads()).toBe(true);
  }), 240_000);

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
