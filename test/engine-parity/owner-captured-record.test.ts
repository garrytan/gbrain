/**
 * BrainEngine parity — the brain owner's fact reads under the caller record a request captured, when a folder prefix becomes
 * pending AFTER the capture (row 32e-b-7, the owner-lineage callerRecord gap of row 32e-b-4).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a request captures the caller's folder rules and pending prefixes once (remoteCallerAccess). Inside
 *    withCallerAccess the SQL's coverageSql reads that record's own folderCoverage and never the live access_pending_coverage
 *    table, so on PGLite and Postgres a prefix that became pending after the capture hides nothing for the record captured
 *    before it, and hides every page under it for a record captured after it. The owner record reads with lineage
 *    (GST-2490), so its fact policy is one of the two owner-lineage forms; the Rust store must judge folders by the same
 *    record (the policy's `callerRecord` flag, rust/crates/gbrain-store/src/facts/privacy.rs).
 *  - Regression: the owner-lineage forms (`ownerLineageFlags` in src/core/rust-engine/store-members/private-provenance.ts)
 *    omitted `callerRecord`, which the member lineage forms set, so the store used the live pending prefixes and the owner's
 *    record captured before the narrowing lost the fact under it (a loss, failing closed).
 *  - Why existing coverage misses it: the owner cases (owner-fact-reads.test.ts, facts-trust-owner.test.ts) read under one
 *    record, with every pending prefix already in it.
 *  - Seam: members through createMember; the pending prefix through restrictFolder; the record is the one remoteCallerAccess
 *    builds. Each case runs with access.members_read_lineage on and off and asserts the exact facts read, as literals.
 *  - Both owner forms: listFactsSince serves the first form (the provenance policy) and readBriefWorldFacts the second (the
 *    plain caller fact filter), so the case reads the owner's records through both.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createMember, parityArms, restrictFolder, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { remoteCallerAccess } from '../../src/core/access/caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { setMembersReadLineage } from '../../src/core/access/lineage.ts';
import { drainProjections } from '../../src/core/page-state/projections.ts';

const { parityTest } = parityArms(testBackends());

const OWNER = 'alice-example';
const DANA = 'dana-example';
const UNDER = 'zzowncap under';
const OUT = 'zzowncap out';

const note = (engine: BrainEngine, slug: string, frontmatter: Record<string, unknown> = {}, type = 'note') =>
  engine.putPage(slug, { type: type as never, title: slug, compiled_truth: `page ${slug}`, timeline: '', frontmatter }, { sourceId: 'default' });

/** A typed refusal of the engine as a value, so an arm that refuses where PGLite answers differs from it. */
async function answer<T>(read: () => Promise<T>): Promise<T | { refused: string }> {
  try { return await read(); }
  catch (e) {
    const code = (e as { code?: string } | null)?.code;
    if (code === 'engine_capability_missing') return { refused: code };
    throw e;
  }
}

/**
 * Seeds a world fact on a page under `notes/` and one outside it, captures the owner's record and dana's, makes `notes/`
 * pending, captures the owner's record again, and reads listFactsSince (excludePrivate) under each record.
 */
async function underRecords(engine: BrainEngine, backend: ParityBackend, lineage: boolean) {
  await createMember(engine, backend, { id: OWNER, email: 'alice@example.com' });
  await createMember(engine, backend, { id: DANA });
  await setOwner(engine, OWNER);
  await note(engine, `memory/members/${DANA}`, { readable_by: [`member:${DANA}`] });
  await note(engine, 'people/open-example', {}, 'person');
  await note(engine, 'notes/example');
  await note(engine, 'open/plain');
  await drainProjections(engine);
  const insert = (fact: string, slug: string, row_num: number) => engine.insertFacts([{
    fact, kind: 'fact', visibility: 'world', source: 'test', entity_slug: 'people/open-example', source_markdown_slug: slug, row_num,
  }] as never, { source_id: 'default' });
  await insert(UNDER, 'notes/example', 1);
  await insert(OUT, 'open/plain', 2);
  await setMembersReadLineage(engine, lineage, { remote: false });
  const record = async (member: string) => ({ ...await remoteCallerAccess(engine, undefined, [], 'stdio', null, member, true) });
  const ownerBefore = await record(OWNER);
  const danaBefore = await record(DANA);
  expect(ownerBefore.owner).toBe(true);
  expect([...((ownerBefore.folderCoverage as unknown[] | undefined) ?? [])]).toEqual([]);
  await restrictFolder(engine, backend, 'default', 'notes/', 'pending');
  const ownerAfter = await record(OWNER);
  expect((ownerAfter.folderCoverage as unknown[]).length).toBeGreaterThan(0);
  const read = (r: Record<string, unknown>) => answer(async () => {
    const rows = await withCallerAccess(r as never, () =>
      engine.listFactsSince('default', new Date(0), { excludePrivate: true, visibility: ['world'], limit: 100 } as never));
    return (rows as Array<{ fact: string }>).map(x => x.fact).filter(f => f.startsWith('zzowncap')).sort();
  });
  const all = await engine.listFactsSince('default', new Date(0), { visibility: ['world'], limit: 100 } as never) as Array<{ id: number; fact: string }>;
  const ids = all.filter(x => x.fact.startsWith('zzowncap')).map(x => Number(x.id));
  const brief = (r: Record<string, unknown>) => answer(async () => {
    const rows = await withCallerAccess(r as never, () => engine.readBriefWorldFacts(ids));
    return (rows as Array<{ fact: string }>).map(x => x.fact).filter(f => f.startsWith('zzowncap')).sort();
  });
  return { ownerBefore: await read(ownerBefore), ownerAfter: await read(ownerAfter), danaBefore: await read(danaBefore),
    briefOwnerBefore: await brief(ownerBefore), briefOwnerAfter: await brief(ownerAfter) };
}

const EXPECTED = { ownerBefore: [OUT, UNDER], ownerAfter: [OUT], danaBefore: [OUT, UNDER], briefOwnerBefore: [OUT, UNDER], briefOwnerAfter: [OUT] };

describe('engine parity: the owner\'s fact reads under a caller record captured before and after a folder prefix became pending (row 32e-b-7)', () => {
  for (const lineage of [true, false]) {
    parityTest(`the owner's record captured before a folder prefix became pending reads the fact under it, and one captured after does not (members_read_lineage ${lineage ? 'on' : 'off'})`, {
      methods: ['putPage', 'insertFacts', 'listFactsSince', 'readBriefWorldFacts'], timeout: 300_000,
    }, async (engine, backend) => {
      const out = await underRecords(engine, backend, lineage);
      // danaBefore lineage off = G5 shape (storePrivacyPolicy drops callerRecord); proven on 32e-b-5's merged tree, row 32e-b-5
      const { danaBefore, ...owner } = out;
      const { danaBefore: danaExpected, ...ownerExpected } = EXPECTED;
      expect(owner).toEqual(ownerExpected);
      if (!lineage) return owner;
      expect(danaBefore).toEqual(danaExpected);
      return out;
    });
  }
});
