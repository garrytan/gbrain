/**
 * BrainEngine parity: edge text and number inputs.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the same odd text or number (a byte-order mark, a next-line
 *    character, a no-break space, a lone surrogate, a capital dotted I, the
 *    Kelvin sign, -0, NaN, integer-like JSON keys, NFC vs NFD) is stored,
 *    read, matched and refused the same way on every engine arm.
 *  - Regression: an engine that trims, folds, sorts or normalizes text with a
 *    different rule than JavaScript (for example Rust `str::trim` keeps U+FEFF
 *    and drops U+0085, JavaScript `trim` does the opposite).
 *  - Why existing coverage misses it: the other parity files feed plain
 *    ASCII and ordinary accented text, so a different trim or fold rule never
 *    shows.
 *  - Known finding: a text that starts with a BOM comes back without it from PGLite and with it from Postgres and Rust;
 *    one case pins each arm's own answer (PGLite is not changed).
 *  - Known differences, pinned per arm and held back as a follow-up work item: the content hash of a page with a lone surrogate
 *    half or tags in an order that differs between code units and bytes, and a NaN in the frontmatter (Rust refuses the page).
 *  - Seam: none. Real engines, typed methods only.
 *  - Every odd character is built with String.fromCharCode so the source stays
 *    ASCII and no editor or tool can rewrite it.
 */
import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { Link, PageInput } from '../../src/core/types.ts';
import { PAGE_INLINE_MAX_BYTES } from '../../src/core/page-size-policy.ts';
import { contentHash } from '../../src/core/utils.ts';
import { parityArms, pick, rustArmTally, type ParityBackend } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';
import { pageMeta, publishSegmentedPage, segmentText } from '../helpers/page-body-fixtures.ts';

const { parityTest } = parityArms(testBackends());

const ch = (code: number) => String.fromCharCode(code);
const BOM = ch(0xfeff);
const NEL = ch(0x85);
const NBSP = ch(0xa0);
const LINE_SEP = ch(0x2028);
const IDEOGRAPHIC_SPACE = ch(0x3000);
const DOTTED_CAPITAL_I = ch(0x130);
const KELVIN = ch(0x212a);
const HIGH_SURROGATE = ch(0xd800);
const LOW_SURROGATE = ch(0xdc00);
const NFC = 'caf' + ch(0xe9);
const NFD = 'cafe' + ch(0x301);
const GRINNING_FACE = String.fromCodePoint(0x1f600);
const BEAMING_FACE = String.fromCodePoint(0x1f601);

/** Edge texts that every arm stores and reads back unchanged, used in titles, bodies, timelines, tags, fact text and link context. */
const PAGE_TEXTS: Array<[string, string]> = [
  ['trailing BOM', `end${BOM}`],
  ['NEL', `one${NEL}two`],
  ['no-break space', `one${NBSP}two${NBSP}`],
  ['dotted capital I', `Istanbul ${DOTTED_CAPITAL_I}stanbul`],
  ['Kelvin sign', `${KELVIN}elvin`],
  ['NFC', NFC],
  ['NFD', NFD],
  ['adjacent supplementary characters', `a${GRINNING_FACE}${BEAMING_FACE}b`],
];

/** Lone surrogates: every arm stores them as U+FFFD, and compares equal on tags, facts and link context. */
const LONE_SURROGATES: Array<[string, string]> = [
  ['lone high surrogate', `half ${HIGH_SURROGATE} pair`],
  ['lone low surrogate', `half ${LOW_SURROGATE} pair`],
];

const EDGE_TEXTS: Array<[string, string]> = [...PAGE_TEXTS, ...LONE_SURROGATES];

/** A database error's SQLSTATE: five characters of digits and capitals (`23514`), which only a SQL driver or the Rust store's SQL-shaped error carries. */
const isSqlState = (code: unknown): code is string => typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code);

/**
 * The value, or the refusal as one comparable record: the error's class name, its `code` (the typed contract code, when
 * it has one) and its message. An engine that refuses odd input must refuse it with the same class, code and message on
 * every arm. A thrown value that is not an Error, or a store failure reported as `internal_error`, is a defect and is
 * rethrown, so it cannot pass as an agreed refusal.
 *
 * One spelling is set aside: an error that carries a SQLSTATE comes from a SQL driver, and each driver names its own
 * class (PGLite `C`, postgres.js `PostgresError`) and spells the constraint and table fields its own way (`constraint`
 * and `table`, or `constraint_name` and `table_name`). Such an error is recorded as `SqlError` with its SQLSTATE, its
 * constraint and its table, so the Rust store has to raise the same SQLSTATE, constraint and table, not a class name.
 */
async function settle<T>(run: () => Promise<T>): Promise<T | string> {
  try {
    return await run();
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    const code = (e as { code?: unknown }).code;
    if (code === 'internal_error') throw e;
    if (isSqlState(code)) {
      const err = e as { constraint?: string; constraint_name?: string; table?: string; table_name?: string };
      return `refused: SqlError sqlstate=${code} constraint=${err.constraint ?? err.constraint_name} table=${err.table ?? err.table_name}: ${e.message}`;
    }
    return `refused: ${e.constructor.name} code=${String(code)}: ${e.message}`;
  }
}

/** The `code` a settled refusal recorded (`undefined` when the error carried none), read back from its record. */
const recordedCode = (settled: unknown): string | undefined => {
  const found = typeof settled === 'string' ? / code=([^:]*):/.exec(settled)?.[1] : undefined;
  return found === 'undefined' ? undefined : found;
};

