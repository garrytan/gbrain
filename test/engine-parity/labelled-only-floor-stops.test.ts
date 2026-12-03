/**
 * BrainEngine parity — an audience of several identities reads facts the same on every engine, whatever access.members_read_lineage
 * says (row 32e-b-5): a labelled-only audience of several identities reads no fact, and a plain audience reads the facts every member may
 * read. PGLite, Postgres and the Rust store answer alike (the Rust store judges a page by every member of the audience, `PrivacyPolicy.audience`).
 *
 * The remote fact floors of a labelled-only member and of a caller with a pending folder prefix, and the fact existence check
 * over a world-only list that a member's own page widens, and the `as_of` editions a labelled-only member may read, are served now: see labelled-only-floors.test.ts.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a labelled-only caller reads, through the remote provenance floor, only a fact on its own member page (the labelled-only
 *    fact conjunct); a labelled-only audience of several identities reads no fact (it has no one member page), and a plain audience
 *    reads what every identity may read. A fact the audience may not read is not returned.
 *  - Regression: a Rust store that judged an audience by one of its members, or by none, would answer a different set of facts and
 *    fail here against PGLite. The case used to stop on a typed refusal (pinned in test/rust-stop-pins/labelled-only-floors.tsv, now
 *    removed with the sync 21 audience model).
 *  - Why existing coverage misses it: the translator tests (rust-private-reads-policy.test.ts, rust-engine-store.test.ts) pin the policy
 *    in process; only these cases read the same facts on every engine for an audience of two.
 *  - Seam: members through createMember and the typed labelled-only write; the caller record is the one remoteCallerAccess builds for a
 *    stdio member (the audience case adds the identities of a second member).
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createMember, parityArms, restrictFolder, type ParityBackend } from './harness.ts';
import { rustAccessBrain } from './rust-arm.ts';
import { AUDIENCE_DERIVATION_PIN, audienceDerivationStop } from './audience-derivation-stop.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { remoteCallerAccess } from '../../src/core/access/caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { setMemberLabelledOnly } from '../../src/core/access/labelled-only.ts';
import { setMembersReadLineage } from '../../src/core/access/lineage.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { drainProjections } from '../../src/core/page-state/projections.ts';

const { parityTest } = parityArms(testBackends());

const CAROL = 'carol-example';
const DANA = 'dana-example';
const OWN_PAGE = `memory/members/${CAROL}`;
const ENTITY = 'people/open-example';

/**
 * A raw-only folder rule (covers_derived false) over `raw/`, listing alice, carol and dana: a page derived from a page under it is not closed
 * by it, so an atom derived from `raw/origin` passes the plain provenance floor, and a labelled-only member reads it only with lineage on.
 * Harness-only SQL behind the backend switch, as restrictFolder is.
 */
async function rawOnlyRule(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  const readers = ['member:alice-example', `member:${CAROL}`, `member:${DANA}`];
  await restrictFolder(engine, backend, 'default', 'unused-seed-prefix/', 'pending'); // gives the source its access state, as restrictFolder does
  if (backend === 'rust') {
    await rustAccessBrain(engine).putAccessRule({ source_id: 'default', rule_id: 'rule-raw', prefix: 'raw/', readable_by: readers, revision: 1, covers_derived: false });
    return;
  }
  await engine.executeRaw(`INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision, covers_derived) VALUES ('default', 'rule-raw', 'raw/', $1::text[], 1, false)`, [readers]);
}

/** The ids of the three facts: on the member page of carol, on an open page, and on an atom derived from an origin under a raw-only rule. */
async function seed(engine: BrainEngine, backend: ParityBackend): Promise<{ own: number; open: number; atom: number }> {
  await createMember(engine, backend, { id: 'alice-example', email: 'alice@example.com' });
  await createMember(engine, backend, { id: CAROL });
  await createMember(engine, backend, { id: DANA });
  await setOwner(engine, 'alice-example');
  await setMemberLabelledOnly(engine, CAROL, true, { remote: false });
  await rawOnlyRule(engine, backend);
  const put = (slug: string, frontmatter: Record<string, unknown> = {}, type = 'note') =>
    engine.putPage(slug, { type: type as never, title: slug, compiled_truth: `page ${slug}`, timeline: '', frontmatter }, { sourceId: 'default' });
  await put(ENTITY, {}, 'person');
  await put(OWN_PAGE, { readable_by: [`member:${CAROL}`] });
  await put('open/plain');
  await put('raw/origin');
  await put('ctrl/atom-raw', { visibility: 'world', source_slug: 'raw/origin' }, 'atom');
  await drainProjections(engine);
  const rows = [
    { fact: 'zzfloor on the member page of carol', source_markdown_slug: OWN_PAGE, row_num: 1 },
    { fact: 'zzfloor on an open page', source_markdown_slug: 'open/plain', row_num: 2 },
    { fact: 'zzfloor on an atom of a raw-only origin', source_markdown_slug: 'ctrl/atom-raw', row_num: 3 },
  ].map(r => ({ ...r, kind: 'fact', visibility: 'world', source: 'test', entity_slug: ENTITY }));
  const ids: number[] = [];
  for (const row of rows) ids.push((await engine.insertFacts([row] as never, { source_id: 'default' })).ids[0]!);
  return { own: ids[0]!, open: ids[1]!, atom: ids[2]! };
}

