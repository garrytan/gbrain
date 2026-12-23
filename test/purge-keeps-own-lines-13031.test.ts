/**
 * `gbrain forget <id> --purge` rewrites a page's facts and takes tables, in the page, its file and every saved version.
 * It must take out the purged rows and nothing else: a note, a custom column or an unusual cell lost from a saved
 * version too can never be restored (#13031).
 *
 * Synthetic data, no provider calls. PGLite, or Postgres when DATABASE_URL is set.
 */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { FACTS_FENCE_BEGIN as FB, FACTS_FENCE_END as FE, parseFactsFence, renderFactsTable } from '../src/core/facts-fence.ts';
import * as overlay from '../src/core/facts/withdrawal-overlay.ts';
import { dropFactFenceRowsByNumber, dropPurgedFenceRows } from '../src/core/facts/purge-overlay.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operationsByName } from '../src/core/operations.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { localHostId, registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import * as unimported from '../src/core/persistence/unimported-file.ts';
import { readSegmentedBody } from '../src/core/page-body/ingest.ts';
import { TAKES_FENCE_BEGIN as TB, TAKES_FENCE_END as TE, parseTakesFence } from '../src/core/takes-fence.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { testWaitMs } from './helpers/wait-for.ts';
import { withEnv } from './helpers/with-env.ts';

const PG = process.env.DATABASE_URL;
const slug = 'people/alice-example';
const CLAIM = 'Door code is 4417';
const FACT_ROW = `| 2 | ${CLAIM} | fact | 1.0 | world | medium | 2026-01-02 |  | manual |  |`;
const TAKE_ROW = `| 2 | ${CLAIM} | take | world | 0.5 | 2026-01 | memo |  |  |  |  |  |  | purged-extra |`;
const RESERVED = '| 2 | ~~(removed)~~ | take | world | 0.0 |  | removed |  |  |  |  |  |  |  |';
const body = (prose: string) => `# Alice Example

${prose}

## Takes

${TB}
> TAKES-NOTE-ABOVE

| # | claim | kind | who | weight | since | source | resolved | quality | evidence | value | unit | by | my rating |
|---|---|:---:|---|---|---|---|---|---|---|---|---|---|---|
| 1 | Acme will grow | bet | world | 0.70 | 2026-01 | memo | 2026-04-30 | mostly right | Q2 | 1,200 | usd | alice-example | KEEP-RATING |
${TAKE_ROW}
|3|Acme will hire|take|world|0.5|2026-01|memo||||||||
TAKES-NOTE-BELOW
${TE}

## Facts

${FB}
FACTS-NOTE-ABOVE
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|---|---|---|---|---|---|---|---|---|
| 1 | Alice works at Acme | fact | 1 | world | medium | 2026-01-01 |  | manual | CONTEXT-NOTE |
${FACT_ROW}

FACTS-NOTE-BETWEEN
|3|Alice likes tea|fact|1.0|world|medium|2026-01-03||manual||
${FE}

PROSE-BELOW
`;
const page = (prose: string) => `---\ntitle: Alice Example\ntype: person\n---\n${body(prose)}`;
/** What a purge may change: the fact's line goes, the take's line becomes its number's reservation. */
const purged = (text: string) => text.replace(`${FACT_ROW}\n`, '').replace(TAKE_ROW, RESERVED);

/** A content folder with one commit, so the brain's own commits have a base. */
function initGit({ root }: { root: string }): void {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'pipe' });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'content');
}

/** The same text with the claim in the facts table only. */
const factOnly = (text: string) => text.replace(TAKE_ROW, TAKE_ROW.replace(CLAIM, 'Acme will move'));

async function stored(engine: BrainEngine): Promise<{ live: string; versions: string[] }> {
  const [live] = await engine.executeRaw<{ text: string }>('SELECT compiled_truth AS text FROM pages WHERE slug=$1', [slug]);
  const versions = await engine.executeRaw<{ text: string }>('SELECT v.compiled_truth AS text FROM page_versions v JOIN pages p ON p.id=v.page_id WHERE p.slug=$1 ORDER BY v.id', [slug]);
  return { live: live!.text.trim(), versions: versions.map(v => v.text.trim()) };
}

/** Waits until every queued effect of the brain, such as the rewrite of a page after a withdrawal, has run. */
async function settled(engine: BrainEngine): Promise<void> {
  for (const deadline = performance.now() + testWaitMs(30_000); ; await Bun.sleep(50)) {
    await runPersistenceEffects(engine, { engine: engine.kind }, { hostId: localHostId(), limit: 10 });
    const open = await engine.executeRaw<{ kind: string }>("SELECT kind FROM persistence_effects WHERE state<>'committed'");
    if (!open.length) return;
    if (performance.now() > deadline) throw new Error(`still open: ${open.map(e => e.kind).join()}`);
  }
}

async function purge(engine: BrainEngine, ctx: OperationContext): Promise<Record<string, any>> {
  const [fact] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1', [CLAIM]);
  const run = (params: object) => operationsByName.purge_fact!.handler(ctx, { id: Number(fact!.id), request_id: randomUUID(), ...params }) as Promise<Record<string, any>>;
  const dry = await run({ dry_run: true });
  const done = await run({ confirm: dry.confirm_token, expected_revision: dry.expected_revision });
  expect(done.state).toBe('committed');
  return done;
}

const revision = async (engine: BrainEngine) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
const put = (ctx: OperationContext, content: string, expected_revision?: string) =>
  operationsByName.put_page!.handler(ctx, { slug, content, request_id: randomUUID(), ...(expected_revision ? { expected_revision } : {}) });

