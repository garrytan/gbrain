import sys
# Adds the broader edge-input cases to the (ASCII-only) parity file.
p = sys.argv[1]
s = open(p, encoding='utf-8').read()

s = s.replace(
"""import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
""",
"""import { PAGE_INLINE_MAX_BYTES } from '../../src/core/page-size-policy.ts';
import { parityArms, pick } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';
""")

s = s.replace(
"""const DOTTED_CAPITAL_I = ch(0x130);
""",
"""const DOTTED_CAPITAL_I = ch(0x130);
const KELVIN = ch(0x212a);
const HIGH_SURROGATE = ch(0xd800);
const LOW_SURROGATE = ch(0xdc00);
const NFC = 'caf' + ch(0xe9);
const NFD = 'cafe' + ch(0x301);

/** One edge text per label, used in titles, bodies, tags, fact text and link context. */
const EDGE_TEXTS: Array<[string, string]> = [
  ['leading BOM', `${BOM}start`],
  ['trailing BOM', `end${BOM}`],
  ['NEL', `one${NEL}two`],
  ['no-break space', `one${NBSP}two${NBSP}`],
  ['dotted capital I', `Istanbul ${DOTTED_CAPITAL_I}stanbul`],
  ['Kelvin sign', `${KELVIN}elvin`],
  ['lone high surrogate', `half ${HIGH_SURROGATE} pair`],
  ['lone low surrogate', `half ${LOW_SURROGATE} pair`],
  ['NFC', NFC],
  ['NFD', NFD],
];

/** The value, or the refusal's message: an engine that refuses odd input must refuse it on every arm. */
async function settle<T>(run: () => Promise<T>): Promise<T | string> {
  try {
    return await run();
  } catch (e) {
    return `refused: ${(e as Error).message}`;
  }
}

/** Code units of a string, so a lone surrogate or a lost BOM shows in the diff instead of vanishing. */
const units = (text: string | null | undefined) =>
  text == null ? text : Array.from(text, (c) => c.charCodeAt(0).toString(16)).join(' ');
""")

assert s.rstrip().endswith("});")
s = s.rstrip()[:-3]
s += r"""
  // Page text comes back unchanged (titles, body, timeline), or every arm refuses it.
  for (const [label, text] of EDGE_TEXTS) {
    parityTest(
      `page text round-trips: ${label}`,
      { methods: ['putPage', 'getPage'] },
      async (engine) => {
        const written = await settle(() => engine.putPage('notes/edge-text', page(text, { compiled_truth: text, timeline: `- 2026-01-01 | ${text}` })));
        if (typeof written === 'string') return written;
        const read = await engine.getPage('notes/edge-text');
        return read && { ...pick(read, ['slug', 'content_hash']), title: units(read.title), body: units(read.compiled_truth), timeline: units(read.timeline) };
      },
    );
  }

  // Frontmatter values and keys: integer-like keys, -0, NaN and odd text keys.
  parityTest(
    'frontmatter keeps integer-like keys, -0, NaN and odd text keys the same on every arm',
    { methods: ['putPage', 'getPage'] },
    async (engine) => {
      const frontmatter = { '10': 'ten', '2': 'two', b: 'bee', [`${BOM}key`]: 'bom key', [`k${NEL}`]: 'nel key', [`${KELVIN}`]: 'kelvin key', neg_zero: -0, not_a_number: NaN, list: [-0, NaN, '10'] };
      const written = await settle(() => engine.putPage('notes/edge-frontmatter', page('Frontmatter', { frontmatter })));
      if (typeof written === 'string') return written;
      const read = await engine.getPage('notes/edge-frontmatter');
      const fm = read!.frontmatter;
      return { keys: Object.keys(fm).map(units), text: JSON.stringify(fm), negZeroIsNegative: Object.is(fm.neg_zero, -0), hash: read!.content_hash };
    },
  );

  // Tags are stored, deduplicated and listed with the same text.
  parityTest(
    'tags with edge text are stored and listed the same on every arm',
    { methods: ['putPage', 'addTag', 'getTags'] },
    async (engine) => {
      await engine.putPage('notes/edge-tags', page('Tags'));
      const results: Record<string, unknown> = {};
      for (const [label, text] of EDGE_TEXTS) results[label] = await settle(() => engine.addTag('notes/edge-tags', text));
      const tags = await engine.getTags('notes/edge-tags');
      return { results, tags: tags.map(units) };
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
      const rows = await engine.listFactsByEntity('default', 'people/edge-fact', { activeOnly: false });
      return { inserted, rows: rows.map((r) => ({ fact: units(r.fact), confidence: Object.is(r.confidence, -0) ? '-0' : String(r.confidence) })).sort((a, b) => (a.fact! < b.fact! ? -1 : 1)) };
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
      const links = await engine.getLinks('notes/edge-from');
      return { results, contexts: links.map((l) => [l.to_slug, units(l.context)]).sort() };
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
    ['dotted capital I', `notes/${DOTTED_CAPITAL_I}edge`],
    ['Kelvin sign', `notes/${KELVIN}edge`],
    ['lone surrogate', `notes/edge${HIGH_SURROGATE}`],
    ['NFD', `notes/${NFD}`],
  ];
  for (const [label, slug] of slugs) {
    parityTest(
      `slug with ${label}`,
      { methods: ['putPage', 'getPage'] },
      async (engine) => {
        const written = await settle(() => engine.putPage(slug, page('Slug edge')));
        if (typeof written === 'string') return written;
        const read = await engine.getPage(slug);
        return read && units(read.slug);
      },
    );
  }

  // The 1 MiB inline body boundary: exactly PAGE_INLINE_MAX_BYTES and one byte more.
  for (const [label, extra] of [['at the limit', 0], ['one byte over', 1]] as Array<[string, number]>) {
    parityTest(
      `body ${label} of the 1 MiB inline limit`,
      { methods: ['putPage', 'readStoredBodyBytes', 'getPage'] },
      async (engine) => {
        const body = 'a'.repeat(PAGE_INLINE_MAX_BYTES + extra);
        const written = await settle(() => engine.putPage('notes/edge-big', page('Big', { compiled_truth: body })));
        if (typeof written === 'string') return written;
        const stored = await engine.readStoredBodyBytes('notes/edge-big', 'default');
        const read = await settle(() => engine.getPage('notes/edge-big'));
        return { stored, storage: typeof read === 'string' ? read : read?.body_storage ?? 'inline', bytes: typeof read === 'string' ? null : read?.body_bytes ?? null };
      },
    );
  }
});
"""
open(p, 'w', encoding='utf-8').write(s)