/** dana's record: an ordinary member, never labelled-only. */
const danaRecord = async (engine: BrainEngine): Promise<Record<string, unknown>> => {
  const record = await remoteCallerAccess(engine, undefined, [], 'stdio', null, DANA, true);
  expect(record.labelledOnly).not.toBe(true);
  return { ...record };
};

/** The caller record of a stdio read by carol, labelled-only, with whatever lineage setting the case has set. */
const carolRecord = async (engine: BrainEngine): Promise<Record<string, unknown>> => {
  const record = await remoteCallerAccess(engine, undefined, [], 'stdio', null, CAROL, true);
  expect(record.labelledOnly).toBe(true);
  return { ...record };
};

/** One read: on every arm, the Rust arm included, it must answer `expected` (a typed refusal is a failure, never a stop). */
async function answers(expected: unknown, read: () => Promise<unknown>): Promise<unknown> {
  const got = await read();
  expect(got).toEqual(expected);
  return got;
}

type Mode = 'off' | 'on';

/** Runs `all` with lineage off, then on; each mode is attempted whatever the other did. */
async function eachMode<T>(engine: BrainEngine, all: (mode: Mode) => Promise<T>): Promise<{ off: T; on: T }> {
  const off = await all('off');
  await setMembersReadLineage(engine, true, { remote: false });
  return { off, on: await all('on') };
}

describe('engine parity: an audience of several identities reads facts alike on every engine (row 32e-b-5)', () => {
  // Each case reads in both lineage modes: every arm, the Rust arm included, answers the expected value.
  // With the store deriving the access policy (the self-check lane), the audience read refuses by name: a pinned multi-user stop
  // until access_derive.rs models an audience (audience-derivation-stop.ts).
  parityTest('a labelled-only audience of two identities reads no facts on every engine (by design, row 32e-b-5)', {
    methods: ['putPage', 'insertFacts', 'listFactsSince'], timeout: 240_000, ...AUDIENCE_DERIVATION_PIN,
  }, async (engine, backend) => {
    await seed(engine, backend);
    // The audience of a channel that holds two members: the policy is one test per identity (accessAllowedForAllSql).
    const audienceRead = async () => {
      const record = await carolRecord(engine);
      const audience = { ...record, audience: [`member:${CAROL}`, `member:${DANA}`], audienceIdentities: [[`member:${CAROL}`], [`member:${DANA}`]] };
      const rows = await withCallerAccess(audience as never, () => engine.listFactsSince('default', new Date(0), { excludePrivate: true, visibility: ['world'], limit: 50 } as never));
      return rows.map(r => String(r.fact)).sort();
    };
    // Every arm answers [] by construction (by design, fail closed): withCallerAccess sets identity to [] for an audience of
    // more than one, labelledOnlyFactSql admits only the actor's own page or a provenance page naming an audience member, and
    // privateProvenanceFilterUnderPolicy judges that page with the empty identity, which hides every page with readers or a rule.
    const result = await eachMode(engine, async () => ({ facts: await answers([], () => audienceDerivationStop(audienceRead)) }));
    return result;
  });

  // The plain (not labelled-only) audience shares the readPageSnapshot audience model (sync 21, master hidden-exact-identity port):
  // a fact read for two identities is one readers test per identity, and the Rust store reads each of them.
  parityTest('a plain audience of two identities reads the facts both may read on every engine (row 32e-b-5)', {
    methods: ['putPage', 'insertFacts', 'listFactsSince'], timeout: 240_000, ...AUDIENCE_DERIVATION_PIN,
  }, async (engine, backend) => {
    await seed(engine, backend);
    const audienceRead = async () => {
      const record = await danaRecord(engine);
      const audience = { ...record, identity: [], audience: [`member:${CAROL}`, `member:${DANA}`], audienceIdentities: [[`member:${CAROL}`], [`member:${DANA}`]] };
      const rows = await withCallerAccess(audience as never, () => engine.listFactsSince('default', new Date(0), { excludePrivate: true, visibility: ['world'], limit: 50 } as never));
      return rows.map(r => String(r.fact)).sort();
    };
    const result = await eachMode(engine, async () => ({ facts: await answers(['zzfloor on an atom of a raw-only origin', 'zzfloor on an open page'], () => audienceDerivationStop(audienceRead)) }));
    return result;
  });
});