/**
 * The code each arm's error carries for the two refusals the Rust engine member types. The SQL engines throw a plain
 * Error with no code (the user-facing refusal is the operation's own, raised before the engine: edge-error-surfaces.test.ts);
 * the Rust store attaches `empty_overwrite` and `invalid_slug` (rust/README.md "Error codes"). Each arm is checked
 * against its own pin, so the Postgres arm's code is recorded too, and the cases that use these are the named divergences
 * in test/rust-expected-divergence/typed-error-codes.tsv.
 */
const TYPED_CODE_PINS: Record<'empty_overwrite' | 'invalid_slug', Record<ParityBackend, string | undefined>> = {
  empty_overwrite: { pglite: undefined, postgres: undefined, rust: 'empty_overwrite' },
  invalid_slug: { pglite: undefined, postgres: undefined, rust: 'invalid_slug' },
};

/** Code units of a string, so a lone surrogate or a lost BOM shows in the diff instead of vanishing. */
const units = (text: string | null | undefined) =>
  text == null ? text : Array.from({ length: text.length }, (_, i) => text.charCodeAt(i).toString(16)).join(' ');

function page(title: string, extra: Partial<PageInput> = {}): PageInput {
  return { type: 'note', title, compiled_truth: `${title} body`, timeline: '', ...extra };
}

const byteOrder = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/**
 * The content hash each arm gives a page it is handed without a hash. The SQL engines hash the text and the tags as
 * JavaScript holds them (`contentHash`: a lone surrogate half stays one, tags keep their order). The Rust store hashes
 * what it stores: a lone surrogate half is U+FFFD and the tags are in UTF-8 byte order. For text without a lone half and
 * for tags already in both orders the two agree; for the others they differ, and every case that reads a hash of such a
 * page pins each arm's own answer. The Rust arm is not changed here: the difference is held back as a follow-up work item.
 */
const ownHash = (backend: ParityBackend, p: PageInput, frontmatter: unknown = {}): string =>
  backend === 'rust'
    ? createHash('sha256').update(JSON.stringify({
      title: p.title.toWellFormed(), type: p.type, compiled_truth: p.compiled_truth.toWellFormed(), timeline: (p.timeline ?? '').toWellFormed(),
      frontmatter, tags: [...(p.tags ?? [])].sort(byteOrder),
    })).digest('hex')
    : contentHash(p);

/** A link as the graph reads show it, with every field that identifies the edge. */
const edge = (l: Link) => ({
  from: l.from_slug, to: l.to_slug, type: l.link_type, source: l.link_source ?? null, origin: l.origin_slug ?? null,
  originField: l.origin_field ?? null, context: units(l.context),
});

/** The graph around one origin page, in the order the reads return it. */
async function graphAround(engine: BrainEngine, originSlug: string) {
  return {
    fromPerson: (await engine.getLinks('people/edge-person')).map(edge),
    fromOrigin: (await engine.getLinks(originSlug)).map(edge),
    toOrigin: (await engine.getBacklinks(originSlug)).map(edge),
  };
}

/**
 * Attendance origins: a page whose type is meeting, transcript, conversation or call, or a source page whose frontmatter
 * `subtype` or `legacy_type` is meeting, transcript or call (or whose slug has a meeting prefix), or a note page whose
 * `legacy_type` is one of those, may author person --attended--> origin links; anything else is refused. JavaScript
 * `trim` removes U+FEFF and U+00A0 and keeps U+0085, so the engines must decide the same way.
 *
 * Two edges exist before the replacement: a manual person --cites--> note edge, which no replacement touches, and a
 * derived origin --cites--> note edge that the origin owns, which an accepted replacement drops. The graph is read
 * before and after, so an accepted replacement must leave exactly the intended edges, and a refusal must leave
 * the graph as it was.
 */
async function attendanceVerdict(
  engine: BrainEngine,
  origin: { type: string; slug: string; frontmatter: Record<string, unknown> },
) {
  await engine.putPage('people/edge-person', page('Edge Person', { type: 'person' }));
  await engine.putPage('notes/edge-kept', page('Kept'));
  await engine.putPage(origin.slug, page(origin.slug, { type: origin.type, frontmatter: origin.frontmatter }));
  await engine.addLink('people/edge-person', 'notes/edge-kept', 'manual edge', 'cites', 'manual');
  const seedSnap = await engine.readPageSnapshot(origin.slug, { sourceId: 'default' });
  expect(seedSnap).not.toBeNull();
  await engine.replaceDerivedLinks(
    { slug: origin.slug, sourceId: 'default', expectedRevision: seedSnap!.revision, sourceIncarnation: seedSnap!.sourceIncarnation },
    [{ from_slug: origin.slug, to_slug: 'notes/edge-kept', link_type: 'cites', link_source: 'frontmatter', origin_slug: origin.slug }],
  );
  const before = await graphAround(engine, origin.slug);
  const snap = await engine.readPageSnapshot(origin.slug, { sourceId: 'default' });
  expect(snap).not.toBeNull();
  const result = await settle(() => engine.replaceDerivedLinks(
    { slug: origin.slug, sourceId: 'default', expectedRevision: snap!.revision, sourceIncarnation: snap!.sourceIncarnation },
    [{ from_slug: 'people/edge-person', to_slug: origin.slug, link_type: 'attended', link_source: 'frontmatter', origin_slug: origin.slug }],
  ));
  const after = await graphAround(engine, origin.slug);
  if (typeof result === 'string') {
    // A refusal changed nothing.
    expect(after).toEqual(before);
    return { verdict: result, after };
  }
  // An accepted replacement left the attended edge, read from both ends, and dropped the origin's old derived edge.
  expect(after.toOrigin.filter((l) => l.type === 'attended')).toHaveLength(1);
  expect(after.fromOrigin).toEqual([]);
  return { verdict: `accepted ${JSON.stringify(result)}`, after };
}