test('managed brain: purge takes only its own rows out of both tables, in the page and every saved version', () => managedBrain(async ({ engine, ctx }) => {
  await put(ctx, page('First text.'));
  await put(ctx, page('Second text.'), await revision(engine));
  expect(await stored(engine)).toEqual({ live: body('Second text.').trim(), versions: [body('First text.').trim()] });

  await purge(engine, ctx);
  const first = purged(body('First text.')).trim(), second = purged(body('Second text.')).trim();
  expect(await stored(engine)).toEqual({ live: second, versions: [first, second] }); // the last version is the page as it was, without the claim
  expect((await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.compiled_truth.trim()).toBe(second);
  // The kept notes stay as private as they were: a remote reader and the search index see neither them nor the claim.
  const remote = JSON.stringify(await operationsByName.get_page!.handler({ ...ctx, remote: true }, { slug }));
  const chunks = JSON.stringify(await engine.executeRaw('SELECT chunk_text FROM content_chunks'));
  expect([remote, chunks].map(text => ['Second text.', 'FACTS-NOTE', 'TAKES-NOTE', 'KEEP-RATING', CLAIM].map(part => text.includes(part))))
    .toEqual([[true, false, false, false, false], [true, false, false, false, false]]);
}, { databaseUrl: PG, setup: initGit }), 180_000);

test('managed brain: the page file keeps every other line, and an old copy brings back its notes but not the claim', () => managedBrain(async ({ engine, ctx, root }) => {
  await put(ctx, factOnly(page('First text.')));
  await settleManagedGitEffects(engine);
  await purge(engine, ctx);
  await settleManagedGitEffects(engine);
  const want = (prose: string) => purged(factOnly(body(prose))).trim();
  const after = await stored(engine);
  expect(after).toEqual({ live: want('First text.'), versions: [want('First text.')] });
  const file = readFileSync(join(root, `${slug}.md`), 'utf8');
  expect(file).toContain(want('First text.'));
  expect(file).not.toContain(CLAIM);
  await put(ctx, factOnly(page('Third text.')), await revision(engine));
  expect((await stored(engine)).live).toBe(want('Third text.'));
}, { databaseUrl: PG, setup: initGit }), 180_000);

test('a page stored in segments keeps every other line too, live and in its saved versions', () => managedBrain(async ({ engine, ctx }) => {
  await engine.setConfig('pages.segmented_storage', 'on');
  const long = (prose: string) => factOnly(page(prose)).replace('PROSE-BELOW', `PROSE-BELOW\n\n${'Synthetic filler sentence about tea.\n\n'.repeat(32_000)}`);
  await put(ctx, long('First text.'));
  await put(ctx, long('Second text.'), await revision(engine));
  const [row] = await engine.executeRaw<{ id: number; body_storage: string }>('SELECT id, body_storage FROM pages WHERE slug=$1', [slug]);
  expect(row!.body_storage).toBe('segmented');
  const text = async (generation?: number) => {
    const decoder = new TextDecoder();
    let out = '';
    for await (const part of readSegmentedBody(engine, Number(row!.id), 'default', generation === undefined ? {} : { generation })) out += decoder.decode(part.bytes);
    return out.trim();
  };
  await purge(engine, ctx);
  const versions = await engine.executeRaw<{ generation: number }>('SELECT body_generation AS generation FROM page_versions WHERE page_id=$1 ORDER BY id', [Number(row!.id)]);
  const want = (prose: string) => purged(long(prose)).slice(long(prose).indexOf('# Alice')).trim();
  const [live, ...saved] = [await text(), ...await Promise.all(versions.map(v => text(Number(v.generation))))];
  expect(live === want('Second text.')).toBe(true);
  expect(saved.map(v => [want('First text.'), want('Second text.')].indexOf(v))).toEqual([0, 1]);
}, { databaseUrl: PG, setup: initGit }), 180_000);

test('unmanaged brain: the page and its saved versions keep every other line', async () => {
  const home = mkdtempSync(join(tmpdir(), 'purge-own-lines-'));
  try {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(PG);
      try {
        await registerLocalWriter(engine, 'cli');
        const ctx = { engine, sourceId: 'default', remote: false, dryRun: false, config: { engine: engine.kind }, logger: { info() {}, warn() {}, error() {} } } as OperationContext;
        for (const prose of ['First text.', 'Second text.']) await importFromContent(engine, slug, page(prose), { noEmbed: true, sourceId: 'default' });
        await runExtractFacts(engine, { slugs: [slug] });
        const before = await stored(engine);
        expect(before.live).toBe(body('Second text.').trim());

        await purge(engine, ctx);
        const after = await stored(engine);
        const second = purged(body('Second text.')).trim();
        expect(after).toEqual({ live: second, versions: [...before.versions.map(purged), second] });
      } finally { await close(); }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 180_000);

for (const [title, setup] of [['a page with a file', initGit], ['a page only in the database', async ({ engine }: { engine: BrainEngine }) => {
  await engine.executeRaw("UPDATE sources SET local_path=NULL WHERE id='default'");
}]] as const) {
  test(`${title}: a fact forgotten earlier doesn't cost the notes, which only the current page holds`, () => managedBrain(async ({ engine, ctx }) => {
    await put(ctx, factOnly(page('First text.')));
    if (setup === initGit) await settleManagedGitEffects(engine);
    const [other] = await engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE fact='Alice works at Acme'");
    expect(await operationsByName.forget!.handler(ctx, { fact_id: String(other!.id), request_id: randomUUID() })).toMatchObject({ expired: true });
    await settled(engine);
    const notes = ['FACTS-NOTE-ABOVE', 'FACTS-NOTE-BETWEEN', '|3|Alice likes tea|fact|1.0|world|medium|2026-01-03||manual||', CLAIM];
    const holds = async () => { const { live } = await stored(engine); return notes.filter(part => live.includes(part)); };
    expect(await holds()).toEqual(notes);
    await purge(engine, ctx);
    await settled(engine);
    expect(await holds()).toEqual(notes.slice(0, -1));
    expect((await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.compiled_truth).toContain('~~Alice works at Acme~~');
    const { versions } = await stored(engine);
    expect(versions.length).toBeGreaterThan(0);
    for (const version of versions) expect(notes.filter(part => version.includes(part))).toEqual(notes.slice(0, 3));
  }, { databaseUrl: PG, setup }), 180_000);

  // `more`: the columns after `context`. Only the first table has a value there, so each of the others shows one loss on its own.
  for (const [lost, more] of [['exact values, or the table an empty column', 5], ['near certainty', 0], ['near certainty, or the table its empty columns', 5]] as const) test(`${title}: a fact forgotten earlier doesn't cost another row its ${lost}`, () => managedBrain(async ({ engine, ctx, root }) => {
    const wide = (row: string) => `${row}${'  |'.repeat(more)}`;
    const price = lost.startsWith('exact') ? ['| 3 | Sample price | fact | 0.734 | world | medium | 2026-01-03 |  | manual |  | cost | €1,200 |  |  |  |'] : [];
    const sure = wide('| 4 | Sample odds | fact | 0.99999999999999999 | world | medium | 2026-01-03 |  | manual |  |');
    const header = `| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |${more ? ' claim_metric | claim_value | claim_unit | claim_period | attributed_to |' : ''}`;
    const rows = (...lines: string[]) => [FB, header, `|${'---|'.repeat(10 + more)}`, ...lines, FE].join('\n');
    await put(ctx, `---\ntitle: Alice Example\ntype: person\n---\n# Alice Example\n\n## Facts\n\n${rows(wide('| 1 | Alice works at Acme | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |'), wide(FACT_ROW), ...price, sure)}\n`);
    await settled(engine);
    const [other] = await engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE fact='Alice works at Acme'");
    await operationsByName.forget!.handler(ctx, { fact_id: String(other!.id), request_id: randomUUID() });
    await settled(engine);
    await purge(engine, ctx);
    await settled(engine);
    const { live, versions } = await stored(engine);
    expect(versions.length).toBeGreaterThan(0);
    const texts = [live, ...versions, (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.compiled_truth, ...(setup === initGit ? [readFileSync(join(root, `${slug}.md`), 'utf8')] : [])];
    expect(texts.map(text => [header, ...price, sure, CLAIM].filter(part => text.includes(part)))).toEqual(texts.map(() => [header, ...price, sure]));
    expect(live).toContain('~~Alice works at Acme~~');
  }, { databaseUrl: PG, setup }), 180_000);
}

/** The page's file as v0.60.881.0 wrote it when a fact was forgotten: the whole facts table rendered again from its rows. */
async function asOlderVersionWrote(engine: BrainEngine, path: string): Promise<string> {
  const text = readFileSync(path, 'utf8');
  const [begin, end] = [text.indexOf(FB), text.indexOf(FE) + FE.length];
  const older = text.slice(0, begin) + renderFactsTable(parseFactsFence(text.slice(begin, end)).facts) + text.slice(end);
  writeFileSync(path, older);
  await engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
    await tx.executeRaw(`UPDATE persistence_effects SET data=jsonb_set(data,'{expected_hash}',to_jsonb($1::text))
      WHERE id=(SELECT max(id) FROM persistence_effects WHERE kind='git')`, [createHash('sha256').update(older).digest('hex')]);
  });
  return older;
}

for (const later of ['purge', 'another write', 'another write over a hand edit'] as const) {
  test(`after an upgrade, a page file that lost its notes to a forgotten fact: ${later}`, () => managedBrain(async ({ engine, ctx, root }) => {
    const path = join(root, `${slug}.md`), notes = ['FACTS-NOTE-ABOVE', 'FACTS-NOTE-BETWEEN'];
    const holds = () => notes.filter(part => readFileSync(path, 'utf8').includes(part));
    await put(ctx, factOnly(page('First text.')));
    await settled(engine);
    const [other] = await engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE fact='Alice works at Acme'");
    await operationsByName.forget!.handler(ctx, { fact_id: String(other!.id), request_id: randomUUID() });
    await settled(engine);
    const older = await asOlderVersionWrote(engine, path);
    expect(holds()).toEqual([]);
    const entry = () => operationsByName.add_timeline_entry!.handler(ctx, { slug, date: '2026-02-01', summary: 'Met Bob', source: 'manual', request_id: randomUUID() });
    if (later === 'another write over a hand edit') {
      const edited = older.replace('PROSE-BELOW', 'PROSE-EDITED');
      writeFileSync(path, edited);
      await expect(entry()).rejects.toMatchObject({ code: 'source_changed' });
      expect(readFileSync(path, 'utf8')).toBe(edited);
      return;
    }
    if (later === 'purge') await purge(engine, ctx); else await entry();
    await settled(engine);
    expect(holds()).toEqual(notes);
    expect(readFileSync(path, 'utf8').includes(CLAIM)).toBe(later !== 'purge');
  }, { databaseUrl: PG, setup: initGit }), 180_000);
}

test('a frontmatter key added by hand stays in the file through a forget and a purge', () => managedBrain(async ({ engine, ctx, root }) => {
  const path = join(root, `${slug}.md`);
  await put(ctx, factOnly(page('First text.')));
  await settled(engine);
  writeFileSync(path, readFileSync(path, 'utf8').replace('---\n', '---\ncustom_note: OWN-KEY\n'));
  const [other] = await engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE fact='Alice works at Acme'");
  await operationsByName.forget!.handler(ctx, { fact_id: String(other!.id), request_id: randomUUID() });
  await settled(engine);
  expect((await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.frontmatter).not.toHaveProperty('custom_note');
  const before = readFileSync(path, 'utf8');
  expect(before).toContain('custom_note: OWN-KEY');
  await purge(engine, ctx);
  await settled(engine);
  expect(readFileSync(path, 'utf8')).toBe(before.replace(`${FACT_ROW}\n`, ''));
}, { databaseUrl: PG, setup: initGit }), 180_000);

test('a file is not replaced when an older version lost a note from the page but not from the file', () => managedBrain(async ({ engine, ctx, root }) => {
  const path = join(root, `${slug}.md`);
  await put(ctx, factOnly(page('First text.')));
  await settled(engine);
  const [other] = await engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE fact='Alice works at Acme'");
  await operationsByName.forget!.handler(ctx, { fact_id: String(other!.id), request_id: randomUUID() });
  await settled(engine);
  const before = readFileSync(path, 'utf8');
  const { live } = await stored(engine), at = await revision(engine);
  await engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('gbrain.materializing_revision',$1,true)", [at]);
    await withCoordinatedWrite(tx, ['default'], () => tx.executeRaw('UPDATE pages SET compiled_truth=$1 WHERE slug=$2', [overlay.renderFactsFences(live), slug]), TEST_WRITE_ATTRIBUTION);
  });
  expect(await revision(engine)).toBe(at);
  expect((await stored(engine)).live).not.toContain('FACTS-NOTE');
  await expect(operationsByName.add_timeline_entry!.handler(ctx, { slug, date: '2026-02-01', summary: 'Met Bob', source: 'manual', request_id: randomUUID() }))
    .rejects.toMatchObject({ code: 'source_changed' });
  expect(readFileSync(path, 'utf8')).toBe(before);
  expect(before).toContain('FACTS-NOTE-BETWEEN');
}, { databaseUrl: PG, setup: initGit }), 180_000);

/** `text` with its facts table laid out as a Markdown editor aligns it: padded cells and a full separator line. */
function aligned(text: string): string {
  const [begin, end] = [text.indexOf(FB) + FB.length, text.indexOf(FE)];
  const rows = text.slice(begin, end).split('\n').filter(line => line.startsWith('|')).map(line => line.slice(1, -1).split(/(?<!\\)\|/).map(cell => cell.trim()));
  const widths = rows[0]!.map((_, at) => Math.max(3, ...rows.filter((_, n) => n !== 1).map(row => row[at]!.length)));
  return `${text.slice(0, begin)}\n${rows.map((row, n) => `| ${widths.map((width, at) => n === 1 ? '-'.repeat(width) : row[at]!.padEnd(width)).join(' | ')} |`).join('\n')}\n${text.slice(end)}`;
}

/** Stores the page's facts table rendered from its rows, as v0.60.882.0 did at every import of a page with a forgotten fact. */
async function storeRendered(engine: BrainEngine): Promise<void> {
  const { live } = await stored(engine), at = await revision(engine);
  await engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('gbrain.materializing_revision',$1,true)", [at]);
    await withCoordinatedWrite(tx, ['default'], () => tx.executeRaw('UPDATE pages SET compiled_truth=$1 WHERE slug=$2', [overlay.renderFactsFences(live), slug]), TEST_WRITE_ATTRIBUTION);
  });
}

