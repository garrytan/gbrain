/**
 * BrainEngine parity — edge text and number inputs.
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
 *  - Seam: none. Real engines, typed methods only.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { PageInput } from '../../src/core/types.ts';
import { PAGE_INLINE_MAX_BYTES } from '../../src/core/page-size-policy.ts';
import { parityArms, pick } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

function page(title: string, extra: Partial<PageInput> = {}): PageInput {
  return { type: 'note', title, compiled_truth: `${title} body`, timeline: '', ...extra };
}

const BOM = '﻿';
const NEL = '\u0085';
const NBSP = ' ';

/**
 * Attendance origins: a source page whose frontmatter `subtype` is "meeting" may author
 * person --attended--> origin links; anything else is refused. JavaScript `trim` removes
 * U+FEFF and U+00A0 and keeps U+0085, so the engines must decide the same way.
 */
async function attendanceVerdict(
  engine: BrainEngine,
  origin: { type: string; slug: string; frontmatter: Record<string, unknown> },
): Promise<string> {
  await engine.putPage('people/edge-person', page('Edge Person', { type: 'person' }));
  await engine.putPage(origin.slug, page(origin.slug, { type: origin.type, frontmatter: origin.frontmatter }));
  const snap = await engine.readPageSnapshot(origin.slug, { sourceId: 'default' });
  expect(snap).not.toBeNull();
  try {
    const result = await engine.replaceDerivedLinks(
      { slug: origin.slug, sourceId: 'default', expectedRevision: snap!.revision, sourceIncarnation: snap!.sourceIncarnation },
      [{ from_slug: 'people/edge-person', to_slug: origin.slug, link_type: 'attended', link_source: 'frontmatter', origin_slug: origin.slug }],
    );
    return `accepted ${JSON.stringify(result)}`;
  } catch (e) {
    return `refused: ${(e as Error).message}`;
  }
}

describe('engine parity: edge inputs', () => {
  const subtypes: Array<[string, string]> = [
    ['plain', 'meeting'],
    ['padded with ASCII spaces', '  Meeting  '],
    ['leading BOM', `${BOM}meeting`],
    ['trailing BOM', `meeting${BOM}`],
    ['leading NEL', `${NEL}meeting`],
    ['trailing NEL', `meeting${NEL}`],
    ['leading no-break space', `${NBSP}meeting`],
    ['trailing line separator', 'meeting '],
    ['ideographic space', '　call　'],
    ['dotted capital I inside', 'transcrİpt'],
  ];
  for (const [label, subtype] of subtypes) {
    parityTest(
      `attendance origin: source subtype ${label}`,
      { methods: ['replaceDerivedLinks', 'readPageSnapshot', 'putPage'] },
      async (engine) => attendanceVerdict(engine, { type: 'source', slug: 'sources/edge-origin', frontmatter: { subtype } }),
    );
  }

  // Stored text comes back byte for byte (the content hash is a function of the stored text).
  for (const [label, text] of EDGE_TEXTS) {
    parityTest(
      `page text round-trips: ${label}`,
      { methods: ['putPage', 'getPage'] },
      async (engine) => {
        const written = await settle(() => engine.putPage('notes/edge-text', page(text, { compiled_truth: text, timeline: `- 2026-01-01 | ${text}` })));
        if (typeof written === 'string') return written;
        const read = await engine.getPage('notes/edge-text');
        return read && pick(read, ['slug', 'title', 'compiled_truth', 'timeline', 'content_hash']);
      },
    );
  }
});
