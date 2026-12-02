/**
 * BrainEngine parity: the rows an apple-contacts source wrote on person pages in other sources, counted and retired
 * (src/core/apple-contacts/person-facts.ts), and the `gbrain sources remove` that retires them first.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: for an apple-contacts source whose company, job-title and group rows sit on person pages in two other
 *    sources, `countPersonFacts` counts the active rows (not an expired row, not another source's row, not a row the owner
 *    wrote), `retireAllPersonFacts` retires every one of them and leaves the owner's rows alone, and `gbrain sources remove`
 *    previews the same count, retires them and removes the source. When a row sits on a page whose source is archived, or
 *    has no page slug, the retire refuses with the same message before it retires anything, and the source is not removed.
 *    Each answer is the same on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with
 *    GBRAIN_TEST_RUST_ARM=1) and equal to the value written here.
 *  - Regression: both statements ran through `executeRaw`, which the Rust engine refuses (`engine_capability_missing`,
 *    `raw_sql`), so on a Rust brain an apple-contacts source could be neither previewed nor removed.
 *  - Why existing coverage misses it: apple-contacts-source.test.ts runs on PGLite only, and the parity files never set up
 *    an apple-contacts source with rows on pages of other sources.
 *  - Seam: typed members only. The rows are written with `insertFacts` in the exact shape `remember` stores for this
 *    connector (provenance `apple-contacts:<source id>` in `source`, the person page in `source_markdown_slug`); the
 *    remove runs `runSources` with `process.exit` and `console` captured, as source-delete.test.ts does. Fact ids differ per
 *    arm and are never compared.
 *  - Also pinned: a fact id above the 32-bit range is owned and expired like any other (`facts.id` is bigint; the SQL
 *    arms move the id sequence past 2147483647 first, so a statement that binds the ids as `int[]` fails there), and
 *    the person-fact holders record round-trips through the typed op_checkpoints members on every arm, including its
 *    malformed first-record cases (a JSON string of an object, text that is not JSON, an array).
 */
import { describe, expect, spyOn } from 'bun:test';
import { archiveSource, createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { runSources } from '../../src/commands/sources.ts';
import {
  APPLE_CONTACTS_PERSON_FACTS_OP, countPersonFacts, personFactSource, readPersonFactHolders, retireAllPersonFacts, writePersonFactHolders,
} from '../../src/core/apple-contacts/person-facts.ts';

const { parityTest } = parityArms(testBackends());

const CONTACTS = 'contacts-a';
const TAG = personFactSource(CONTACTS);
const person = (name: string) => ({ type: 'person' as never, title: name, compiled_truth: `${name}.`, timeline: '', frontmatter: {} });

/** The row `remember` writes for this connector: provenance in `source`, the person page in both slug columns. */
const row = (fact: string, slug: string | null, n: number, source = TAG) => ({
  fact, entity_slug: slug, kind: 'fact', visibility: 'world', source, row_num: n, source_markdown_slug: slug,
});

async function insert(engine: BrainEngine, sourceId: string, rows: ReturnType<typeof row>[]): Promise<number[]> {
  const out = await engine.insertFacts(rows as never, { source_id: sourceId });
  return out.ids.map(Number);
}

/** The active fact text on a page, by provenance: what a reader sees after a retire. */
async function active(engine: BrainEngine, sourceId: string, slug: string): Promise<string[]> {
  return (await engine.listFactsForPage(sourceId, slug)).map((f) => (f as { fact: string; expired_at?: unknown }))
    .filter((f) => !f.expired_at).map((f) => f.fact).sort();
}

/** A brain with the apple-contacts source, person pages in `default` and `people-b`, and the rows each case then retires. */
async function seed(engine: BrainEngine, backend: Parameters<typeof createSource>[1]) {
  await createSource(engine, backend, CONTACTS, { kind: 'apple-contacts' });
  await createSource(engine, backend, 'other-contacts', { kind: 'apple-contacts' });
  await createSource(engine, backend, 'people-b', {});
  for (const sourceId of ['default', 'people-b']) {
    await engine.putPage('people/ada-example', person('Ada'), { sourceId } as never);
    await engine.putPage('people/bo-example', person('Bo'), { sourceId } as never);
  }
  const ours = [
    ...await insert(engine, 'default', [row('Company: Acme', 'people/ada-example', 1), row('Job title: Engineer', 'people/ada-example', 2), row('Contacts group: Friends', 'people/bo-example', 3)]),
    ...await insert(engine, 'people-b', [row('Company: Acme', 'people/ada-example', 1)]),
  ];
  // Rows no retire of this source may touch: the owner's own, another apple-contacts source's, and one of ours already expired.
  await insert(engine, 'default', [row('Lives in Lisbon', 'people/ada-example', 4, 'owner-note'), row('Company: Elsewhere', 'people/bo-example', 5, personFactSource('other-contacts'))]);
  const [expired] = await insert(engine, 'default', [row('Job title: Intern', 'people/bo-example', 6)]);
  await engine.expireFactInPlace('default', expired!);
  return ours;
}

/** Run `gbrain sources <args>` and return what it printed and how it exited. */
async function cli(engine: BrainEngine, args: string[]): Promise<{ exit: number | null; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  let exit: number | null = null;
  const realExit = process.exit;
  (process as unknown as { exit: (n: number) => never }).exit = ((n: number) => { exit = n; throw new Error(`__test_exit_${n}__`); }) as never;
  const spies = [
    spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); }),
    spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(a.join(' ')); }),
  ];
  try {
    await runSources(engine, args).catch((e: Error) => { if (!/^__test_exit_/.test(e.message)) throw e; });
  } finally {
    process.exit = realExit;
    for (const s of spies) s.mockRestore();
  }
  return { exit, out, err };
}