const PLAIN = ['FACTS-NOTE-ABOVE\n', '\nFACTS-NOTE-BETWEEN\n'].reduce((text, note) => text.replace(note, ''), factOnly(page('First text.')));
const timelineEntry = (ctx: OperationContext) => operationsByName.add_timeline_entry!.handler(ctx, { slug, date: '2026-02-01', summary: 'Met Bob', source: 'manual', request_id: randomUUID() });

for (const [what, edit, accepted] of [
  ['only its layout differs', (text: string) => text, true],
  ['it has a note', (text: string) => text.replace(FE, `ALICE-OWN-NOTE\n${FE}`), false],
  ['it has a digit the page lost', (text: string) => text.replace(/(Alice likes tea +\| fact +\| )1\.0/, '$10.734'), false],
  ['it has more digits than a number holds', (text: string) => text.replace(/(Alice likes tea +\| fact +\| )1\.0/, '$11.00000000000000001'), false],
  ['a claim was edited by hand', (text: string) => text.replace('Alice likes tea', 'Alice likes ale'), false],
  ['a column was added', (text: string) => text.replace(/ \|(?=\n\| -)/, ' | mine |'), false],
] as const) {
  test(`after an upgrade, a file whose facts table an editor aligned: ${what}`, () => managedBrain(async ({ engine, ctx, root }) => {
    const path = join(root, `${slug}.md`);
    await put(ctx, PLAIN);
    await settled(engine);
    const [other] = await engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE fact='Alice works at Acme'");
    await operationsByName.forget!.handler(ctx, { fact_id: String(other!.id), request_id: randomUUID() });
    await settled(engine);
    await storeRendered(engine);
    const before = edit(aligned(readFileSync(path, 'utf8')));
    expect(before).not.toBe(readFileSync(path, 'utf8'));
    writeFileSync(path, before);
    if (!accepted) {
      await expect(timelineEntry(ctx)).rejects.toMatchObject({ code: 'source_changed' });
      expect(readFileSync(path, 'utf8')).toBe(before);
      if (parseFactsFence(before).warnings.length) return; // a table that can't be read stays held
      const repair = async (expect?: string) => withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), async () =>
        (await repairRunner(engine, { apply: expect !== undefined, logger: { info() {}, warn() {}, error() {} } as never })).run('file-drift', await resolveRepairScope(engine, 'default'),
          { explicit: true, sourceFlag: 'default', slugs: [slug], prefer: 'file', ...(expect ? { expect } : {}) })) as Promise<{ preview_hash?: string; outcomes?: Record<string, number> }>;
      expect((await repair((await repair()).preview_hash!)).outcomes).toEqual({ repaired: 1 });
      expect(readFileSync(path, 'utf8')).toBe(before);
      expect((await stored(engine)).live).toBe(before.slice(before.indexOf('# Alice')).trim());
      await timelineEntry(ctx);
      return;
    }
    await timelineEntry(ctx);
    await settled(engine);
    expect(parseFactsFence(readFileSync(path, 'utf8'))).toEqual(parseFactsFence(before));
    expect(readFileSync(path, 'utf8')).toContain('Met Bob');
    await purge(engine, ctx);
    await settled(engine);
    expect(readFileSync(path, 'utf8')).not.toContain(CLAIM);
  }, { databaseUrl: PG, setup: initGit }), 180_000);
}

