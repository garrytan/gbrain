/**
 * BrainEngine parity: getLinks and getBacklinks under a valid temporal read scope, and under a temporal scope with a
 * field outside EdgeTemporalOpts.
 *
 *  - Contract: a temporal read returns each row's relationship annotation (status at `asOf`, stints, first start,
 *    recording and retirement stamps; `finishTemporal` of src/core/engine-sql/links.ts). The Rust member annotates the
 *    same way (src/core/rust-engine/store-members/links.ts `finishTemporal`), so every arm returns the same bytes for
 *    status live, ended and all, an asOf day and a during window, each also with excludePrivate (in the temporal scope
 *    and on the read).
 *  - Pin: `{ temporal: { mode: 'present' } }` names a field EdgeTemporalOpts does not have. The SQL engines never read
 *    it and annotate as for `{}`; the Rust member refuses it with engine_capability_missing "option temporal" before
 *    any store call (links.ts `linkScope`). No served caller builds a temporal scope with such a field.
 *  - Seam: none; the parity cases run on every arm, and the unknown-field pin reads each arm directly.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine, LinkBatchInput } from '../../src/core/engine.ts';
import type { LinkReadScope } from '../../src/core/link-validity.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest, arms, resetArm } = parityArms(testBackends());

const ALICE = 'people/alice-example';
const CHARLIE = 'people/charlie-example';
const ACME = 'companies/acme-example';
const WIDGET = 'companies/widget-co';

const ALICE_BODY = [
  'Alice works at [Acme](../companies/acme-example) and [Widget](../companies/widget-co).',
  '',
  '- **2019-02-01** | linkedin — Joined [Acme](../companies/acme-example) as CTO',
  '- **2025-03-01** | linkedin — Left [Acme](../companies/acme-example) to join [Widget](../companies/widget-co)',
].join('\n');

/** A private origin: its evidence is what excludePrivate hides. */
const CHARLIE_BODY = [
  'Charlie works at [Acme](../companies/acme-example).',
  '',
  '- **2021-06-01** | linkedin — Joined [Acme](../companies/acme-example) as an engineer',
].join('\n');

async function publish(engine: BrainEngine, slug: string, to: string[]) {
  const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
  const origin = { slug, sourceId: 'default', expectedRevision: snapshot.revision, sourceIncarnation: snapshot.sourceIncarnation };
  const links = to.map((t): LinkBatchInput => ({ from_slug: slug, to_slug: t, link_type: 'works_at', link_source: 'markdown',
    from_source_id: 'default', to_source_id: 'default', context: '' }));
  return engine.replaceDerivedLinks(origin, links);
}

async function seed(engine: BrainEngine) {
  await engine.putPage(ACME, { type: 'company', title: 'Acme', compiled_truth: 'A company.', timeline: '' });
  await engine.putPage(WIDGET, { type: 'company', title: 'Widget', compiled_truth: 'Another company.', timeline: '' });
  await engine.putPage(ALICE, { type: 'person', title: 'Alice', compiled_truth: ALICE_BODY, timeline: '' });
  await engine.putPage(CHARLIE, { type: 'person', title: 'Charlie', compiled_truth: CHARLIE_BODY, timeline: '', frontmatter: { visibility: 'private' } });
  return { alice: await publish(engine, ALICE, [ACME, WIDGET]), charlie: await publish(engine, CHARLIE, [ACME]) };
}

/** The valid temporal scopes a caller can send (EdgeTemporalOpts fields only). */
const SCOPES: Record<string, NonNullable<LinkReadScope['temporal']>> = {
  live: { status: 'live' },
  ended: { status: 'ended' },
  all: { status: 'all' },
  asOf2022: { asOf: '2022-01-01' },
  during2025: { during: { from: '2025-01-01', until: '2026-01-01' } },
};

/**
 * The rows as returned, order included. Only the two stamps the database clock writes are reduced to whether they are
 * set: each arm records at its own wall-clock instant.
 */