const refusal = async (run: () => Promise<unknown>) => run().then(() => null, (error: Error) => {
  // A capability refusal is the Rust arm's own stop: it propagates so the harness records it, it is not an answer.
  if ((error as { code?: string }).code === 'engine_capability_missing') throw error;
  return error.message;
});

describe('apple-contacts person-page rows', () => {
  parityTest(
    'countPersonFacts counts only this source\'s active rows, and retireAllPersonFacts retires them all and leaves the rest',
    { methods: ['insertFacts', 'expireFactInPlace', 'listFactsForPage', 'putPage'] },
    async (engine, backend) => {
      await seed(engine, backend);
      const before = { mine: await countPersonFacts(engine, CONTACTS), other: await countPersonFacts(engine, 'other-contacts'), none: await countPersonFacts(engine, 'nobody') };
      expect(before).toEqual({ mine: 4, other: 1, none: 0 });
      const retired = await retireAllPersonFacts(engine, CONTACTS);
      const after = { mine: await countPersonFacts(engine, CONTACTS), other: await countPersonFacts(engine, 'other-contacts') };
      const pages = {
        adaDefault: await active(engine, 'default', 'people/ada-example'), boDefault: await active(engine, 'default', 'people/bo-example'),
        adaB: await active(engine, 'people-b', 'people/ada-example'),
      };
      expect(retired).toBe(4);
      expect(after).toEqual({ mine: 0, other: 1 });
      expect(pages).toEqual({ adaDefault: ['Lives in Lisbon'], boDefault: ['Company: Elsewhere'], adaB: [] });
      return { before, retired, after, pages };
    },
  );

  parityTest(
    'the four typed members answer the group, the count, the owned rows (with and without the lock) and the expiry the same way',
    { methods: ['insertFacts', 'expireFactInPlace', 'putPage', 'readConnectorFactCounts', 'listConnectorFactGroups', 'listOwnedConnectorFacts', 'expireConnectorFacts'] },
    async (engine, backend) => {
      const ours = await seed(engine, backend);
      // Source ids and slugs that a byte-order sort and an en_US collation put in opposite orders ('-' sorts before 'b' in bytes, and is ignored by en_US).
      for (const id of ['a-z', 'ab']) await createSource(engine, backend, id, {});
      for (const [sourceId, slug] of [['a-z', 'people/ab'], ['ab', 'people/a-z'], ['default', 'people/a-z'], ['default', 'people/ab']] as const) {
        await engine.putPage(slug, person(slug), { sourceId } as never);
        await insert(engine, sourceId, [row(`Company: ${slug}`, slug, 9)]);
      }
      const counts = await engine.readConnectorFactCounts(TAG);
      // The engine's own order: source id, then slug, in byte order. Not re-sorted here.
      const groups = (await engine.listConnectorFactGroups(TAG)).map((g) => ({ ...g, ids: g.ids.length }));
      expect(groups.map((g) => `${g.source_id}|${g.slug}`)).toEqual([
        'a-z|people/ab', 'ab|people/a-z', 'default|people/a-z', 'default|people/ab', 'default|people/ada-example', 'default|people/bo-example', 'people-b|people/ada-example',
      ]);
      const owned = async (lock: boolean) => (await engine.listOwnedConnectorFacts('default', ours, TAG, 'people/ada-example', { lock })).map((f) => ({ ...f, id: undefined }));
      const plain = await owned(false);
      const locked = await owned(true);
      const none = await engine.listOwnedConnectorFacts('default', [], TAG, 'people/ada-example');
      const expiredIds = await engine.expireConnectorFacts('default', ours, TAG);
      const again = await engine.expireConnectorFacts('default', ours, TAG);
      const after = await engine.readConnectorFactCounts(TAG);
      expect(after).not.toEqual(counts);
      expect(locked).toEqual(plain);
      expect(none).toEqual([]);
      expect(expiredIds.length).toBe(3);
      expect(again).toEqual([]);
      return { counts, groups, plain, locked, none, expired: expiredIds.length, again, after };
    },
  );

  parityTest(
    'a row on a page whose source is archived, or on no page, is counted active, and the retire refuses before it retires anything',
    { methods: ['insertFacts', 'expireFactInPlace', 'listFactsForPage', 'putPage'] },
    async (engine, backend) => {
      await seed(engine, backend);
      await insert(engine, 'default', [row('Contacts group: Loose', null, 7)]);
      const loose = { count: await countPersonFacts(engine, CONTACTS), message: await refusal(() => retireAllPersonFacts(engine, CONTACTS)) };
      await archiveSource(engine, backend, 'people-b');
      // The loose row stays: with it the stuck count is two (the archived page's row and the row with no page slug).
      const stuck = { count: await countPersonFacts(engine, CONTACTS), message: await refusal(() => retireAllPersonFacts(engine, CONTACTS)) };
      const kept = { ada: await active(engine, 'default', 'people/ada-example'), bo: await active(engine, 'default', 'people/bo-example'), b: await active(engine, 'people-b', 'people/ada-example') };
      expect(loose.count).toBe(5);
      expect(loose.message).toContain('has 1 active fact row(s) on person pages that cannot be retired');
      expect(stuck.count).toBe(5);
      expect(stuck.message).toContain('has 2 active fact row(s) on person pages that cannot be retired');
      expect(kept.ada).toEqual(['Company: Acme', 'Job title: Engineer', 'Lives in Lisbon']);
      expect(kept.b).toEqual(['Company: Acme']);
      return { loose, stuck, kept };
    },
  );

  parityTest(
    'sources remove previews the row count, retires the rows first and removes the source, leaving the other rows as they were',
    { methods: ['insertFacts', 'expireFactInPlace', 'listFactsForPage', 'putPage', 'getSource'], timeout: 120_000 },
    async (engine, backend) => {
      await seed(engine, backend);
      const preview = await cli(engine, ['remove', CONTACTS, '--dry-run']);
      const removed = await cli(engine, ['remove', CONTACTS, '--confirm-destructive']);
      const after = {
        source: (await engine.getSource(CONTACTS))?.id ?? null, other: (await engine.getSource('other-contacts'))?.id ?? null,
        ada: await active(engine, 'default', 'people/ada-example'), bo: await active(engine, 'default', 'people/bo-example'), b: await active(engine, 'people-b', 'people/ada-example'),
      };
      expect(preview.out.join('\n')).toContain('4 company, job title and group row(s) on person pages are retired first.');
      expect(removed.exit).toBeNull();
      expect(after).toEqual({ source: null, other: 'other-contacts', ada: ['Lives in Lisbon'], bo: ['Company: Elsewhere'], b: [] });
      return { preview, removed, after };
    },
  );

  parityTest(
    'sources remove with a row on an archived people source stops before it retires or removes anything',
    { methods: ['insertFacts', 'expireFactInPlace', 'listFactsForPage', 'putPage', 'getSource'], timeout: 120_000 },
    async (engine, backend) => {
      await seed(engine, backend);
      await archiveSource(engine, backend, 'people-b');
      const refused = await refusal(() => cli(engine, ['remove', CONTACTS, '--confirm-destructive']));
      const after = {
        source: (await engine.getSource(CONTACTS))?.id ?? null, count: await countPersonFacts(engine, CONTACTS),
        ada: await active(engine, 'default', 'people/ada-example'), b: await active(engine, 'people-b', 'people/ada-example'),
      };
      expect(refused).toContain('has 1 active fact row(s) on person pages that cannot be retired');
      expect(after).toEqual({ source: CONTACTS, count: 4, ada: ['Company: Acme', 'Job title: Engineer', 'Lives in Lisbon'], b: ['Company: Acme'] });
      return { refused, after };
    },
  );
  parityTest(
    'a fact id above the 32-bit range is owned by its connector and expired like any other',
    { methods: ['insertFacts', 'putPage', 'listConnectorFactGroups', 'listOwnedConnectorFacts', 'expireConnectorFacts', 'readConnectorFactCounts'] },
    async (engine, backend) => {
      await createSource(engine, backend, CONTACTS, { kind: 'apple-contacts' });
      await engine.putPage('people/ada-example', person('Ada'), { sourceId: 'default' } as never);
      // The SQL arms: the next fact id is 2147483649, past int4. The Rust store assigns its own ids.
      if (backend !== 'rust') await engine.executeRaw("SELECT setval(pg_get_serial_sequence('facts', 'id'), 2147483648)");
      const ids = await insert(engine, 'default', [row('Company: Acme', 'people/ada-example', 1)]);
      if (backend !== 'rust') expect(ids[0]).toBeGreaterThan(2147483647);
      const [group] = await engine.listConnectorFactGroups(TAG);
      expect(group?.ids).toEqual(ids);
      const owned = (await engine.listOwnedConnectorFacts('default', ids, TAG, 'people/ada-example', { lock: true })).map((f) => f.source_markdown_slug);
      const expired = (await engine.expireConnectorFacts('default', ids, TAG)).length;
      const after = await engine.readConnectorFactCounts(TAG);
      expect({ owned, expired, after }).toEqual({ owned: ['people/ada-example'], expired: 1, after: { active: 0, stuck: 0 } });
      return { owned, expired, after };
    },
  );

  parityTest(
    'the person-fact holders record round-trips, overwrites and clears, and a malformed first record reads as described',
    { methods: ['readOpCheckpointRecords', 'writeOpCheckpointRecord'] },
    async (engine) => {
      const holders = { 'default\tpeople/ada-example': 'contact-1', 'people-b\tpeople/bo-example': 'contact-2' };
      await writePersonFactHolders(engine, CONTACTS, holders);
      const first = await readPersonFactHolders(engine, CONTACTS);
      await writePersonFactHolders(engine, CONTACTS, { 'default\tpeople/bo-example': 'contact-3' });
      const overwritten = await readPersonFactHolders(engine, CONTACTS);
      const malformed: Record<string, unknown> = {};
      for (const [label, stored] of [['json string of an object', JSON.stringify(holders)], ['not json', 'not-json'], ['array', ['contact-1']]] as const) {
        await engine.writeOpCheckpointRecord(APPLE_CONTACTS_PERSON_FACTS_OP, CONTACTS, [stored]);
        malformed[label] = await readPersonFactHolders(engine, CONTACTS);
      }
      await writePersonFactHolders(engine, CONTACTS, {});
      const cleared = { holders: await readPersonFactHolders(engine, CONTACTS), rows: await engine.readOpCheckpointRecords(APPLE_CONTACTS_PERSON_FACTS_OP, [CONTACTS]) };
      const none = await readPersonFactHolders(engine, 'nobody');
      expect(first).toEqual(holders);
      expect(overwritten).toEqual({ 'default\tpeople/bo-example': 'contact-3' });
      expect(malformed).toEqual({ 'json string of an object': holders, 'not json': {}, array: {} });
      expect(cleared).toEqual({ holders: {}, rows: [] });
      expect(none).toEqual({});
      return { first, overwritten, malformed, cleared, none };
    },
  );
});