/** One claim on two pages, forgotten in one write, whose Git effect names both pages and records no file hash. The page keeps its note. */
async function forgottenOnTwoPages({ engine, ctx, root }: { engine: BrainEngine; ctx: OperationContext; root: string }): Promise<{ path: string; id: number }> {
  await put(ctx, factOnly(page('First text.')).replace(FACT_ROW, FACT_ROW.replace(`| ${CLAIM} |`, `| ~~${CLAIM}~~ |`).replace('|  | manual |', '| 2026-01-05 | manual |')));
  await operationsByName.remember!.handler(ctx, { fact: CLAIM, provenance: 'manual', visibility: 'world', infer_entity: false, request_id: randomUUID() });
  await settled(engine);
  const [fact] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 AND expired_at IS NULL', [CLAIM]);
  await operationsByName.forget!.handler(ctx, { fact_id: String(fact!.id), request_id: randomUUID() });
  await settled(engine);
  const [effect] = await engine.executeRaw<{ data: Record<string, any> }>("SELECT data FROM persistence_effects WHERE kind='git' AND data ? 'targets' ORDER BY id DESC LIMIT 1");
  expect(effect!.data.targets.map((target: { slug: string }) => target.slug)).toEqual(['memory/unattributed', slug]);
  expect(effect!.data).not.toHaveProperty('expected_hash');
  return { path: join(root, `${slug}.md`), id: Number(fact!.id) };
}

