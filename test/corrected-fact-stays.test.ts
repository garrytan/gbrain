/**
 * A fact saved again (a correction whose new words were there already, or the same claim with a day) leaves a struck row with its own words on the page.
 * That row is no answer for the fact that holds: a page save that leaves the fact out puts it back and says so, and `gbrain repair generations` lists it
 * where the save had read the table. A strike the save makes still ends it. PGLite; Postgres when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { generationRetirementsCheck } from '../src/commands/doctor/checks/generations.ts';
import { operationsByName } from '../src/core/operations.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const ALICE = 'people/alice-example', LISBON = 'Lives in Lisbon', PORTO = 'Lives in Porto', YARD = 'Runs the yard', DAY = '2026-03-01';
type Reply = Record<string, any>;
const call = async (b: ManagedBrain, name: string, params: Record<string, unknown>) => {
  const reply = await operationsByName[name]!.handler(b.ctx, { request_id: randomUUID(), ...params }) as Reply;
  expect(reply.error).toBeUndefined();
  return reply;
};
const say = async (b: ManagedBrain, fact: string, more: Record<string, unknown> = {}) => String((await call(b, 'remember', { fact, entity: ALICE, provenance: 'chat', visibility: 'world', content_origin: 'user_said', ...more })).id);
const current = async (b: ManagedBrain) => (await b.engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE source_markdown_slug=$1 AND expired_at IS NULL ORDER BY fact', [ALICE])).map(row => row.fact);
/** Saves the page as an agent that read it, with `change` applied to each of its lines; null leaves the line out. */
async function save(b: ManagedBrain, change: (line: string) => string | null) {
  const { page, revision } = (await b.engine.readPageSnapshot(ALICE, { sourceId: 'default' }))!;
  const content = page.compiled_truth.split('\n').map(change).filter(line => line !== null).join('\n');
  expect(content).not.toBe(page.compiled_truth);
  const reply = await call(b, 'put_page', { slug: ALICE, content, expected_revision: revision });
  return (reply.facts_kept?.facts ?? []).map((fact: { fact: string }) => fact.fact) as string[];
}
const holds = (fact: string) => (line: string) => line.includes(`| ${fact} |`);
const without = (fact: string) => (line: string) => holds(fact)(line) ? null : line;
const strike = (fact: string) => (line: string) => line.replace(`| ${fact} |`, `| ~~${fact}~~ |`);
async function lost(b: ManagedBrain) {
  const { details } = await generationRetirementsCheck(b.engine, ['default']) as { details?: { items?: number } };
  const run = await (await repairRunner(b.engine, { apply: false, noEmbed: true, logger: { info() {}, warn() {}, error() {} } })).run('generations', await resolveRepairScope(b.engine, 'default'),
    { explicit: true, sourceFlag: 'default', includeAmbiguous: true, generations: { kind: 'fact_fence', mode: 'restore', since: new Date(Date.now() - 3_600_000).toISOString() } } as never);
  return { items: details?.items ?? 0, listed: run.listing!.map(line => line.detail!.split('; ends:')[0]!.split('brings back: ')[1]) };
}

/** How Porto comes to hold with a struck row of its own words beside it. */
const WAYS: Record<string, (b: ManagedBrain, more?: Record<string, unknown>) => Promise<unknown>> = {
  'corrected in one call': async (b, more) => say(b, PORTO, { ...more, replaces: await say(b, LISBON) }),
  'saved first, then named as the correction': async (b, more) => { const old = await say(b, LISBON); await say(b, PORTO, more); await say(b, PORTO, { ...more, replaces: old }); },
  'the correction of two facts': async (b, more) => { const old = await say(b, LISBON), flat = await say(b, 'Rents a flat in Lisbon'); await say(b, PORTO, { ...more, replaces: old }); await say(b, PORTO, { ...more, replaces: flat }); },
  'said again with a day': async b => { await say(b, PORTO); await say(b, PORTO, { valid_from: DAY }); },
};

for (const backend of testBackends()) describe(`a corrected fact stays [${backend}]`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const brain = (name: string, run: (b: ManagedBrain) => Promise<void>) => test(name, () => managedBrain(async b => { await call(b, 'put_page', { slug: ALICE, content: '# Example\n\nA friend.\n' }); await run(b); }, { databaseUrl }), 120_000);

  for (const [way, told] of Object.entries(WAYS)) {
    brain(`${way}: a page save that leaves it out puts it back and says so`, async b => {
      await told(b);
      expect(await current(b)).toEqual([PORTO]);
      expect(await save(b, without(PORTO))).toEqual([PORTO]);
      expect(await current(b)).toEqual([PORTO]);
    });
    brain(`${way}: taken out of a table that keeps another fact, it is listed as lost`, async b => {
      await say(b, YARD);
      await told(b, { valid_from: DAY });
      await save(b, without(PORTO));
      expect(await current(b)).toEqual([YARD]);
      expect(await lost(b)).toEqual({ items: 1, listed: [`"${PORTO}"`] });
    });
    brain(`${way}: struck by the save, it ends and is not listed`, async b => {
      await told(b);
      expect(await save(b, strike(PORTO))).toEqual([]);
      expect(await current(b)).toEqual([]);
      expect(await lost(b)).toEqual({ items: 0, listed: [] });
    });
  }

  brain('struck by the save under another number, it ends', async b => {
    await WAYS['saved first, then named as the correction']!(b);
    expect(await save(b, line => holds(PORTO)(line) ? strike(PORTO)(line).replace(/^\| \d+ \|/, '| 9 |') : line)).toEqual([]);
    expect(await current(b)).toEqual([]);
  });

  brain('its old struck row under another number is still no answer for it', async b => {
    await WAYS['saved first, then named as the correction']!(b);
    expect(await save(b, line => holds(PORTO)(line) ? null : line.includes(`~~${PORTO}~~`) ? line.replace(/^\| \d+ \|/, '| 9 |') : line)).toEqual([PORTO]);
    expect(await current(b)).toEqual([PORTO]);
  });

  brain('ended, true again, then left out: the save puts it back and says so', async b => {
    await say(b, PORTO, { valid_from: DAY });
    await save(b, strike(PORTO));
    await say(b, PORTO, { valid_from: '2026-06-01' });
    expect(await current(b)).toEqual([PORTO]);
    expect(await save(b, without(PORTO))).toEqual([PORTO]);
    expect(await current(b)).toEqual([PORTO]);
  });
});
