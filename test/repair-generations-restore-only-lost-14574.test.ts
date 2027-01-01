/**
 * #14574: the restore command doctor prints (`gbrain repair generations --since`) brings back what was lost and nothing else.
 * Fails when: it touches a page that lost nothing, ends a fact, flips on a second run, misses a fact that `remember` saved between two
 * edits, undoes a reworded row, returns a withdrawn one, or its preview (and `--key`'s) stops naming what comes back and what ends.
 * PGLite; Postgres when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { generationRetirementsCheck } from '../src/commands/doctor/checks/generations.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { GenerationsSelection } from '../src/core/generations/repair.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { projectFactFenceGeneration } from '../src/core/generations/adapters/fact-rows.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const ALICE = 'people/alice-example', BOB = 'people/bob-example', SINCE = new Date(Date.now() - 3_600_000).toISOString();

interface Brain { engine: BrainEngine; ctx: OperationContext }
const call = (b: Brain, name: string, params: Record<string, unknown>) => operationsByName[name]!.handler(b.ctx, { request_id: randomUUID(), ...params }) as Promise<Record<string, any>>;
const remember = (b: Brain, slug: string, fact: string) => call(b, 'remember', { fact, entity: slug, provenance: 'chat', visibility: 'world' });
const bodyOf = async (b: Brain, slug: string) => (await b.engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.compiled_truth;
async function edit(b: Brain, slug: string, change: (text: string) => string) {
  const { page, revision } = (await b.engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
  const content = change(page.compiled_truth);
  expect(content).not.toBe(page.compiled_truth);
  await call(b, 'put_page', { slug, content, expected_revision: revision });
}
const without = (claim: string) => (text: string) => text.split('\n').filter(line => !line.includes(claim)).join('\n');
const facts = async (b: Brain, slug: string) => (await b.engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE source_markdown_slug=$1 AND expired_at IS NULL ORDER BY fact', [slug])).map(row => row.fact);
const takes = async (b: Brain, slug: string) => (await b.engine.executeRaw<{ claim: string }>('SELECT k.claim FROM takes k JOIN pages p ON p.id=k.page_id WHERE p.slug=$1 AND k.active ORDER BY k.claim', [slug])).map(row => row.claim);
async function repair(b: Brain, selection: Partial<GenerationsSelection>, expectHash?: string, includeAmbiguous = true) {
  const quiet = { info: () => {}, warn: () => {}, error: () => {} };
  return (await repairRunner(b.engine, { apply: expectHash !== undefined, noEmbed: true, logger: quiet })).run('generations', await resolveRepairScope(b.engine, 'default'), { explicit: true,
    sourceFlag: 'default', includeAmbiguous, generations: { kind: 'fact_fence', mode: 'restore', ...selection } as GenerationsSelection, ...(expectHash ? { expect: expectHash } : {}) });
}
const retirements = async (b: Brain) => generationRetirementsCheck(b.engine, ['default']);
/** Two pages with two facts each, every fact followed by an edit of the text around the table. */
async function twoPages(b: Brain): Promise<void> {
  for (const slug of [ALICE, BOB]) {
    await call(b, 'put_page', { slug, content: '# Example\n\nPrefers calls before nine.\n' });
    await remember(b, slug, 'Has 12 engineers'); await edit(b, slug, text => text.replace('nine', 'ten'));
    await remember(b, slug, 'Runs the yard'); await edit(b, slug, text => text.replace('ten', 'noon'));
  }
}
const BOTH = ['Has 12 engineers', 'Runs the yard'];