/** That forget as v0.60.882.0 left it: the file's facts table rendered, the page's as it was typed, and an effect that says nothing about either. */
async function asOlderVersionForgot(engine: BrainEngine, path: string): Promise<string> {
  const older = overlay.renderFactsFences(readFileSync(path, 'utf8'));
  writeFileSync(path, older);
  await engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
    await tx.executeRaw("UPDATE persistence_effects SET data=data-'facts_in_place' WHERE kind='git' AND data ? 'targets'");
  });
  return older;
}

for (const later of ['another write', 'a purge', 'another write over a hand edit in the table', 'another write over a hand edit outside it'] as const) {
  test(`after an upgrade, a file that lost its notes to a forget on two pages: ${later}`, () => managedBrain(async brain => {
    const { engine, ctx } = brain, { path, id } = await forgottenOnTwoPages(brain), notes = ['FACTS-NOTE-ABOVE', 'FACTS-NOTE-BETWEEN'];
    const older = await asOlderVersionForgot(engine, path), holds = () => notes.filter(note => readFileSync(path, 'utf8').includes(note));
    expect([holds(), notes.filter(note => older.includes(note)), older.includes(CLAIM)]).toEqual([[], [], true]);
    if (later.includes('hand edit')) {
      const edited = later.endsWith('in the table') ? older.replace('Alice likes tea', 'Alice likes ale') : older.replace('PROSE-BELOW', 'PROSE-EDITED');
      writeFileSync(path, edited);
      await expect(timelineEntry(ctx)).rejects.toMatchObject({ code: 'source_changed' });
      expect(readFileSync(path, 'utf8')).toBe(edited);
      return;
    }
    if (later === 'a purge') {
      const run = (params: object) => operationsByName.purge_fact!.handler(ctx, { id, request_id: randomUUID(), ...params }) as Promise<Record<string, any>>;
      const dry = await run({ dry_run: true });
      expect(await run({ confirm: dry.confirm_token, expected_revision: dry.expected_revision })).toMatchObject({ state: 'committed' });
    } else await timelineEntry(ctx);
    await settled(engine);
    expect(holds()).toEqual(notes);
    expect(readFileSync(path, 'utf8').includes(CLAIM)).toBe(later !== 'a purge');
  }, { databaseUrl: PG, setup: initGit }), 180_000);
}