function bytes(rows: unknown[]): string {
  return JSON.stringify(rows.map((row) => {
    const r = { ...(row as Record<string, unknown>) };
    for (const k of ['recorded_at', 'retired_at']) if (k in r) r[k] = r[k] == null ? null : 'set';
    return r;
  }));
}

async function readAll(engine: BrainEngine, read: (slug: string, opts: LinkReadScope) => Promise<unknown[]>, slug: string) {
  const out: Record<string, string> = {};
  for (const [name, temporal] of Object.entries(SCOPES)) {
    out[name] = bytes(await read(slug, { temporal }));
    out[`${name}+temporal.excludePrivate`] = bytes(await read(slug, { temporal: { ...temporal, excludePrivate: true } }));
    out[`${name}+excludePrivate`] = bytes(await read(slug, { temporal, excludePrivate: true }));
  }
  return out;
}

parityTest('getLinks under each valid temporal scope returns the same rows and annotation on every arm', { methods: ['getLinks'] },
  async (engine) => {
    const written = await seed(engine);
    return { written, alice: await readAll(engine, (s, o) => engine.getLinks(s, o), ALICE),
      charlie: await readAll(engine, (s, o) => engine.getLinks(s, o), CHARLIE) };
  });

parityTest('getBacklinks under each valid temporal scope returns the same rows and annotation on every arm', { methods: ['getBacklinks'] },
  async (engine) => {
    const written = await seed(engine);
    const acme = await readAll(engine, (s, o) => engine.getBacklinks(s, o), ACME);
    // The case discriminates: a bounded read annotates and never filters by status, the read's excludePrivate hides
    // the private origin, and asOf moves the annotation.
    const seen = (key: string) => (JSON.parse(acme[key]!) as Array<{ from_slug: string; status: string }>).map(r => `${r.from_slug}:${r.status}`);
    expect(seen('ended')).toEqual([`${ALICE}:ended`, `${CHARLIE}:live`]);
    expect(seen('all+excludePrivate')).toEqual([`${ALICE}:ended`]);
    expect(seen('asOf2022')).toEqual([`${ALICE}:live`, `${CHARLIE}:live`]);
    return { written, acme, widget: await readAll(engine, (s, o) => engine.getBacklinks(s, o), WIDGET) };
  });

// The valid temporal scopes are served by the Rust store: a typed refusal in either case fails here.
test('the Rust arm compares every valid temporal link read, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/link-temporal-read.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 0, diverged: 0 });
});

/**
 * What `{ temporal: { mode: 'present' } }` gives on each arm: the SQL engines read it as `{}` (status live, asOf today)
 * and annotate; the Rust member refuses it as an option it does not handle.
 */
test('a temporal scope with a field outside EdgeTemporalOpts: pinned per engine', async () => {
  const UNKNOWN = { temporal: { mode: 'present' } } as never;
  const outcome = async (call: () => Promise<unknown[]>) => call().then(
    (rows) => ({ rows: bytes(rows) }),
    (e: unknown) => ({ code: (e as { code?: string }).code, message: (e as Error).message }));
  const got: Record<string, unknown> = {};
  let empty = '';
  for (const arm of arms()) {
    await resetArm(arm);
    await seed(arm.engine);
    if (arm.backend === 'pglite') empty = bytes(await arm.engine.getBacklinks(ACME, { temporal: {} }));
    got[arm.backend] = {
      getLinks: await outcome(() => arm.engine.getLinks(ALICE, UNKNOWN)),
      getBacklinks: await outcome(() => arm.engine.getBacklinks(ACME, UNKNOWN)),
    };
  }
  const pglite = got.pglite as { getLinks: { rows: string }; getBacklinks: { rows: string } };
  expect(pglite.getBacklinks.rows).toBe(empty);
  expect(JSON.parse(pglite.getBacklinks.rows).length).toBeGreaterThan(0);
  if (got.postgres) expect(got.postgres).toEqual(pglite);
  if (got.rust) {
    const refused = { code: 'engine_capability_missing', message: expect.stringContaining('option temporal') };
    expect(got.rust).toMatchObject({ getLinks: refused, getBacklinks: refused });
  }
});