for (const backend of testBackends()) describe(`gbrain repair generations --since restores only what was lost [${backend}]`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const brain = (name: string, run: (b: Brain) => Promise<void>) => test(name, () => managedBrain(async (b: Brain) => run(b), { databaseUrl }), 180_000);

  brain('one fact lost on one page: it comes back, the other page is untouched, and a second run finds nothing', async b => {
    await twoPages(b);
    await edit(b, ALICE, without('Has 12 engineers'));
    const bob = await bodyOf(b, BOB);
    const check = await retirements(b);
    expect(check.details).toMatchObject({ items: 1, keys: 1 });
    expect(check.message).toContain('gbrain repair generations --kind fact_fence --mode restore --source default --since');
    expect(check.message).toContain('1 of them are fact or take row(s) that somebody may have removed on purpose');
    const preview = await repair(b, { since: SINCE });
    expect(preview.listing).toEqual([{ item: `default:page:${ALICE}`, class: 'ambiguous', detail: expect.stringContaining('generation 3 back to 2: revive 1, retire 0; brings back: "Has 12 engineers"; ends: nothing; left out ') }]);
    expect((await repair(b, { since: SINCE }, preview.preview_hash)).outcomes).toEqual({ restored: 1 });
    expect(await facts(b, ALICE)).toEqual(BOTH);
    expect(await facts(b, BOB)).toEqual(BOTH);
    expect(await bodyOf(b, BOB)).toBe(bob);
    expect((await repair(b, { since: SINCE })).listing).toEqual([]);
    expect((await retirements(b)).details).toMatchObject({ items: 0, keys: 0 });
  });

  brain('facts remembered between two edits stay, and a lost one returns although no earlier table recorded it', async b => {
    await call(b, 'put_page', { slug: ALICE, content: '# Example\n\nPrefers calls before nine.\n' });
    await remember(b, ALICE, 'Has 12 engineers'); await edit(b, ALICE, text => text.replace('nine', 'ten'));
    await remember(b, ALICE, 'Runs the yard'); await remember(b, ALICE, 'Moved to the north office');
    await edit(b, ALICE, without('Runs the yard'));
    await remember(b, ALICE, 'Added after the loss');
    const preview = await repair(b, { since: SINCE });
    expect(preview.listing![0]!.detail).toContain('brings back: "Runs the yard"; ends: nothing');
    expect((await repair(b, { since: SINCE }, preview.preview_hash)).outcomes).toEqual({ restored: 1 });
    expect(await facts(b, ALICE)).toEqual(['Added after the loss', 'Has 12 engineers', 'Moved to the north office', 'Runs the yard']);
  });

  brain('a reworded fact keeps its new words and is counted apart; a withdrawn fact stays gone', async b => {
    await twoPages(b);
    await edit(b, ALICE, text => text.replace('Has 12 engineers', 'Has 14 engineers'));
    await edit(b, BOB, without('Runs the yard'));
    await b.engine.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,fact_hash,subject) VALUES('default','world',gbrain_fact_fingerprint('Runs the yard'),'*')`);
    const preview = await repair(b, { since: SINCE });
    expect(preview.listing).toEqual([]);
    expect(preview.residuals).toMatchObject({ reworded: 1 });
    const check = await retirements(b);
    expect(check.details).toMatchObject({ items: 0, keys: 0 });
    expect(check.message).toContain('1 fact or take row(s) were reworded in place');
    expect(await facts(b, ALICE)).toEqual(['Has 14 engineers', 'Runs the yard']);
  });

  const row = (n: number, claim: string, from: string, until = '') => `| ${n} | ${until ? `~~${claim}~~` : claim} | fact | 1.0 | world | medium | ${from} | ${until} | chat |  |`;
  const page = (...rows: string[]) => `# Example\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n${rows.join('\n')}\n<!--- gbrain:facts:end -->\n`;
  const LISBON = 'Lives in Lisbon', RENT = 'Paid the rent';
  const cases: Array<[string, string[], string[], string[]]> = [
    ['a fact that was true before, ended, and is true again', [row(1, LISBON, '2024-01-01', '2025-01-01'), row(2, 'Lives in Porto', '2025-01-01', '2026-01-01')], [row(3, LISBON, '2026-01-01')], [LISBON]],
    ['one of two facts with the same words from two months', [row(1, RENT, '2026-10-01')], [row(2, RENT, '2026-11-01')], [RENT, RENT]],
    ['the older of two facts with the same words', [row(2, RENT, '2026-11-01')], [row(1, RENT, '2026-10-01')], [RENT, RENT]],
    ['an undated fact with the same words as a later one', [row(2, RENT, '2026-11-01')], [row(1, RENT, '')], [RENT, RENT]],
    ['two facts with the same words from two months', [row(1, 'Has 12 engineers', '2026-01-01')], [row(2, RENT, '2026-10-01'), row(3, RENT, '2026-11-01')], ['Has 12 engineers', RENT, RENT]],
  ];
  for (const [name, kept, lost, after] of cases) brain(`${name}: what was lost is counted and comes back once`, async b => {
    await call(b, 'put_page', { slug: ALICE, content: page(...[...kept, ...lost].sort()) });
    await edit(b, ALICE, () => page(...kept));
    expect((await retirements(b)).details).toMatchObject({ items: lost.length, keys: 1 });
    const preview = await repair(b, { since: SINCE });
    expect(preview.listing).toHaveLength(1);
    expect((await repair(b, { since: SINCE }, preview.preview_hash)).outcomes).toEqual({ restored: 1 });
    expect(await facts(b, ALICE)).toEqual(after);
    const live = await b.engine.executeRaw<{ day: string }>("SELECT COALESCE(to_char(valid_from, 'YYYY-MM-DD'), '') AS day FROM facts WHERE source_markdown_slug=$1 AND expired_at IS NULL AND fact=$2 ORDER BY 1", [ALICE, after.at(-1)!]);
    expect(live.map(fact => fact.day)).toEqual([...kept, ...lost].filter(line => line.includes(`| ${after.at(-1)} |`)).map(line => line.split('|')[7]!.trim()).sort());
    const known = await call(b, 'recall', { entity: ALICE }) as { facts: Array<{ fact: string; valid_from: string | null }> };
    expect(known.facts.filter(fact => fact.fact === after.at(-1)).map(fact => fact.valid_from?.slice(0, 10) ?? '').sort()).toEqual(live.map(fact => fact.day));
    expect((await repair(b, { since: SINCE })).listing).toEqual([]);
    expect((await retirements(b)).details).toMatchObject({ items: 0, keys: 0 });
  });

  for (const dated of [true, false]) brain(`a fact that was replaced, told again and then lost comes back, ${dated ? 'with' : 'without'} days`, async b => {
    await call(b, 'put_page', { slug: ALICE, content: '# Example\n\nA friend.\n' });
    let last: string | undefined;
    for (const [fact, from] of [[LISBON, '2024-01-01'], ['Lives in Porto', '2025-01-01'], [LISBON, '2026-01-01']] as const) {
      last = (await call(b, 'remember', { fact, entity: ALICE, provenance: 'chat', ...(dated ? { valid_from: from } : {}), ...(last ? { replaces: last } : {}) }) as { id: string }).id;
    }
    // Another fact that the edit keeps shows that its writer read the table; without one the save puts row 3 back itself.
    await remember(b, ALICE, 'Runs the yard');
    await edit(b, ALICE, text => text.split('\n').filter(line => !line.startsWith('| 3 |')).join('\n'));
    expect(await facts(b, ALICE)).toEqual(['Runs the yard']);
    expect((await retirements(b)).details).toMatchObject({ items: 1, keys: 1 });
    const preview = await repair(b, { since: SINCE });
    expect((await repair(b, { since: SINCE }, preview.preview_hash)).outcomes).toEqual({ restored: 1 });
    expect(await facts(b, ALICE)).toEqual([LISBON, 'Runs the yard']);
    expect((await repair(b, { since: SINCE })).listing).toEqual([]);
  });

  for (const edits of [1, 2]) brain(`a fact that is over stays over when one of its two rows is struck and the other taken out, in ${edits} edit${edits === 1 ? '' : 's'}`, async b => {
    const struck = row(1, LISBON, '2024-01-01', '2026-12-01');
    await call(b, 'put_page', { slug: ALICE, content: page(row(1, LISBON, '2024-01-01'), row(2, LISBON, '2026-01-01')) });
    if (edits === 2) await edit(b, ALICE, () => page(struck, row(2, LISBON, '2026-01-01')));
    await edit(b, ALICE, () => page(struck));
    expect((await repair(b, { since: SINCE })).listing).toEqual([]);
    expect((await retirements(b)).details).toMatchObject({ items: 0, keys: 0 });
  });

  /** A save of the page with its facts table inside a code block. Where that save holds the facts, they end here as gbrain before #14750 ended them. */
  async function lostToCodeBlock(b: Brain, slug: string) {
    await edit(b, slug, text => `${text.slice(0, text.lastIndexOf('## Facts'))}\`\`\`\ngate 4512\n\n${text.slice(text.lastIndexOf('## Facts'))}\n\`\`\`\n`);
    await b.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
      const { retireIds } = await projectFactFenceGeneration(tx, { sourceId: 'default', slug, read: { state: 'parsed', blocks: { body: null, timeline: null } }, incoming: '[]', rows: [], writer: 'projection' });
      await tx.executeRaw('UPDATE facts SET expired_at=now(), row_num=NULL WHERE id=ANY($1::bigint[])', [retireIds]);
    }, TEST_WRITE_ATTRIBUTION));
    expect(await facts(b, slug)).toEqual([]);
  }

  brain('only facts whose table stood in a code block come back by default; what a save left out of a kept table is listed apart', async b => {
    const CARA = 'people/cara-example', DAN = 'people/dan-example', TWO = page(row(1, LISBON, ''), row(2, LISBON, ''), row(3, RENT, ''));
    for (const slug of [ALICE, DAN]) await call(b, 'put_page', { slug, content: page(row(1, 'Has 12 engineers', ''), row(2, 'Runs the yard', '')) });
    for (const slug of [BOB, CARA]) await call(b, 'put_page', { slug, content: TWO });
    await lostToCodeBlock(b, ALICE);
    await edit(b, BOB, without(RENT));
    await edit(b, CARA, () => page(row(1, `~~${LISBON}~~`, ''), row(3, RENT, '')));
    await lostToCodeBlock(b, DAN);
    await remember(b, DAN, 'Added after the loss'); await edit(b, DAN, text => text.replace('# Example', '# Dan Example'));
    const listed = async (preview: Awaited<ReturnType<typeof repair>>) => preview.listing!.map(line => [line.item.replace('default:page:', ''), line.class, line.detail]);
    const preview = await repair(b, { since: SINCE }, undefined, false);
    expect(await listed(preview)).toEqual([
      [ALICE, 'restore', expect.stringContaining('brings back: "Has 12 engineers", "Runs the yard"')], [DAN, 'restore', expect.stringContaining('when the facts table stood in a code block')],
      [BOB, 'ambiguous', expect.stringContaining(`"${RENT}": left out `)], [CARA, 'ambiguous', expect.stringContaining('the same words are struck in row 1')]]);
    expect(preview.residuals).toMatchObject({ keys: 2, ambiguous: 2 });
    expect(preview.warnings!.join(' ')).toContain('--include-ambiguous');
    expect((await repair(b, { since: SINCE }, preview.preview_hash, false)).outcomes).toEqual({ restored: 2 });
    expect([await facts(b, ALICE), await facts(b, DAN), await facts(b, BOB), await facts(b, CARA)]).toEqual([BOTH, ['Added after the loss', ...BOTH], [LISBON, LISBON], [RENT]]);
    const again = await repair(b, { since: SINCE }, undefined, false);
    expect((await listed(again)).map(line => line.slice(0, 2))).toEqual([[BOB, 'ambiguous'], [CARA, 'ambiguous']]);
    const asked = await repair(b, { since: SINCE, key: `page:${BOB}` });
    expect((await repair(b, { since: SINCE, key: `page:${BOB}` }, asked.preview_hash)).outcomes).toEqual({ restored: 1 });
    expect([await facts(b, BOB), await facts(b, CARA)]).toEqual([[LISBON, LISBON, RENT], [RENT]]);
  });

  const ENGINEERS = 'Has 12 engineers', YARD = 'Runs the yard';
  const below = (...rows: string[]) => (text: string) => `${text}\n${page(...rows).slice(page(...rows).indexOf('## Facts'))}`;
  const answers: Array<[string, ((text: string) => string) | Array<(text: string) => string>, string[]]> = [
    ['corrected, out of the code block', () => page(row(1, 'Has 14 engineers', ''), row(2, YARD, '')), ['Has 14 engineers', YARD]],
    ['left out, out of the code block', () => page(row(2, YARD, '')), [YARD]],
    ['corrected in the code block', text => text.replace(ENGINEERS, 'Has 14 engineers'), [YARD]],
    ['left out in the code block', without(ENGINEERS), [YARD]],
    ['struck out in the code block', text => text.replace(ENGINEERS, `~~${ENGINEERS}~~`), [YARD]],
    ['ended in the code block', text => text.replace(row(1, ENGINEERS, ''), row(1, ENGINEERS, '').replace('|  | chat', '| 2026-12-01 | chat')), [YARD]],
    ['made private in the code block', text => text.replace(row(1, ENGINEERS, ''), row(1, ENGINEERS, '').replace('world', 'private')), [YARD]],
    ['corrected in a new table below the code block', below(row(1, 'Has 14 engineers', ''), row(2, YARD, '')), ['Has 14 engineers', YARD]],
    ['left out of a new table below the code block', below(row(2, YARD, '')), [YARD]],
    ['corrected in a new table that was edited again', [below(row(1, 'Has 14 engineers', ''), row(2, YARD, '')), text => { const at = text.lastIndexOf(YARD); return `${text.slice(0, at)}Runs the yard and the dock${text.slice(at + YARD.length)}`; }], ['Has 14 engineers', 'Runs the yard and the dock']],
  ];
  for (const [name, change, after] of answers) brain(`a lost fact that its owner has since ${name} is listed as unsure and doesn't come back by default`, async b => {
    for (const slug of [ALICE, BOB]) { await call(b, 'put_page', { slug, content: page(row(1, ENGINEERS, ''), row(2, YARD, '')) }); await lostToCodeBlock(b, slug); }
    for (const step of [change].flat()) await edit(b, ALICE, step);
    const preview = await repair(b, { since: SINCE }, undefined, false);
    expect(preview.listing!.filter(line => line.class === 'ambiguous')).toEqual([{ item: `default:page:${ALICE}`, class: 'ambiguous', detail: expect.stringMatching(/^"Has 12 engineers": ended .* the page has changed since/) }]);
    expect(preview.residuals).toMatchObject({ ambiguous: 1 });
    expect((await retirements(b)).message).toContain('1 of them are fact or take row(s) that somebody may have removed on purpose');
    await repair(b, { since: SINCE }, preview.preview_hash, false);
    expect([await facts(b, ALICE), await facts(b, BOB)]).toEqual([after, [ENGINEERS, YARD]]);
    const again = await repair(b, { since: SINCE }, undefined, false);
    expect(again.listing!.map(line => line.class)).toEqual(['ambiguous']);
    const asked = await repair(b, { since: SINCE });
    expect((await repair(b, { since: SINCE }, asked.preview_hash)).outcomes).toEqual({ restored: 1 });
    expect(await facts(b, ALICE)).toEqual([ENGINEERS, ...after].sort());
  });

  brain('facts that a page lost in two saves stay away when its new table has one of them, and a second loss after a restore comes back', async b => {
    const OFFICE = 'Moved to the north office';
    for (const slug of [ALICE, BOB]) { await call(b, 'put_page', { slug, content: page(row(1, ENGINEERS, ''), row(2, YARD, '')) }); await lostToCodeBlock(b, slug); }
    const first = await repair(b, { since: SINCE, key: `page:${BOB}` }, undefined, false);
    await repair(b, { since: SINCE, key: `page:${BOB}` }, first.preview_hash, false);
    expect(await facts(b, BOB)).toEqual([ENGINEERS, YARD]);
    await lostToCodeBlock(b, BOB);
    await remember(b, ALICE, OFFICE);
    await lostToCodeBlock(b, ALICE);
    await edit(b, ALICE, below(row(1, 'Has 14 engineers', ''), row(2, OFFICE, '')));
    const preview = await repair(b, { since: SINCE }, undefined, false);
    expect(preview.listing!.filter(line => line.item.includes('alice')).map(line => line.class)).toEqual(['ambiguous']);
    await repair(b, { since: SINCE }, preview.preview_hash, false);
    expect([await facts(b, ALICE), await facts(b, BOB)]).toEqual([['Has 14 engineers', OFFICE], [ENGINEERS, YARD]]);
  });

  for (const then of ['', ', then forgotten']) brain(`a lost fact that was remembered again${then} doesn't hold back the others`, async b => {
    await call(b, 'put_page', { slug: ALICE, content: page(row(1, ENGINEERS, ''), row(2, YARD, ''), row(3, RENT, '2026-11-01')) });
    await lostToCodeBlock(b, ALICE);
    const { id } = await call(b, 'remember', { fact: ENGINEERS, entity: ALICE, provenance: 'chat' }) as { id: string };
    if (then) await call(b, 'forget', { id });
    const preview = await repair(b, { since: SINCE }, undefined, false);
    await repair(b, { since: SINCE }, preview.preview_hash, false);
    expect(await facts(b, ALICE)).toEqual([...(then ? [] : [ENGINEERS]), RENT, YARD].sort());
  });

  for (const first of ['older', 'newer']) brain(`facts that a page lost in two saves all come back by default, the ${first} ones first`, async b => {
    const OFFICE = 'Moved to the north office';
    await call(b, 'put_page', { slug: ALICE, content: page(row(1, ENGINEERS, ''), row(2, YARD, '')) });
    await lostToCodeBlock(b, ALICE);
    await remember(b, ALICE, OFFICE);
    const between = new Date().toISOString();
    await lostToCodeBlock(b, ALICE);
    for (const since of [first === 'older' ? SINCE : between, SINCE]) {
      const preview = await repair(b, { since }, undefined, false);
      expect(new Set(preview.listing!.map(line => line.class))).toEqual(new Set(['restore']));
      await repair(b, { since }, preview.preview_hash, false);
      if (since === between) expect(await facts(b, ALICE)).toEqual([OFFICE]);
    }
    expect(await facts(b, ALICE)).toEqual([ENGINEERS, OFFICE, YARD]);
  });

  brain('lost facts still come back by default when only facts remembered afterwards were edited', async b => {
    await call(b, 'put_page', { slug: ALICE, content: page(row(1, ENGINEERS, ''), row(2, YARD, '')) });
    await lostToCodeBlock(b, ALICE);
    await remember(b, ALICE, 'Prefers email');
    await remember(b, ALICE, 'Based in Austin');
    await edit(b, ALICE, text => without('Prefers email')(text).replace(/\| 2 \| Based in Austin/, '| 1 | Based in Austin'));
    expect(await facts(b, ALICE)).toEqual(['Based in Austin']);
    await edit(b, ALICE, text => text.replace(/(Based in Austin \|[^\n]*\| )world/, '$1private'));
    const preview = await repair(b, { since: SINCE }, undefined, false);
    await repair(b, { since: SINCE }, preview.preview_hash, false);
    expect(await facts(b, ALICE)).toEqual(['Based in Austin', ENGINEERS, YARD]);
  });

  brain('a quoted example that a stray code fence made live is not brought back by default', async b => {
    const example = (close: string) => `# Example\n\nThe table looks like this:\n\n\`\`\`\n${page(row(1, LISBON, '')).replace('# Example\n\n', '')}\`\`\`\n${close}`;
    await call(b, 'put_page', { slug: ALICE, content: example('') });
    await edit(b, ALICE, () => `\`\`\`\n\n${example('')}`);
    expect(await facts(b, ALICE)).toEqual([LISBON]);
    await edit(b, ALICE, () => example(''));
    expect(await facts(b, ALICE)).toEqual([]);
    const preview = await repair(b, { since: SINCE }, undefined, false);
    expect(preview.listing).toEqual([{ item: `default:page:${ALICE}`, class: 'ambiguous', detail: expect.stringContaining('may be a quoted example') }]);
    expect(preview.residuals).toMatchObject({ keys: 0 });
  });

  brain('what an earlier save left out stays listed after later saves, once, and not when the fact came back since', async b => {
    await call(b, 'put_page', { slug: ALICE, content: page(row(1, LISBON, ''), row(2, LISBON, ''), row(3, RENT, ''), row(4, 'Runs the yard', '')) });
    await edit(b, ALICE, () => page(row(2, LISBON, ''), row(4, 'Runs the yard', '')));
    await remember(b, ALICE, RENT);
    await edit(b, ALICE, () => page(row(2, LISBON, ''), row(5, RENT, '')));
    await edit(b, ALICE, () => page(row(5, RENT, '')));
    expect((await repair(b, { since: SINCE }, undefined, false)).listing!.map(line => line.detail!.split(':')[0]).sort()).toEqual([`"${LISBON}"`, '"Runs the yard"']);
  });

  brain('a fact that moved to another row, or was ended by the same edit, was not lost', async b => {
    await call(b, 'put_page', { slug: ALICE, content: page(row(1, 'Runs the yard', '2026-01-01'), row(2, RENT, '2026-10-01'), row(3, LISBON, '2026-01-01')) });
    await edit(b, ALICE, () => page(row(1, RENT, '2026-10-01'), row(2, 'Runs the yard', '2026-01-01'), row(3, LISBON, '2026-01-01', '2026-12-01')));
    expect((await repair(b, { since: SINCE })).listing).toEqual([]);
    expect((await retirements(b)).details).toMatchObject({ items: 0, keys: 0 });
  });

  brain('a page changed after the preview is left alone', async b => {
    await twoPages(b);
    await edit(b, ALICE, without('Has 12 engineers'));
    const preview = await repair(b, { since: SINCE });
    await edit(b, ALICE, text => text.replace('noon', 'one'));
    expect((await repair(b, { since: SINCE }, preview.preview_hash)).outcomes).toEqual({ changed_since_preview: 1 });
    expect(await facts(b, ALICE)).toEqual(['Runs the yard']);
  });

  brain('--key still undoes the last change of a page, and names what it ends', async b => {
    await twoPages(b);
    const preview = await repair(b, { key: `page:${BOB}` });
    expect(preview.listing).toEqual([{ item: `default:page:${BOB}`, class: 'restore', detail: 'generation 2 back to 1: revive 0, retire 1; brings back: nothing; ends: "Runs the yard"' }]);
    expect((await repair(b, { key: `page:${BOB}` }, preview.preview_hash)).outcomes).toEqual({ restored: 1 });
    expect(await facts(b, BOB)).toEqual(['Has 12 engineers']);
  });

  brain('the preview names every fact it ends: in a second table below the timeline, and on the page for facts without a page', async b => {
    const row = (n: number, claim: string, entity?: string) => `| ${n} | ${claim} | fact | 1.0 | world | medium | 2026-01-01 |  | chat |  |${entity === undefined ? '' : ` ${entity} |`}`;
    const table = (rows: string[], entity = false) => `<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |${entity ? ' entity |' : ''}\n|---|---|---|---|---|---|---|---|---|---|${entity ? '---|' : ''}\n${rows.join('\n')}\n<!--- gbrain:facts:end -->`;
    const split = (below: string[]) => `# Example\n\n## Facts\n\n${table([row(1, 'Has 12 engineers')])}\n\n<!-- timeline -->\n\n${table(below)}\n`;
    const holding = (rows: string[]) => `# Unattributed\n\n## Facts\n\n${table(rows, true)}\n`;
    const HOLDING = 'memory/unattributed';
    for (const [slug, before, after] of [
      [ALICE, split([row(2, 'Runs the yard')]), split([row(2, 'Runs the yard'), row(3, 'Added below')])],
      [HOLDING, holding([row(1, 'Runs the yard', 'dana-example')]), holding([row(1, 'Runs the yard', 'dana-example'), row(2, 'Added below', 'dana-example')])],
    ] as const) {
      await call(b, 'put_page', { slug, content: before });
      const { revision } = (await b.engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      await call(b, 'put_page', { slug, content: after, expected_revision: revision });
      expect(await facts(b, slug)).toContain('Added below');
      expect((await repair(b, { key: `page:${slug}` })).listing![0]!.detail).toContain('brings back: nothing; ends: "Added below"');
    }
    await edit(b, HOLDING, without('Added below'));
    const preview = await repair(b, { since: SINCE });
    expect((await repair(b, { since: SINCE }, preview.preview_hash)).outcomes).toEqual({ restored: 1 });
    expect(await b.engine.executeRaw("SELECT fact, entity_slug FROM facts WHERE source_markdown_slug=$1 AND expired_at IS NULL ORDER BY fact", [HOLDING]))
      .toEqual([{ fact: 'Added below', entity_slug: 'dana-example' }, { fact: 'Runs the yard', entity_slug: 'dana-example' }]);
  });

  brain('a lost take comes back with renumbered rows kept; a removed take stays removed', async b => {
    const table = (claims: string[], prose: string) => `# Example\n\n${prose}\n\n## Takes\n\n<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n|---|-------|------|-----|--------|-------|--------|\n${
      claims.map((claim, i) => `| ${i + 1} | ${claim} | bet | brain | 0.5 | 2024-01 | chat |`).join('\n')}\n<!--- gbrain:takes:end -->\n`;
    for (const slug of [ALICE, BOB]) await call(b, 'put_page', { slug, content: table(['Yard doubles', 'Prices fall', 'Rents rise'], 'First.') });
    await edit(b, ALICE, () => table(['Prices fall', 'Rents rise'], 'First.'));
    await call(b, 'takes_remove', { slug: BOB, row_num: 2 });
    await edit(b, BOB, text => text.split('\n').filter(line => !line.startsWith('| 2 |')).join('\n'));
    const preview = await repair(b, { kind: 'take_fence', since: SINCE });
    expect(preview.listing!.map(row => [row.item, row.detail])).toEqual([[`default:page:${ALICE}`, expect.stringContaining('brings back: "Yard doubles"; ends: nothing')]]);
    expect((await repair(b, { kind: 'take_fence', since: SINCE }, preview.preview_hash)).outcomes).toEqual({ restored: 1 });
    expect(await takes(b, ALICE)).toEqual(['Prices fall', 'Rents rise', 'Yard doubles']);
    expect(await takes(b, BOB)).toEqual(['Rents rise', 'Yard doubles']);
    expect((await repair(b, { kind: 'take_fence', since: SINCE })).listing).toEqual([]);
  });

  brain('two people hold the same claim: a take one of them lost comes back, and so do both', async b => {
    const table = (rows: Array<[string, string]>) => `# Example\n\n## Takes\n\n<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n|---|-------|------|-----|--------|-------|--------|\n${
      rows.map(([claim, who], i) => `| ${i + 1} | ${claim} | bet | ${who} | 0.5 | 2024-01 | chat |`).join('\n')}\n<!--- gbrain:takes:end -->\n`;
    const held = async (slug: string) => (await b.engine.executeRaw<{ claim: string; holder: string }>('SELECT k.claim, k.holder FROM takes k JOIN pages p ON p.id=k.page_id WHERE p.slug=$1 AND k.active ORDER BY k.row_num', [slug])).map(row => [row.claim, row.holder]);
    const all: Array<[string, string]> = [['Prices fall', 'brain'], ['Yard doubles', BOB], ['Yard doubles', 'brain']];
    for (const [slug, left] of [[ALICE, all.slice(0, 2)], [BOB, all.slice(0, 1)]] as const) {
      await call(b, 'put_page', { slug, content: table([...all]) });
      await edit(b, slug, () => table([...left]));
      expect(await held(slug)).toEqual([...left]);
    }
    expect((await generationRetirementsCheck(b.engine, ['default'])).details).toMatchObject({ items: 3, keys: 2 });
    const preview = await repair(b, { kind: 'take_fence', since: SINCE });
    expect(preview.listing).toHaveLength(2);
    expect((await repair(b, { kind: 'take_fence', since: SINCE }, preview.preview_hash)).outcomes).toEqual({ restored: 2 });
    for (const slug of [ALICE, BOB]) expect(await held(slug)).toEqual(all);
    expect((await repair(b, { kind: 'take_fence', since: SINCE })).listing).toEqual([]);
  });
});