/** Runs a purge's effects until it has looked at every page file. */
async function mirrored(engine: BrainEngine): Promise<void> {
  for (const deadline = performance.now() + testWaitMs(30_000); performance.now() < deadline; await Bun.sleep(50)) {
    await runPersistenceEffects(engine, { engine: engine.kind }, { hostId: localHostId(), limit: 10 });
    if ((await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE kind='withdrawal-mirror' AND data->>'mode'='purge' AND state='committed'")).length) break;
  }
}

/** Puts the Git step of a purge back in the queue, for now or for later. */
const queueGit = (engine: BrainEngine, requestId: string, wait: string) => engine.transaction(async tx => {
  await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
  expect((await tx.executeRaw("UPDATE persistence_effects e SET state='queued', next_attempt_at=now()+$2::interval FROM persistence_requests r WHERE r.id=e.request_id AND r.request_id=$1::uuid AND e.kind='git' RETURNING e.id", [requestId, wait])).length).toBeGreaterThan(0);
});

test('a page purge names a hand-edited file that still has a fact made from the page, and prints no command that commits it', () => managedBrain(async ({ engine, ctx, root }) => {
  const path = join(root, `${slug}.md`), origin = 'notes/origin-example', call = (name: string, params: object) => operationsByName[name]!.handler(ctx, params as never) as Promise<Record<string, any>>;
  await put(ctx, factOnly(page('First text.')));
  await call('put_page', { slug: origin, content: '---\ntitle: Origin\ntype: note\n---\n# Origin\n\nWhat was said.\n', request_id: randomUUID() });
  await settled(engine);
  await engine.executeRaw("INSERT INTO derivation_inputs (derived_table,derived_id,input_table,input_id,source_id) SELECT 'facts',f.id::text,'pages',p.id::text,'default' FROM facts f, pages p WHERE f.fact=$1 AND p.slug=$2", [CLAIM, origin]);
  writeFileSync(path, readFileSync(path, 'utf8').replace('PROSE-BELOW', 'PROSE-EDITED'));
  const { revision } = await call('get_page', { slug: origin }), request_id = randomUUID();
  await call('delete_page', { slug: origin, purge: true, expected_revision: revision, request_id });
  await settled(engine);
  expect([readFileSync(path, 'utf8').includes(CLAIM), (await stored(engine)).live.includes(CLAIM)]).toEqual([true, false]);
  const status = () => call('purge_fact', { status: true, request_id });
  const left = await status();
  expect(left).toMatchObject({ page_deleted: true, completion: 'incomplete', exit_code: 19, incomplete_reason: 'page_file_present', held_files: [`${slug}.md`] });
  expect(left.next.join()).toContain(`Take the text out of ${slug}.md by hand`);
  expect(left.next.join()).not.toMatch(/Commit the changed file|git -C/);
  writeFileSync(path, readFileSync(path, 'utf8').replace(`${FACT_ROW}\n`, ''));
  expect(await status()).not.toHaveProperty('held_files');
}, { databaseUrl: PG, setup: initGit }), 180_000);

test('a purge that leaves a hand-edited file alone names that file and never reports complete', () => managedBrain(async ({ engine, ctx, root }) => {
  const path = join(root, `${slug}.md`);
  await put(ctx, factOnly(page('First text.')));
  await settled(engine);
  const edited = readFileSync(path, 'utf8').replace('PROSE-BELOW', 'PROSE-EDITED');
  writeFileSync(path, edited);
  const [fact] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1', [CLAIM]);
  const run = (params: object) => operationsByName.purge_fact!.handler(ctx, { id: Number(fact!.id), ...params }) as Promise<Record<string, any>>;
  const dry = await run({ dry_run: true }), request_id = randomUUID();
  const done = await run({ confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id });
  const report = done.stores.find((store: { store: string }) => store.store === 'canonical_markdown');
  expect(report).toMatchObject({ remaining: 1, items: [`${slug}.md`] });
  expect(report.detail).toContain(`${slug}.md`);
  await mirrored(engine);
  await settled(engine);
  expect(readFileSync(path, 'utf8')).toBe(edited);
  const status = () => operationsByName.purge_fact!.handler(ctx, { status: true, request_id });
  // While other work of the purge is queued, trying again helps.
  await queueGit(engine, request_id, '1 hour');
  expect(await status()).toMatchObject({ completion: 'incomplete', exit_code: 75, incomplete_reason: 'temporary', held_files: [`${slug}.md`], next: expect.arrayContaining([expect.stringContaining('--continue')]) });
  expect((await status() as { message: string }).message).not.toContain('trying again does not change it');
  await queueGit(engine, request_id, '0');
  await settled(engine);
  expect(await status()).toMatchObject({ completion: 'incomplete', exit_code: 19, incomplete_reason: 'page_file_present', held_files: [`${slug}.md`], next: expect.arrayContaining([expect.stringContaining(`Take the text out of ${slug}.md by hand`)]) });
  expect((await status() as { next: string[] }).next.join()).not.toContain('Commit the changed file');
  const without = edited.replace(`${FACT_ROW}\n`, '');
  writeFileSync(path, without);
  expect(await status()).not.toHaveProperty('held_files');
  for (const still of [edited.replace(FE, ''), `${without}\n${TB}\n| # | claim | kind | who | weight | since | source |\n|---|---|---|---|---|---|---|\n${TE}\n\n${TB}\n${TAKE_ROW}\n${TE}\n`, `${without}\n- ${CLAIM}\n`]) {
    writeFileSync(path, still);
    expect(await status()).toMatchObject({ completion: 'incomplete', held_files: [`${slug}.md`] });
  }
  renameSync(root, `${root}-away`); // a checkout this machine can't read
  expect(await status()).toMatchObject({ completion: 'incomplete', held_files: [`${slug}.md`] });
  renameSync(`${root}-away`, root);
  const elsewhere = `${root}-elsewhere`; // the page's file isn't where its page says
  renameSync(path, elsewhere);
  expect(await status()).toMatchObject({ completion: 'incomplete', held_files: [`${slug}.md`] });
  renameSync(elsewhere, path);
  writeFileSync(path, without);
  expect(await status()).not.toHaveProperty('held_files');
  // Another machine owns the checkout, and this one has a copy without the claim.
  const own = async (host: string) => engine.executeRaw('UPDATE persistence_worktrees SET owner_host_id=$1::uuid', [host]);
  await own(randomUUID());
  expect(await status()).toMatchObject({ completion: 'incomplete', held_files: [`${slug}.md`] });
  await own(localHostId());
  writeFileSync(path, `${without}\n- ${CLAIM}\n`);
  // An effect names at most 100 pages it left alone. At that limit the others are checked too.
  await engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
    await tx.executeRaw("UPDATE persistence_effects SET data=data||jsonb_build_object('skipped',(SELECT jsonb_agg(jsonb_build_object('slug','people/other-'||n,'reason','file_database_drift')) FROM generate_series(1,100) n)) WHERE kind='withdrawal-mirror' AND data->>'mode'='purge'");
  });
  expect(await status()).toMatchObject({ completion: 'incomplete', held_files: [`${slug}.md`] });
}, { databaseUrl: PG, setup: initGit }), 180_000);

