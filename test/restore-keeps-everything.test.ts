/**
 * A page comes back from a delete with everything it had, and a command that can't bring something back names it.
 *
 * 1. Protects: a fact saved on a page after its last commit survives delete and restore, within the 72 hours and after the
 *    nightly cleanup, with the page's text, trust, private mark, readers, tags and links. If an older file from Git is in the
 *    way, nothing is lost: the owner reads what that file lacks and how to get the page back, and an agent reads no count.
 * 2. Fails when: a restore lowers the page or drops a row, or the refusal is silent about what the older file lacks.
 * 3. Real seams: sync, remember, delete_page, restore_page, runCycle, the pages command, file-drift repair; PGLite and Postgres.
 */
import { expect, test } from 'bun:test';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { unmanagedWhile } from './helpers/concept-rebuild-9653.ts';
import { PERSON, PERSON_FILE, restoreBrain, TEA, type RestoreBrain } from './helpers/restore-brain.ts';
import { testBackends } from './helpers/test-backends.ts';

const refusal = (run: Promise<unknown>) => run.then(() => { throw new Error('it was not refused'); }, error => error as { code: string; suggestion?: string });

for (const backend of testBackends()) for (const managed of backend === 'postgres' ? [true] : [true, false]) {
  const it = (name: string, run: (at: RestoreBrain) => Promise<void>, open = false) => test(`${backend}, managed writing ${managed ? 'on' : 'off'}: ${name}`, () => restoreBrain(backend, managed, run, open), 240_000);

  for (const remote of [false, true]) it(`${remote ? 'an open page restored by a remote agent' : 'a private page restored by its owner'} is what it was, and stays at the next sync`, async at => {
    const before = await at.all();
    expect(before).toMatchObject({ row: [{ trust_tier: 'operator_curated' }], frontmatter: remote ? {} : { visibility: 'private', readable_by: ['bob-example'] }, tags: ['friend'], facts: [{ fact: TEA }], file: expect.stringContaining(TEA) });
    expect((before.links as unknown[]).length).toBe(2);
    await at.call('delete_page', { slug: PERSON }, remote);
    at.git('add', '-A'); at.git('commit', '-qm', 'remove');
    expect(await at.call('restore_page', { slug: PERSON }, remote)).toMatchObject({ status: 'restored' });
    expect(await at.all()).toEqual(before);
    await at.sync();
    expect(await at.all()).toEqual(before);
    expect(await at.engine.executeRaw("SELECT id FROM trust_proposals WHERE action = 'lower_page'")).toEqual([]);
  }, remote);

  it('an older file from Git in the way: the refusal names what it lacks, and the page comes back whole once it is moved', async at => {
    const before = await at.all();
    await at.call('delete_page', { slug: PERSON });
    at.olderFile();
    const owner = await refusal(at.call('restore_page', { slug: PERSON }));
    expect(owner.code).toBe('source_changed');
    expect(owner.suggestion).toContain(`${PERSON_FILE} is in the way`);
    expect(owner.suggestion).toContain('1 saved fact(s)');
    expect(owner.suggestion).toContain(`gbrain restore ${PERSON} --source-id ${at.source}`);
    at.moveAway();
    await at.call('restore_page', { slug: PERSON });
    expect(await at.all()).toEqual(before);
  });

  it('an older file in the way: a remote agent reads no count of what the page has', async at => {
    await at.call('delete_page', { slug: PERSON });
    at.olderFile();
    const agent = await refusal(at.call('restore_page', { slug: PERSON }, true));
    expect(agent.code).toBe('source_changed');
    expect(agent.suggestion ?? '').not.toMatch(/saved fact|line\(s\)|in the way/);
  }, true);

  it('after the nightly cleanup the kept copy brings it all back, and names what stays behind', async at => {
    const { engine, source } = at, before = await at.all();
    const beside = () => engine.insertFact({ fact: 'A fact beside the text', kind: 'fact', source: 'test', entity_slug: PERSON }, { source_id: source })
      .then(({ id }) => engine.executeRaw('UPDATE facts SET source_markdown_slug = $2 WHERE id = $1', [id, PERSON]));
    await (managed ? unmanagedWhile(engine, true, beside) : beside());
    await at.call('delete_page', { slug: PERSON });
    await at.night();
    expect(await engine.readPageSnapshot(PERSON, { sourceId: source, includeDeleted: true })).toBeNull();
    const [copy] = (await at.kept(PERSON)).kept;
    at.olderFile();
    const refused = await refusal(at.kept('restore', String(copy.id)));
    expect(refused.suggestion).toContain('1 saved fact(s)');
    expect(refused.suggestion).toContain(`gbrain pages kept restore ${copy.id}`);
    at.moveAway();
    const back = await at.kept('restore', String(copy.id));
    expect(back).toMatchObject({ kept_id: copy.id, left_in_copy: { facts: 1 } });
    const after = await at.all(), outgoing = (links: unknown) => (links as Array<{ from_slug: string }>).filter(link => link.from_slug === PERSON);
    expect({ ...after, links: outgoing(after.links) }).toEqual({ ...before, links: outgoing(before.links) });
    expect(back.left_in_copy.links ?? 0).toBe((before.links as unknown[]).length - (after.links as unknown[]).length);
  });

  if (managed) it('taking the older file instead names the lines and facts the page loses before it is approved', async at => {
    await at.call('delete_page', { slug: PERSON });
    at.olderFile();
    await at.sync();
    const preview = await (await repairRunner(at.engine, { apply: false, logger: { info() {}, warn() {}, error() {} } })).run('file-drift', await resolveRepairScope(at.engine, at.source),
      { explicit: true, sourceFlag: at.source, held: true, side: 'deleted', state: 'tombstone_edited', prefer: 'file' } as never);
    expect(JSON.stringify(preview)).toContain('1 saved fact(s)');
    expect(JSON.stringify(preview)).toContain(`gbrain restore ${PERSON} --source-id ${at.source}`);
  });
}