test('settle compares the error class and code as well as the message', async () => {
  class CodedError extends Error {
    constructor(message: string, readonly code: string) {
      super(message);
    }
  }
  const refuse = (error: Error) => settle(async () => { throw error; });
  expect(await refuse(new TypeError('same message'))).not.toEqual(await refuse(new Error('same message')));
  expect(await refuse(new CodedError('same message', 'one'))).not.toEqual(await refuse(new CodedError('same message', 'two')));
  expect(await refuse(new CodedError('same message', 'one'))).toEqual(await refuse(new CodedError('same message', 'one')));
});

test('units keeps every UTF-16 code unit, so adjacent supplementary characters differ and a lone half shows', () => {
  expect(units(GRINNING_FACE)).toBe('d83d de00');
  expect(units(BEAMING_FACE)).toBe('d83d de01');
  expect(units(GRINNING_FACE)).not.toBe(units(BEAMING_FACE));
  expect(units(`x${HIGH_SURROGATE}`)).toBe('78 d800');
  expect(units(`${LOW_SURROGATE}x`)).toBe('dc00 78');
  expect(units(null)).toBeNull();
});

describe('engine parity: edge inputs', () => {
  const subtypes: Array<[string, string]> = [
    ['plain', 'meeting'],
    ['padded with ASCII spaces', '  Meeting  '],
    ['leading BOM', `${BOM}meeting`],
    ['trailing BOM', `meeting${BOM}`],
    ['leading NEL', `${NEL}meeting`],
    ['trailing NEL', `meeting${NEL}`],
    ['leading no-break space', `${NBSP}meeting`],
    ['trailing line separator', `meeting${LINE_SEP}`],
    ['ideographic space', `${IDEOGRAPHIC_SPACE}call${IDEOGRAPHIC_SPACE}`],
    ['dotted capital I inside', `transcr${DOTTED_CAPITAL_I}pt`],
  ];
  for (const [label, subtype] of subtypes) {
    parityTest(
      `attendance origin: source subtype ${label}`,
      { methods: ['replaceDerivedLinks', 'readPageSnapshot', 'putPage'] },
      async (engine) => attendanceVerdict(engine, { type: 'source', slug: 'sources/edge-origin', frontmatter: { subtype } }),
    );
  }

  // The page `type` is trimmed and lowercased the JavaScript way before it is matched, so a BOM or a next-line character
  // around "meeting" decides the verdict, and the same holds for `legacy_type` on source and note pages. Each case
  // varies the page type and `legacy_type` on its own.
  const attendanceTypes: Array<[string, string, string, Record<string, unknown>]> = [
    ['page type meeting', 'meeting', 'notes/edge-origin', {}],
    ['page type leading BOM', `${BOM}meeting`, 'notes/edge-origin', {}],
    ['page type trailing BOM', `meeting${BOM}`, 'notes/edge-origin', {}],
    ['page type leading NEL', `${NEL}meeting`, 'notes/edge-origin', {}],
    ['page type trailing NEL', `call${NEL}`, 'notes/edge-origin', {}],
    ['page type upper case and padded', '  TRANSCRIPT  ', 'notes/edge-origin', {}],
    ['page type no-break space', `${NBSP}conversation${NBSP}`, 'notes/edge-origin', {}],
    ['page type dotted capital I', `conversat${DOTTED_CAPITAL_I}on`, 'notes/edge-origin', {}],
    ['page type not an origin type', 'person', 'notes/edge-origin', {}],
    ['source page type with a trailing BOM and a meeting subtype', `source${BOM}`, 'sources/edge-origin', { subtype: 'meeting' }],
    ['source page type with a leading NEL and a meeting subtype', `${NEL}source`, 'sources/edge-origin', { subtype: 'meeting' }],
    ['source page type padded and upper case with a meeting subtype', '  Source ', 'sources/edge-origin', { subtype: 'meeting' }],
    ['source page with a meeting slug prefix', 'source', 'meetings/edge-origin', {}],
    ['source page with a slug prefix that is not one', 'source', 'sources/meetings-edge-origin', {}],
    ['source legacy_type meeting', 'source', 'sources/edge-origin', { legacy_type: 'meeting' }],
    ['source legacy_type leading BOM', 'source', 'sources/edge-origin', { legacy_type: `${BOM}meeting` }],
    ['source legacy_type trailing NEL', 'source', 'sources/edge-origin', { legacy_type: `meeting${NEL}` }],
    ['source legacy_type NEL before call', 'source', 'sources/edge-origin', { legacy_type: `${NEL}call` }],
    ['source legacy_type padded and mixed case', 'source', 'sources/edge-origin', { legacy_type: '  Transcript ' }],
    ['source legacy_type ideographic space', 'source', 'sources/edge-origin', { legacy_type: `${IDEOGRAPHIC_SPACE}meeting` }],
    ['source legacy_type conversation (not a source subtype)', 'source', 'sources/edge-origin', { legacy_type: 'conversation' }],
    ['source legacy_type a number', 'source', 'sources/edge-origin', { legacy_type: 5 }],
    ['source legacy_type null', 'source', 'sources/edge-origin', { legacy_type: null }],
    ['source legacy_type a list holding meeting', 'source', 'sources/edge-origin', { legacy_type: ['meeting'] }],
    ['source legacy_type an object', 'source', 'sources/edge-origin', { legacy_type: { name: 'meeting' } }],
    ['source subtype a number and legacy_type meeting', 'source', 'sources/edge-origin', { subtype: 5, legacy_type: 'meeting' }],
    ['note legacy_type meeting', 'note', 'notes/edge-origin', { legacy_type: 'meeting' }],
    ['note legacy_type leading BOM', 'note', 'notes/edge-origin', { legacy_type: `${BOM}call` }],
    ['note legacy_type trailing NEL', 'note', 'notes/edge-origin', { legacy_type: `transcript${NEL}` }],
    ['note legacy_type padded and mixed case', 'note', 'notes/edge-origin', { legacy_type: ' Meeting\t' }],
    ['note legacy_type conversation (not a note subtype)', 'note', 'notes/edge-origin', { legacy_type: 'conversation' }],
    ['note legacy_type a number', 'note', 'notes/edge-origin', { legacy_type: 7 }],
    ['note with a meeting subtype only', 'note', 'notes/edge-origin', { subtype: 'meeting' }],
    ['note page type with a trailing BOM and legacy_type meeting', `note${BOM}`, 'notes/edge-origin', { legacy_type: 'meeting' }],
    ['note page type with a leading NEL and legacy_type meeting', `${NEL}note`, 'notes/edge-origin', { legacy_type: 'meeting' }],
    ['page type meeting with an unrelated legacy_type', 'meeting', 'notes/edge-origin', { legacy_type: 'person' }],
  ];
  for (const [label, type, slug, frontmatter] of attendanceTypes) {
    parityTest(
      `attendance origin: ${label}`,
      { methods: ['replaceDerivedLinks', 'readPageSnapshot', 'putPage'] },
      async (engine) => attendanceVerdict(engine, { type, slug, frontmatter }),
    );
  }

  // Page text comes back unchanged (titles, body, timeline), or every arm refuses it. A lone surrogate is part of the
  // loop: every arm must store it as U+FFFD or every arm must refuse it, in the title, the body and the timeline.
  // Known difference, pinned per arm: the content hash of a page with a lone surrogate half. The SQL engines hash the half
  // as it is, the Rust store hashes the U+FFFD it stores (see `ownHash`), so for those two texts each arm is checked
  // against its own hash and the rest of the page is compared across arms as usual.
  for (const [label, text] of EDGE_TEXTS) {
    const lone = LONE_SURROGATES.some(([name]) => name === label);
    parityTest(
      `page text round-trips: ${label}`,
      { methods: ['putPage', 'getPage'] },
      async (engine, backend) => {
        const input = page(text, { compiled_truth: text, timeline: `- 2026-01-01 | ${text}` });
        const written = await settle(() => engine.putPage('notes/edge-text', input));
        // Read on every path, so a refusal is compared together with the page it left behind.
        const read = await engine.getPage('notes/edge-text');
        if (lone) expect({ backend, hash: read?.content_hash }).toEqual({ backend, hash: ownHash(backend, input) });
        return {
          written: typeof written === 'string' ? written : 'ok',
          read: read && { ...pick(read, lone ? ['slug'] : ['slug', 'content_hash']), title: units(read.title), body: units(read.compiled_truth), timeline: units(read.timeline) },
        };
      },
    );
  }

  // An ordinary page-write refusal (an empty body over a stored one) is refused the same way on every arm, and the
  // stored page is read back afterwards.
  parityTest(
    'page write refusal: an empty body over a stored page',
    { methods: ['putPage', 'getPage'] },
    async (engine, backend) => {
      await engine.putPage('notes/edge-refused', page('Kept', { compiled_truth: `kept body ${GRINNING_FACE}` }));
      const written = await settle(() => engine.putPage('notes/edge-refused', page('Kept', { compiled_truth: '' })));
      expect({ backend, code: recordedCode(written) }).toEqual({ backend, code: TYPED_CODE_PINS.empty_overwrite[backend] });
      const read = await engine.getPage('notes/edge-refused');
      return { written: typeof written === 'string' ? written : 'ok', read: read && { title: units(read.title), body: units(read.compiled_truth) } };
    },
  );

  // The same refusal over a segmented page (its body columns are NULL), whose message gives the stored size in bytes.
  // Like the case above, the typed code differs on the Rust arm and the class and message are compared.
  parityTest(
    'page write refusal: an empty body over a segmented page',
    { methods: ['putPage', 'getPage', 'createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging',
      'stageSegmentTexts', 'stageManifestRows', 'flipBodyGeneration', 'setBodyStagingState', 'transaction'] },
    async (engine, backend) => {
      await publishSegmentedPage(engine, 'notes/edge-refused-segmented', [segmentText(`# Big ${GRINNING_FACE}\n\nfirst segment \u00e9 \u20ac\n`)]);
      const written = await settle(() => engine.putPage('notes/edge-refused-segmented', page('Kept', { compiled_truth: '' })));
      expect({ backend, refused: typeof written === 'string' }).toEqual({ backend, refused: true });
      expect({ backend, code: recordedCode(written) }).toEqual({ backend, code: TYPED_CODE_PINS.empty_overwrite[backend] });
      // The page is still there after the refusal. Its body is segmented, so a read of compiled_truth refuses on every arm: compare the title.
      const read = await engine.getPage('notes/edge-refused-segmented');
      // A shell no body has been published to has no stored size: the message gives 0 bytes.
      await engine.createSegmentedPageShell('notes/edge-refused-shell', pageMeta('Shell'), { sourceId: 'default' });
      const overShell = await settle(() => engine.putPage('notes/edge-refused-shell', page('Kept', { compiled_truth: '' })));
      expect({ backend, refused: typeof overShell === 'string' }).toEqual({ backend, refused: true });
      expect({ backend, code: recordedCode(overShell) }).toEqual({ backend, code: TYPED_CODE_PINS.empty_overwrite[backend] });
      return { written: typeof written === 'string' ? written : 'ok', overShell: typeof overShell === 'string' ? overShell : 'ok', read: read && { title: units(read.title), storage: read.body_storage } };
    },
  );

  // Known finding, pinned per arm: a text that STARTS with U+FEFF. PGLite (the reference arm) returns it without the
  // BOM, because its result decoder (a TextDecoder) drops a leading BOM when it reads text back; the stored bytes are
  // intact. Postgres and Rust return it unchanged, so Rust differs from the reference here. PGLite is not changed, so
  // the text is not compared across arms: each arm is checked against its own pinned answer, and the case fails if any
  // arm's answer changes (including PGLite starting to keep the BOM). What every arm still agrees on (slug, content
  // hash, a BOM inside the timeline line, the tag-add and link-add results) is compared across arms as usual.
  const WITHOUT_BOM_UNITS = '73 74 61 72 74';
  const LEADING_BOM_PINS: Record<ParityBackend, string> = {
    pglite: WITHOUT_BOM_UNITS,
    postgres: `feff ${WITHOUT_BOM_UNITS}`,
    rust: `feff ${WITHOUT_BOM_UNITS}`,
  };
  parityTest(
    'leading BOM: each arm returns its own pinned answer (PGLite drops it, Postgres and Rust keep it)',
    { methods: ['putPage', 'getPage', 'addTag', 'getTags', 'addLink', 'getLinks'] },
    async (engine, backend) => {
      const text = `${BOM}start`;
      const written = await engine.putPage('notes/edge-leading-bom', page(text, { compiled_truth: text, timeline: `- 2026-01-01 | ${text}` }));
      const read = await engine.getPage('notes/edge-leading-bom');
      expect(read).not.toBeNull();
      await engine.addTag('notes/edge-leading-bom', text);
      await engine.putPage('notes/edge-leading-bom-to', page('To'));
      await engine.addLink('notes/edge-leading-bom', 'notes/edge-leading-bom-to', text, 'cites', 'manual');
      const links = await engine.getLinks('notes/edge-leading-bom');
      expect(links).toHaveLength(1);
      const tags = await engine.getTags('notes/edge-leading-bom');
      expect(tags).toHaveLength(1);
      // The stored text comes back as this arm's own pinned answer.
      expect({ backend, title: units(read!.title), body: units(read!.compiled_truth), tag: units(tags[0]), context: units(links[0]!.context) })
        .toEqual({ backend, title: LEADING_BOM_PINS[backend], body: LEADING_BOM_PINS[backend], tag: LEADING_BOM_PINS[backend], context: LEADING_BOM_PINS[backend] });
      // The rest agrees on every arm.
      return { slug: written.slug, content_hash: read!.content_hash, timeline: units(read!.timeline) };
    },
  );

  // Frontmatter keys: integer-like keys sort numerically in a JS object, odd text keys stay distinct.
  parityTest(
    'frontmatter keeps integer-like and odd text keys the same on every arm',
    { methods: ['putPage', 'getPage'] },
    async (engine) => {
      const frontmatter = { '10': 'ten', '2': 'two', b: 'bee', [`${BOM}key`]: 'bom key', [`k${NEL}`]: 'nel key', [KELVIN]: 'kelvin key', [NFC]: 'nfc key', [NFD]: 'nfd key' };
      const written = await settle(() => engine.putPage('notes/edge-frontmatter', page('Frontmatter', { frontmatter })));
      const read = await engine.getPage('notes/edge-frontmatter');
      if (typeof written === 'string' || !read) return { written: typeof written === 'string' ? written : 'ok', read: read && 'found' };
      return { keys: Object.keys(read.frontmatter).map(units), text: JSON.stringify(read.frontmatter), hash: read.content_hash };
    },
  );

  // Frontmatter numbers: -0 and NaN, as a scalar, in a list and nested. The answer is read back by type, by
  // Number.isNaN and by Object.is(-0), not through JSON text, because JSON.stringify prints -0 as 0 and NaN as null and
  // so hides a backend that returns the other one.
  const numberProbe = (value: unknown) => ({
    type: typeof value,
    isNull: value === null,
    isNaN: typeof value === 'number' && Number.isNaN(value),
    isNegativeZero: Object.is(value, -0),
    isPositiveZero: Object.is(value, 0),
  });
  // Known difference, pinned per arm: a NaN in the frontmatter. The SQL engines store it as null (JSON has no NaN); the Rust
  // engine member cannot convert a JavaScript NaN to a JSON number and refuses the whole page, with the message below. The
  // difference is held back as a follow-up work item (the Rust arm is not changed here). A -0 is compared across the arms:
  // every arm stores it as 0 and gives the page the same hash.
  const RUST_NAN_REFUSAL = 'refused: Error code=InvalidArg: Failed to convert js number to serde_json::Number';
  parityTest(
    'frontmatter -0 and NaN: each arm returns its own pinned answer (the SQL engines store NaN as null, Rust refuses it)',
    { methods: ['putPage', 'getPage'] },
    async (engine, backend) => {
      const zeroWritten = await settle(() => engine.putPage('notes/edge-negzero', page('Negative zero', { frontmatter: { neg_zero: -0, list: [-0, 1], nested: { neg_zero: -0 } } })));
      const zeroRead = await engine.getPage('notes/edge-negzero');
      const zeroFm = zeroRead?.frontmatter as Record<string, any> | undefined;
      // Stored, not refused (the same refusal on every arm would otherwise pass), and a negative zero is stored as 0.
      expect(typeof zeroWritten).not.toBe('string');
      expect(zeroRead).not.toBeNull();

      const nanInput = page('Numbers', { frontmatter: { nan: NaN, list: [NaN, 1], nested: { nan: NaN, deeper: [{ nan: NaN }] } } });
      const nanWritten = await settle(() => engine.putPage('notes/edge-numbers', nanInput));
      const nanRead = await engine.getPage('notes/edge-numbers');
      if (backend === 'rust') {
        expect({ backend, written: nanWritten, stored: nanRead !== null }).toEqual({ backend, written: RUST_NAN_REFUSAL, stored: false });
      } else {
        expect({ backend, stored: typeof nanWritten !== 'string' && nanRead !== null }).toEqual({ backend, stored: true });
        expect({ backend, frontmatter: nanRead?.frontmatter, hash: nanRead?.content_hash }).toEqual({
          backend, hash: contentHash(nanInput),
          frontmatter: { nan: null, list: [null, 1], nested: { nan: null, deeper: [{ nan: null }] } },
        });
      }
      return {
        written: typeof zeroWritten === 'string' ? zeroWritten : 'ok',
        found: zeroRead !== null,
        scalar: zeroFm && numberProbe(zeroFm.neg_zero),
        list: zeroFm && zeroFm.list?.map(numberProbe),
        nested: zeroFm && numberProbe(zeroFm.nested?.neg_zero),
        text: zeroFm && JSON.stringify(zeroFm),
        hash: zeroRead?.content_hash,
      };
    },
  );
  // Tags are stored, deduplicated and listed with the same text.
  parityTest(
    'tags with edge text are stored and listed the same on every arm',
    { methods: ['putPage', 'addTag', 'getTags'] },
    async (engine, backend) => {
      await engine.putPage('notes/edge-tags', page('Tags'));
      const results: Record<string, unknown> = {};
      for (const [label, text] of EDGE_TEXTS) results[label] = await settle(() => engine.addTag('notes/edge-tags', text));
      const tags = await engine.getTags('notes/edge-tags');
      // The one list that is compared as a set. getTags is `ORDER BY tag` (src/core/engine-sql/tags.ts), so its order is
      // the database's collation: Postgres under en_US.utf8 lists "Istanbul" after "half" and the Kelvin sign before "one",
      // which is not code-unit order (seen on this file's own run: the same tags, unsorted, differ between the Postgres
      // arm and the PGLite arm). PGLite and the Rust engine order by code unit, so those two arms must list them sorted.
      if (backend !== 'postgres') expect({ backend, tags: tags.map(units) }).toEqual({ backend, tags: [...tags].sort().map(units) });
      return { results, tags: tags.map(units).sort() };
    },
  );

  // Fact text and the confidence number.
  parityTest(
    'fact text and confidence edge values read back the same on every arm',
    { methods: ['putPage', 'insertFact', 'listFactsByEntity'] },
    async (engine) => {
      await engine.putPage('people/edge-fact', page('Fact Person', { type: 'person' }));
      const inserted: Record<string, unknown> = {};
      for (const [label, text] of EDGE_TEXTS) {
        const r = await settle(() => engine.insertFact({ fact: `fact ${text}`, source: 'parity', entity_slug: 'people/edge-fact' }, { source_id: 'default' }));
        inserted[label] = typeof r === 'string' ? r : r.status;
      }
      for (const [label, confidence] of [['negative zero', -0], ['NaN', NaN]] as Array<[string, number]>) {
        const r = await settle(() => engine.insertFact({ fact: `confidence ${label}`, source: 'parity', entity_slug: 'people/edge-fact', confidence }, { source_id: 'default' }));
        inserted[`confidence ${label}`] = typeof r === 'string' ? r : r.status;
      }
      // In the order the engine lists them (newest first, then id): the contract is an order, so it is not sorted here.
      const rows = await engine.listFactsByEntity('default', 'people/edge-fact', { activeOnly: false });
      return { inserted, rows: rows.map((r) => ({ fact: units(r.fact), confidence: Object.is(r.confidence, -0) ? '-0' : String(r.confidence) })) };
    },
  );

  // The NaN confidence of a fact is a CHECK violation on the SQL engines (confidence is a REAL between 0 and 1); the Rust
  // engine must raise the same error: the SQLSTATE 23514, the constraint and table it names, and the very message.
  parityTest(
    'a fact with a NaN confidence is refused with the same database error on every arm',
    { methods: ['putPage', 'insertFact', 'listFactsByEntity'] },
    async (engine) => {
      await engine.putPage('people/edge-nan', page('Nan Person', { type: 'person' }));
      const refused = await settle(() => engine.insertFact({ fact: 'confidence NaN', source: 'parity', entity_slug: 'people/edge-nan', confidence: NaN }, { source_id: 'default' }));
      const rows = await engine.listFactsByEntity('default', 'people/edge-nan', { activeOnly: false });
      // A refusal (a string, naming the CHECK constraint) with nothing stored, on every arm, not only equal across arms.
      expect(typeof refused).toBe('string');
      expect(String(refused)).toMatch(/23514|check constraint/i);
      expect(rows.length).toBe(0);
      return {
        refused,
        stored: rows.length,
      };
    },
  );

  // Link context text.
  parityTest(
    'link context with edge text is stored the same on every arm',
    { methods: ['putPage', 'addLink', 'getLinks'] },
    async (engine) => {
      await engine.putPage('notes/edge-from', page('From'));
      const results: Record<string, unknown> = {};
      for (const [i, [label, text]] of EDGE_TEXTS.entries()) {
        await engine.putPage(`notes/edge-to-${i}`, page(`To ${i}`));
        results[label] = await settle(() => engine.addLink('notes/edge-from', `notes/edge-to-${i}`, text, 'cites', 'manual'));
      }
      // In the order getLinks lists them (`ORDER BY l.id`, insertion order), so it is not sorted here.
      const links = await engine.getLinks('notes/edge-from');
      return { results, contexts: links.map((l) => [l.to_slug, units(l.context)]) };
    },
  );

  // Keyword search folds case and compatibility forms the same way on every arm.
  const queries: Array<[string, string, string]> = [
    ['Kelvin sign in the page, ASCII k in the query', `${KELVIN}elvin scale`, 'kelvin'],
    ['ASCII k in the page, Kelvin sign in the query', 'kelvin scale', `${KELVIN}elvin`],
    ['dotted capital I in the page', `${DOTTED_CAPITAL_I}stanbul guide`, 'istanbul'],
    ['dotted capital I in the query', 'istanbul guide', `${DOTTED_CAPITAL_I}stanbul`],
    ['NFC page, NFD query', `${NFC} menu`, NFD],
    ['NFD page, NFC query', `${NFD} menu`, NFC],
    ['BOM before the query word', 'plain word list', `${BOM}plain`],
    ['no-break space between query words', 'plain word list', `plain${NBSP}word`],
    ['next-line between query words', 'plain word list', `plain${NEL}word`],
    ['lone surrogate in the query', 'plain word list', `plain ${HIGH_SURROGATE}`],
  ];
  for (const [label, text, query] of queries) {
    parityTest(
      `keyword search: ${label}`,
      { methods: ['putPage', 'sealChunks', 'searchKeyword'] },
      async (engine) => {
        await seedPage(engine, { slug: 'notes/edge-search', input: page('Search', { compiled_truth: text }), chunks: [chunk(0, text)] });
        const found = await settle(() => engine.searchKeyword(query, { limit: 5 }));
        return typeof found === 'string' ? found : found.map((r) => [r.slug, units(r.chunk_text)]);
      },
    );
  }

  // Slugs with odd characters are accepted or refused the same way.
  const slugs: Array<[string, string]> = [
    ['BOM', `notes/${BOM}edge`],
    ['NEL', `notes/edge${NEL}x`],
    ['no-break space', `notes/edge${NBSP}x`],
    ['lone surrogate', `notes/edge${HIGH_SURROGATE}`],
  ];
  for (const [label, slug] of slugs) {
    parityTest(
      `slug with ${label}`,
      { methods: ['putPage', 'getPage'] },
      async (engine, backend) => {
        const written = await settle(() => engine.putPage(slug, page('Slug edge')));
        if (label === 'NEL') expect({ backend, code: recordedCode(written) }).toEqual({ backend, code: TYPED_CODE_PINS.invalid_slug[backend] });
        const byOriginal = await engine.getPage(slug);
        const byStored = typeof written === 'string' ? null : await engine.getPage(written.slug);
        return {
          stored: typeof written === 'string' ? written : units(written.slug),
          byOriginal: byOriginal && units(byOriginal.slug),
          byStored: byStored && units(byStored.slug),
        };
      },
    );
  }

  // The 1 MiB inline body boundary, in bytes. Each body is checked on what is stored, not on its length: the UTF-8 byte
  // count, a SHA-256 of the text read back, whether it is the very text that was written, and the page's content hash.
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
  const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;
  /** Text of exactly `bytes` UTF-8 bytes: numbered lines of mixed-width characters (so a same-length swap or a lost chunk shows), then ASCII filler, then a tail. */
  const bodyOfBytes = (bytes: number): string => {
    const tail = `~tail${ch(0xe9)}${ch(0x20ac)}${GRINNING_FACE}end`;
    const lines: string[] = [];
    let used = utf8Bytes(tail);
    for (let i = 0; used < bytes - 64; i++) {
      const line = `[${i}]${ch(0xe9)}${ch(0x20ac)}${GRINNING_FACE}\n`;
      lines.push(line);
      used += utf8Bytes(line);
    }
    return lines.join('') + 'x'.repeat(bytes - used) + tail;
  };
  const sizes: Array<[string, number, () => string]> = [
    ['one byte below the limit', PAGE_INLINE_MAX_BYTES - 1, () => bodyOfBytes(PAGE_INLINE_MAX_BYTES - 1)],
    ['exactly at the limit', PAGE_INLINE_MAX_BYTES, () => bodyOfBytes(PAGE_INLINE_MAX_BYTES)],
    ['one byte over the limit', PAGE_INLINE_MAX_BYTES + 1, () => bodyOfBytes(PAGE_INLINE_MAX_BYTES + 1)],
    ['two-byte characters at the limit', PAGE_INLINE_MAX_BYTES, () => ch(0xe9).repeat(PAGE_INLINE_MAX_BYTES / 2)],
    ['two-byte characters and one ASCII byte over the limit', PAGE_INLINE_MAX_BYTES + 1, () => ch(0xe9).repeat(PAGE_INLINE_MAX_BYTES / 2) + 'a'],
  ];
  for (const [label, expectedBytes, makeBody] of sizes) {
    parityTest(
      `body ${label} of the 1 MiB inline limit`,
      { methods: ['putPage', 'getPage'] },
      async (engine) => {
        const body = makeBody();
        expect(utf8Bytes(body)).toBe(expectedBytes);
        const written = await settle(() => engine.putPage('notes/edge-big', page('Big', { compiled_truth: body })));
        const read = await engine.getPage('notes/edge-big');
        // A write that was accepted leaves the page behind, so a page every arm lost cannot pass as an agreement.
        if (typeof written !== 'string') expect(read).not.toBeNull();
        const stored = read && read.body_storage !== 'segmented' ? read.compiled_truth : null;
        // An inline body is read back as written, so an identical truncation on every arm cannot pass.
        if (stored !== null) expect(stored === body).toBe(true);
        return {
          written: typeof written === 'string' ? written : 'ok',
          storage: read?.body_storage ?? 'inline',
          bodyBytes: stored === null ? (read?.body_bytes ?? null) : utf8Bytes(stored),
          bodyDigest: stored === null ? null : sha256(stored),
          matchesInput: stored === body,
          contentHash: read?.content_hash,
        };
      },
    );
  }
});