test('a claim that starts with a sign, in a source below its Git root, is found in the file a purge left alone', () => managedBrain(async ({ engine, ctx, root }) => {
  const claim = '+20% is the new target', path = join(root, 'notes', `${slug}.md`);
  await engine.executeRaw("UPDATE sources SET config=COALESCE(config,'{}'::jsonb)||'{\"slug_root_mode\":\"git-root\"}'::jsonb WHERE id='default'");
  await put(ctx, factOnly(page('First text.')).replaceAll(CLAIM, claim));
  await settled(engine);
  const edited = readFileSync(path, 'utf8').replace(`${FACT_ROW.replace(CLAIM, claim)}\n`, '').replace('First text.', `First text.\n\n- ${claim}`);
  expect([edited.split(claim).length, overlay.hasAmbiguousWithdrawalFence(edited)]).toEqual([2, false]);
  writeFileSync(path, edited);
  const [fact] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1', [claim]);
  const run = (params: object) => operationsByName.purge_fact!.handler(ctx, { id: Number(fact!.id), ...params }) as Promise<Record<string, any>>;
  const dry = await run({ dry_run: true }), request_id = randomUUID();
  await run({ confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id });
  await mirrored(engine);
  expect((await engine.executeRaw<{ source_path: string }>('SELECT source_path FROM pages WHERE slug=$1', [slug]))[0]!.source_path).toBe(`notes/${slug}.md`);
  expect(await run({ status: true, request_id })).toMatchObject({ completion: 'incomplete', held_files: [`notes/${slug}.md`] });
  writeFileSync(path, edited.replace(`- ${claim}`, ''));
  expect(await run({ status: true, request_id })).not.toHaveProperty('held_files');
}, { databaseUrl: PG, setup: initGit, sourceDir: 'notes' }), 180_000);

test('a purge keeps a number shortened by hand in another row of the file', () => managedBrain(async ({ engine, ctx, root }) => {
  const path = join(root, `${slug}.md`);
  await put(ctx, overlay.renderFactsFences(PLAIN).replace('Alice likes tea | fact | 1.0', 'Alice likes tea | fact | 0.734'));
  await settled(engine);
  const edited = readFileSync(path, 'utf8').replace('0.734', '0.73');
  expect([edited.includes('0.734'), overlay.renderFactsFences(edited)]).toEqual([false, edited]);
  writeFileSync(path, edited);
  await purge(engine, ctx);
  await mirrored(engine);
  expect((await stored(engine)).live).toContain('0.734');
  expect(readFileSync(path, 'utf8')).toBe(edited);
}, { databaseUrl: PG, setup: initGit }), 180_000);

test('a note taken out of the file by hand after a forget on two pages is an edit, not what an older version left', () => managedBrain(async brain => {
  const { path } = await forgottenOnTwoPages(brain);
  const edited = overlay.renderFactsFences(readFileSync(path, 'utf8'));
  expect(edited).not.toBe(readFileSync(path, 'utf8'));
  writeFileSync(path, edited);
  await expect(timelineEntry(brain.ctx)).rejects.toMatchObject({ code: 'source_changed' });
  expect(readFileSync(path, 'utf8')).toBe(edited);
}, { databaseUrl: PG, setup: initGit }), 180_000);

