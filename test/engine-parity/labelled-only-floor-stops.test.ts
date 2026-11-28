/**
 * BrainEngine parity — the reads a Rust brain still refuses for a labelled-only member or audience, whatever access.members_read_lineage
 * says (row 32e-b-5): a labelled-only audience of several identities, `as_of` editions, and a widened world-only fact list. PGLite and
 * Postgres answer each; the Rust store stops with engine_capability_missing (fail closed: it never answers a different set of facts).
 *
 * The remote fact floors of a labelled-only member and of a caller with a pending folder prefix are served now: see
 * labelled-only-floors.test.ts.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a labelled-only caller reads, through the remote provenance floor, only a fact on its own member page (the labelled-only
 *    fact conjunct), and an edition of a page only when the edition's own readers or the live page's rules name it; a labelled-only
 *    audience of several identities reads what every identity may read. A fact or edition the caller may not read is not returned.
 *  - Regression (named stop): the Rust store has no form for these policies, so each case stops on the typed refusal, which is
 *    pinned in test/rust-stop-pins/labelled-only-floors.tsv with an owner and a due date. The day Rust answers one, its case fails,
 *    and the pin, the RUST_ENGINE.md row 32e-b-5 and the swap-report loss entry go. A wrong answer would not stop: it would differ from
 *    PGLite and fail here, so a pinned case that reached a wrong Rust answer is a leak, never a stop.
 *  - Why existing coverage misses it: the translator tests (rust-private-reads-policy.test.ts, rust-engine-store.test.ts) pin the refusals
 *    in process; no parity case read these shapes on the SQL engines to show the answer the Rust store declines.
 *  - Seam: members through createMember and the typed labelled-only write; the caller record is the one remoteCallerAccess builds for a
 *    stdio member (the audience case adds the identities of a second member).
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createMember, parityArms, restrictFolder, type ParityBackend } from './harness.ts';
import { rustAccessBrain } from './rust-arm.ts';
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

/** The caller record of a stdio read by carol, labelled-only, with whatever lineage setting the case has set. */
const carolRecord = async (engine: BrainEngine): Promise<Record<string, unknown>> => {
  const record = await remoteCallerAccess(engine, undefined, [], 'stdio', null, CAROL, true);
  expect(record.labelledOnly).toBe(true);
  return { ...record };
};

/** dana's record: an ordinary member, never labelled-only. */
const danaRecord = async (engine: BrainEngine): Promise<Record<string, unknown>> => {
  const record = await remoteCallerAccess(engine, undefined, [], 'stdio', null, DANA, true);
  expect(record.labelledOnly).not.toBe(true);
  return { ...record };
};

/**
 * One attempt of a pinned read. On a SQL arm the read must answer `expected`. On the Rust arm it may instead refuse with the typed
 * refusal (recorded, and the case goes on to its other inputs and its other lineage mode); a value it does answer must equal `expected`,
 * so a wrong earlier value cannot hide behind a later refusal. Any other error is rethrown.
 */
async function attempt(backend: ParityBackend, refusals: unknown[], expected: unknown, read: () => Promise<unknown>): Promise<unknown> {
  let got: unknown;
  try { got = await read(); } catch (error) {
    if (backend === 'rust' && (error as { code?: string } | null)?.code === 'engine_capability_missing') { refusals.push(error); return 'refused'; }
    throw error;
  }
  expect(got).toEqual(expected);
  return got;
}

/** Ends a pinned case: the first recorded refusal is rethrown (the harness validates it against the pin), else the answers are returned. */
function finish<T>(refusals: unknown[], answers: T): T {
  if (refusals.length > 0) throw refusals[0];
  return answers;
}

type Mode = 'off' | 'on';

/** Runs `all` with lineage off, then on; each mode is attempted whatever the other did. */
async function eachMode<T>(engine: BrainEngine, all: (mode: Mode) => Promise<T>): Promise<{ off: T; on: T }> {
  const off = await all('off');
  await setMembersReadLineage(engine, true, { remote: false });
  return { off, on: await all('on') };
}