// The page purge guard and the content hash. A page's purge tombstone is its content hash, and each engine hashes a page its
// own way for two inputs (see `ownHash`): text with a lone surrogate half (the SQL engines hash the half, the Rust store the
// U+FFFD it stores) and tags that are not in the same order in UTF-16 code units and in UTF-8 bytes. Content purged under an
// arm's own hash must be refused on that arm when it is written again, and a page written with the hash its caller chose must
// not be refused for the hash of other text. What the Rust store does with a tombstone recorded under the SQL engines' hash
// for those inputs is a known difference held back as a follow-up work item, so the cases below name each arm's own hash.
describe('engine parity: purged content and the page hash', () => {
  const CASES: Array<[string, PageInput]> = [
    ['a lone surrogate half', page('Purge lone', { compiled_truth: `half ${HIGH_SURROGATE} pair` })],
    ['tags in byte order unlike code unit order', page('Purge tags', { tags: [ch(0xff21), GRINNING_FACE] })],
    ['plain text', page('Purge plain')],
  ];
  const purgeTarget = (engine: BrainEngine, backend: ParityBackend) =>
    backend === 'rust' ? (engine as unknown as { openStore(m: string): { brain: any } }).openStore('putPage').brain : (engine as any);

  for (const [label, input] of CASES) {
    parityTest(
      `content purged under its hash is refused when written again: ${label}`,
      { methods: ['putPage', 'getPage'] },
      async (engine, backend) => {
        await purgeTarget(engine, backend).upsertPagePurges({ sourceId: 'default', contentHashes: [ownHash(backend, input)], slug: 'notes/edge-purged', requestId: null });
        const written = await settle(() => engine.putPage('notes/edge-purged', input));
        const read = await engine.getPage('notes/edge-purged');
        expect({ backend, refused: typeof written === 'string' && written.includes('purged_content: this page content was purged') }).toEqual({ backend, refused: true });
        return { refused: true, stored: read !== null };
      },
    );
  }

  parityTest(
    'content purged with a negative zero in its frontmatter is refused when written again',
    { methods: ['putPage', 'getPage'] },
    async (engine, backend) => {
      // Every arm stores -0 as 0 and hashes it as 0, so the same hash purges it on every arm.
      const input = page('Purge negative zero', { frontmatter: { zero: -0 } });
      await purgeTarget(engine, backend).upsertPagePurges({ sourceId: 'default', contentHashes: [contentHash(input)], slug: 'notes/edge-purged-zero', requestId: null });
      const written = await settle(() => engine.putPage('notes/edge-purged-zero', input));
      const read = await engine.getPage('notes/edge-purged-zero');
      expect({ backend, refused: typeof written === 'string' && written.includes('purged_content: this page content was purged') }).toEqual({ backend, refused: true });
      return { refused: true, stored: read !== null };
    },
  );

  parityTest(
    'a page written with its own hash is not refused for the hash of the same text without the tags',
    { methods: ['putPage', 'getPage'] },
    async (engine, backend) => {
      // The importer hashes a page with its tags, then writes it without them. Purging the untagged page's content
      // must not refuse that other page, on any engine.
      const untagged = page('Purge own hash');
      const tagged = page('Purge own hash', { tags: ['a', 'b'] });
      await purgeTarget(engine, backend).upsertPagePurges({ sourceId: 'default', contentHashes: [ownHash(backend, untagged)], slug: 'notes/edge-own-hash', requestId: null });
      const written = await settle(() => engine.putPage('notes/edge-own-hash', { ...untagged, content_hash: contentHash(tagged) }));
      const read = await engine.getPage('notes/edge-own-hash');
      expect({ backend, refused: typeof written === 'string' }).toEqual({ backend, refused: false });
      expect(read?.content_hash).toBe(contentHash(tagged));
      return { stored: read !== null, hash: read?.content_hash };
    },
  );

  // Known difference, pinned per arm: the content hash of a page with a lone surrogate half or with tags in an order that is
  // not the same in code units and in bytes. Each arm stores its own hash (`ownHash`); the plain text case is the control
  // that every arm hashes alike. Held back as a follow-up work item; the Rust arm is not changed here.
  parityTest(
    'a page with a lone surrogate half or tags in byte order: each arm stores its own pinned content hash (the SQL engines hash the text as given, Rust hashes the U+FFFD and the tags in byte order)',
    { methods: ['putPage', 'getPage'] },
    async (engine, backend) => {
      const hashes: Record<string, string> = {};
      for (const [label, input] of CASES) {
        const slug = `notes/edge-hash-${label.length}`;
        await engine.putPage(slug, input);
        const read = await engine.getPage(slug);
        hashes[label] = read?.content_hash ?? 'missing';
        expect({ backend, label, hash: hashes[label] }).toEqual({ backend, label, hash: ownHash(backend, input) });
      }
      // The plain text agrees on every arm and is compared; the other two are pinned above.
      return { plain: hashes['plain text'] };
    },
  );
});

// Every case above must be COMPARED on the Rust arm, except the three named divergences (the Rust store's own typed code on
// an empty overwrite of a stored page and of a segmented page, and on a slug with a next-line character; test/rust-expected-divergence/typed-error-codes.tsv). A
// case that ends on a typed refusal, or on any other expected divergence, is not a comparison, so a refusal that replaced
// one (for example a member that started declining an input) would otherwise leave the file green with fewer checks.
// The counts are the number of cases in this file.
test('the Rust arm compares every edge-input case, refusing on none and diverging on exactly the three typed-code cases', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/edge-inputs.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged })
    .toEqual({ compared: 87, refused: 0, diverged: 3 });
});
