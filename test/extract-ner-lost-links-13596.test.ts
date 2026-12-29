/**
 * #13596: one refused link used to undo its whole batch of up to 500 typed links, and `gbrain extract links --ner` said "Done: 0 links" and exited 0.
 * Fails when: the good links beside a refused one are missing, a lost link goes unreported (exit code, --json, the job), or a page purged while the
 * pass ran counts as a loss. PGLite; Postgres when DATABASE_URL is set.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { extractNerLinks } from '../src/core/extract-ner.ts';
import { runExtract } from '../src/commands/extract.ts';
import { makeExtractNerHandler } from '../src/core/minions/handlers/extract-ner.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const PEOPLE = 9;

async function withBrain(databaseUrl: string | undefined, run: (engine: BrainEngine) => Promise<void>): Promise<void> {
  const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
  try {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    const put = (slug: string, type: string, title: string, text: string) => engine.putPage(slug, { type: type as never, title, compiled_truth: text, timeline: '', frontmatter: {} });
    await put('companies/acme-example', 'company', 'Acme Example', 'Acme Example builds widgets.');
    for (let n = 1; n <= PEOPLE; n++) await put(`people/person-${n}`, 'person', `Person ${n}`, `Person ${n} works at Acme Example.`);
    await run(engine);
  } finally { _resetCliExitVerdictForTests(); process.exitCode = 0; await close(); }
}
const linked = async (engine: BrainEngine) => (await engine.executeRaw<{ slug: string }>(
  "SELECT p.slug FROM links l JOIN pages p ON p.id=l.from_page_id WHERE l.link_kind='typed_ner' ORDER BY p.slug")).map(row => row.slug);
const without = (...gone: number[]) => Array.from({ length: PEOPLE }, (_, i) => i + 1).filter(n => !gone.includes(n)).map(n => `people/person-${n}`);
async function refuse(engine: BrainEngine, n: number): Promise<void> {
  const [page] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [`people/person-${n}`]);
  await engine.executeRaw(`ALTER TABLE links ADD CONSTRAINT refuse_one CHECK (from_page_id <> ${Number(page!.id)})`);
}
/** Makes the first batch write fail with `error`, after `first` ran. */
function failOnce(engine: BrainEngine, error: Error, first: () => Promise<unknown> = async () => {}): void {
  const real = engine.addLinksBatch.bind(engine);
  let failed = false;
  engine.addLinksBatch = async (links, opts) => {
    if (failed) return real(links, opts);
    failed = true;
    await first();
    throw error;
  };
}

for (const backend of testBackends()) describe(`extract-ner keeps the links beside a refused one [${backend}]`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const brain = (name: string, run: (engine: BrainEngine) => Promise<void>) => test(name, () => withBrain(databaseUrl, run), 180_000);

  brain('one refused link: the other eight are written, the command names the error and fails', async engine => {
    await refuse(engine, 4);
    const out: string[] = [], err: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.map(String).join(' ')); });
    const error = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(a.map(String).join(' ')); });
    try { await runExtract(engine, ['links', '--source', 'db', '--ner', '--json']); } finally { log.mockRestore(); error.mockRestore(); }
    expect(await linked(engine)).toEqual(without(4));
    expect(JSON.parse(out.join('\n'))).toMatchObject({ links_created: PEOPLE - 1, links_lost: 1 });
    expect(err.join('\n')).toContain('1 link(s) not written');
    expect(err.join('\n')).toContain('refuse_one');
    expect(process.exitCode).toBe(1);
  });

  brain('the job fails with the count, and running it again after the cause is gone writes the missing link', async engine => {
    await refuse(engine, 9);
    const job = () => makeExtractNerHandler(engine)({ data: {} } as MinionJobContext);
    await expect(job()).rejects.toThrow('1 link(s) not written (8 new ones were)');
    expect(await linked(engine)).toEqual(without(9));
    await engine.executeRaw('ALTER TABLE links DROP CONSTRAINT refuse_one');
    expect(await job()).toMatchObject({ created: 1 });
    expect(await linked(engine)).toEqual(without());
  });

  brain('a page purged while the pass runs costs no other link and is no loss', async engine => {
    failOnce(engine, Object.assign(new Error('violates foreign key constraint'), { code: '23503' }), () => engine.executeRaw("DELETE FROM pages WHERE slug='people/person-2'"));
    const result = await extractNerLinks(engine);
    expect(result.links_lost).toBeUndefined();
    expect(result.created).toBe(PEOPLE - 1);
    expect(await linked(engine)).toEqual(without(2));
  });

  brain('a failure that is no single row\'s fault is not split, and every link of the batch counts as lost', async engine => {
    failOnce(engine, new Error('connection lost'));
    expect(await extractNerLinks(engine)).toMatchObject({ created: 0, links_lost: PEOPLE, link_error: 'connection lost' });
    expect(await linked(engine)).toEqual([]);
    expect(await extractNerLinks(engine)).toMatchObject({ created: PEOPLE });
  });
});