test('a file counts as the last write of gbrain only while nothing but purges changed the page since', () => managedBrain(async ({ engine, ctx, root }) => {
  const path = join(root, `${slug}.md`);
  await put(ctx, factOnly(page('First text.')));
  await settled(engine);
  const [other] = await engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE fact='Alice works at Acme'");
  await operationsByName.forget!.handler(ctx, { fact_id: String(other!.id), request_id: randomUUID() });
  await settled(engine);
  const { page: stored } = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
  const pins = (text: string) => ({ source_id: 'default', slug, page_id: Number(stored.id), raw_file_hash: createHash('sha256').update(text).digest('hex') });
  const wrote = readFileSync(path, 'utf8');
  expect([await unimported.fileIsLastWrite(engine, pins(wrote)), await unimported.fileIsLastWrite(engine, pins(`${wrote}\n`))]).toEqual([true, false]);
  await purge(engine, ctx);
  expect(await unimported.fileIsLastWrite(engine, pins(wrote))).toBe(true); // only the purge changed the page since
  await engine.executeRaw("INSERT INTO page_versions (page_id,compiled_truth,frontmatter,knowledge_revision) SELECT id,compiled_truth,frontmatter,gen_random_uuid() FROM pages WHERE slug=$1", [slug]);
  expect(await unimported.fileIsLastWrite(engine, pins(wrote))).toBe(false);
}, { databaseUrl: PG, setup: initGit }), 180_000);

test('a note that quotes the purged claim stays, and the receipt says the claim is still in the page', () => managedBrain(async ({ engine, ctx }) => {
  const quoting = page('First text.').replace('FACTS-NOTE-BETWEEN', `Ask Bob whether "${CLAIM}" still holds.`);
  await put(ctx, quoting);
  const done = await purge(engine, ctx);
  expect((await stored(engine)).live).toBe(purged(quoting).slice(quoting.indexOf('# Alice')).trim());
  expect(JSON.stringify(done.residuals)).toContain(slug);
}, { databaseUrl: PG, setup: initGit }), 180_000);

test('row edits keep line endings, other column orders, a header without context and a row on the end marker\'s line', async () => {
  const { engine, close } = await isolatedSharedSkillsEngine(PG);
  try {
    const drop = (text: string) => dropFactFenceRowsByNumber(text, row => row.rowNum !== 2);
    const reordered = (rows: string[]) => ['Before', FB, 'A note', '| kind | claim | # | confidence | visibility | notability | valid_from | valid_until | source |', '|---|---|---|---|---|---|---|---|---|', ...rows].join('\r\n');
    const one = '| fact | Two cups | 1 | 1.0 | world | low |  |  | manual |', two = '| fact | One cup | 2 | 1.0 | private | low |  |  | manual |';
    expect(drop(`${reordered([one, two, ''])}${FE}\r\nAfter`)).toBe(`${reordered([one, ''])}${FE}\r\nAfter`);
    expect(drop(`${reordered([one, two])}${FE} After`)).toBe(`${reordered([one])}\r\n${FE} After`);
    expect(drop(`${reordered([one, ''])}${FE}`)).toBe(`${reordered([one, ''])}${FE}`);

    for (const cell of ['<br>#', '#<br/>', '<BR /> #']) { // the parser reads each as the number column
      const table = (rows: string[]) => [FB, `| ${cell} | claim | kind | confidence | visibility | notability | valid_from | valid_until | source |`, '|---|---|---|---|---|---|---|---|---|', 'A note', ...rows, FE].join('\n');
      const row = (n: number) => `| ${n} | Cup ${n} | fact | 1.0 | world | low |  |  | manual |`;
      expect(drop(table([row(1), row(2)]))).toBe(table([row(1)]));
    }

    // A header may leave out `context`, which a struck row needs: header, separator and row then get it together.
    for (const names of ['# | claim | kind', 'kind | claim | #']) for (const between of [[], ['', 'A note']]) {
      const row = (n: number, claim: string, until: string, ...more: string[]) => `| ${(names.startsWith('#') ? [n, claim, 'fact'] : ['fact', claim, n]).join(' | ')} | 1.0 | world | low |  | ${[until, 'manual', ...more].join(' | ')} |`;
      const table = (rows: string[], ...more: string[]) => [FB, `| ${[names, 'confidence | visibility | notability | valid_from | valid_until | source', ...more].join(' | ')} |`, ...between, `|---|---|---|---|---|---|---|---|---|${more.length ? '---|' : ''}`, ...rows, FE].join('\n');
      const struck = overlay.strikeFactsFenceRows(table([row(1, 'Two cups', ''), row(2, 'One cup', '')]), new Map([[2, { ...parseFactsFence(table([row(2, 'One cup', '')])).facts[0]!, validUntil: '2026-01-02', context: 'forgotten: memory withdrawn' }]]));
      expect(struck.replace(/^\| --- .*$/m, line => line.replaceAll(' ', ''))).toBe(table([row(1, 'Two cups', ''), row(2, '~~One cup~~', '2026-01-02', 'forgotten: memory withdrawn')], 'context'));
      expect(parseFactsFence(struck)).toMatchObject({ warnings: [], facts: [{ rowNum: 1, active: true }, { rowNum: 2, active: false }] });
    }

    await engine.executeRaw("INSERT INTO take_purges(source_id, subject, claim_hash) VALUES ('default', '*', gbrain_fact_fingerprint($1))", [CLAIM]);
    const takes = (row: string) => [TB, 'A note', '| no | claim | kind | # | weight | since |', '|---|---|---|---|---|---|', '| 1 | Keep | take | world | 0.5 | 2 |', row, TE].join('\r\n');
    const out = await dropPurgedFenceRows(engine, 'default', takes(`| 2 | ${CLAIM} | take | world | 0.5 | 1 |`), slug);
    expect(out).toBe(takes('| 2 | ~~(removed)~~ | take | world | 0.0 |  | removed |'));
    expect(parseTakesFence(out)).toMatchObject({ warnings: [], reservedRowNums: [2] });
  } finally { await close(); }
}, 120_000);
