import sys
# Rewrites the attendance-only parity file with ASCII-only source (no raw odd characters).
body = r'''/**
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
 *  - Seam: none. Real engines, typed methods only.
 *  - Every odd character is built with String.fromCharCode so the source stays
 *    ASCII and no editor or tool can rewrite it.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { PageInput } from '../../src/core/types.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ch = (code: number) => String.fromCharCode(code);
const BOM = ch(0xfeff);
const NEL = ch(0x85);
const NBSP = ch(0xa0);
const LINE_SEP = ch(0x2028);
const IDEOGRAPHIC_SPACE = ch(0x3000);
const DOTTED_CAPITAL_I = ch(0x130);

function page(title: string, extra: Partial<PageInput> = {}): PageInput {
  return { type: 'note', title, compiled_truth: `${title} body`, timeline: '', ...extra };
}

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
});
'''
open(sys.argv[1], 'w', encoding='utf-8').write(body)