describe('engine parity: named stops of row 32e-b-5 (a labelled-only member or a caller with a pending prefix: fact floors, an audience of several identities, as_of editions, a widened fact list)', () => {
  // Each case attempts every input in both lineage modes on its own (`attempt`): the SQL arms answer the expected value, and Rust either
  // answers the same value or refuses with the typed refusal; the first refusal is rethrown at the end, so the pin and the tally stay 0 equal.
  parityTest('a labelled-only audience of two identities reads the facts both may read on PGLite and Postgres, and the Rust store stops (row 32e-b-5)', {
    methods: ['putPage', 'insertFacts', 'listFactsSince'], timeout: 240_000,
  }, async (engine, backend) => {
    await seed(engine, backend);
    const refusals: unknown[] = [];
    // The audience of a channel that holds two members: the policy is one test per identity (accessAllowedForAllSql).
    const audienceRead = async () => {
      const record = await carolRecord(engine);
      const audience = { ...record, audience: [`member:${CAROL}`, `member:${DANA}`], audienceIdentities: [[`member:${CAROL}`], [`member:${DANA}`]] };
      const rows = await withCallerAccess(audience as never, () => engine.listFactsSince('default', new Date(0), { excludePrivate: true, visibility: ['world'], limit: 50 } as never));
      return rows.map(r => String(r.fact)).sort();
    };
    // The audience reads what every identity may read: neither of the two together reads a fact on a member page or an open page.
    const answers = await eachMode(engine, async () => ({ facts: await attempt(backend, refusals, [], audienceRead) }));
    return finish(refusals, answers);
  });

  parityTest('as_of reads an edition a labelled-only member may read on PGLite and Postgres, and the Rust store stops on pickValidTimeEdition (row 32e-b-5)', {
    methods: ['putPage', 'createVersion', 'getPage', 'pickValidTimeEdition'], timeout: 240_000,
  }, async (engine, backend) => {
    await seed(engine, backend);
    const refusals: unknown[] = [];
    const note = (frontmatter: Record<string, unknown>) =>
      ({ type: 'note' as const, title: 'VT', compiled_truth: `body ${JSON.stringify(frontmatter)}`, timeline: '', frontmatter });
    // Its January edition names carol, its June edition names nobody: an as_of of February picks the January one (read); one of July picks the
    // June one, which names nobody, so a labelled-only member does not read it.
    await engine.putPage('vt/ed', note({ valid_from: '2026-01-01', readable_by: [CAROL] }), { sourceId: 'default' });
    await engine.createVersion('vt/ed', { sourceId: 'default' });
    await engine.putPage('vt/ed', note({ valid_from: '2026-06-01' }), { sourceId: 'default' });
    const pageId = (await engine.getPage('vt/ed', { sourceId: 'default' }))!.id;
    const pick = (asOf: string) => async () => {
      const picked = await withCallerAccess(await carolRecord(engine) as never, () => engine.pickValidTimeEdition({ pageId, asOf, excludePrivate: true, pinOrd: null, inlineMaxBytes: 1_000_000 }));
      return picked ? `${picked.valid_from}:${picked.visible ? 'visible' : 'hidden'}` : null;
    };
    const answers = await eachMode(engine, async () => ({
      february: await attempt(backend, refusals, '2026-01-01:visible', pick('2026-02-01')),
      july: await attempt(backend, refusals, '2026-06-01:hidden', pick('2026-07-01')),
    }));
    return finish(refusals, answers);
  });

  parityTest('an ordinary member whose own member page widens the world-only fact list reads a fact check on an open page only, lineage off and on, on PGLite and Postgres, and the Rust store stops on factReadableUnder (row 32e-b-5)', {
    methods: ['putPage', 'insertFacts', 'factReadableUnder'], timeout: 240_000,
  }, async (engine, backend) => {
    const ids = await seed(engine, backend);
    const refusals: unknown[] = [];
    const readable = (id: number) => async () => withCallerAccess(await danaRecord(engine) as never, () =>
      engine.factReadableUnder({ id, sourceId: 'default', anyVisibility: false, eligibility: undefined, excludePrivate: true }));
    // The fact on an open page is read; the fact on another member's page is not.
    const answers = await eachMode(engine, async () => ({
      open: await attempt(backend, refusals, true, readable(ids.open)),
      own: await attempt(backend, refusals, false, readable(ids.own)),
    }));
    return finish(refusals, answers);
  });
});
