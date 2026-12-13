/**
 * BrainEngine parity: which claim metrics findTrajectory reads as `profile.<facet>` (round 24, D1). The SQL read leaves a
 * claim out when `claim_metric ~* '^\s*profile\.\s*(<facet>|size\.<item>)\s*$'`, so the spaces around and inside the label
 * are the regex class `\s` of the database, not JavaScript's trim.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a metric whose only padding is a byte-order mark (U+FEFF), a no-break space (U+00A0) or a figure space (U+2007)
 *    is an ordinary metric: findTrajectory returns its point. A metric padded with the Postgres space class (ASCII
 *    whitespace, U+2000-U+2006, U+2008-U+200A, U+2028, U+2029, U+205F, U+3000, and on Postgres U+1680) is a profile claim and
 *    is left out. A letter that only folds to a facet letter (the Kelvin sign U+212A, a dotted capital I) never matches.
 *  - Regression: the Rust member trimmed with JavaScript's trim, so U+FEFF and U+00A0 padding hid the point and a few
 *    Postgres spaces (U+0085 aside, which only PGLite counts) hid or showed it the other way round.
 *  - Named finding (PGLite differs from Postgres): PGLite 18.6 on its C.UTF-8 ctype counts U+0085 (next line) as `\s`;
 *    Postgres on en_US.utf8 (glibc) does not, and it counts U+1680 (ogham space mark), which PGLite does not. The Rust engine
 *    follows Postgres for this read, so the two characters are asserted per arm below.
 *  - Why existing coverage misses it: test/engine-parity/ops-r23-reads.test.ts probes only ASCII facet labels.
 *  - Seam: none. Facts are written with insertFact and read with findTrajectory.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ENTITY = 'people/profile-space-example';

/**
 * Writes one fact per metric, then reads the entity back: the labels whose point findTrajectory returns. Points are matched by
 * their fact text, not their metric, because a driver may drop a leading U+FEFF from the metric it hands back.
 */
async function keptMetrics(engine: BrainEngine, metrics: Record<string, string>): Promise<string[]> {
  const labels = Object.keys(metrics);
  for (const [i, label] of labels.entries()) {
    await engine.insertFact({
      entity_slug: ENTITY, source: 'mcp:remember', fact: `claim ${label}`, claim_metric: metrics[label], claim_value: i,
      valid_from: new Date(Date.UTC(2026, 0, 1 + i)), visibility: 'world',
    } as NewFact, { source_id: 'default' });
  }
  const points = await engine.findTrajectory({ entitySlug: ENTITY, remote: false, limit: 500 });
  const kept = new Set(points.map(p => p.text));
  return labels.filter(label => kept.has(`claim ${label}`));
}

describe('engine parity: profile metric space rules', () => {
  parityTest('findTrajectory reads a metric padded with U+FEFF, U+00A0 or U+2007 as an ordinary metric, and one padded with a Postgres space as a profile claim',
    { methods: ['insertFact', 'findTrajectory'] }, async engine => {
      const kept = await keptMetrics(engine, {
        plain: 'profile.diet',
        upper: 'PROFILE.Diet',
        asciiPadded: ' \t\n profile. \t diet \r\f',
        sizeItem: 'profile.size.shoe',
        sizeItemPadded: ' Profile. Size.Shoe\t',
        bomLead: '\uFEFFprofile.diet',
        bomTrail: 'profile.diet\uFEFF',
        nbspLead: '\u00A0profile.diet',
        nbspInner: 'profile.\u00A0diet',
        nbspTrail: 'profile.diet\u00A0',
        figureSpaceTrail: 'profile.diet\u2007',
        narrowNbspLead: '\u202Fprofile.diet',
        emSpaceLead: '\u2003profile.diet',
        hairSpaceTrail: 'profile.diet\u200A',
        zeroWidthSpaceLead: '\u200Bprofile.diet',
        lineSeparatorLead: '\u2028profile.diet',
        mediumSpaceTrail: 'profile.diet\u205F',
        ideographicLead: '\u3000profile.diet',
        kelvinItem: 'profile.size.\u212A',
        asciiItem: 'profile.size.k',
        dottedCapitalI: 'profile.\u0130nstruction',
        longS: 'profile.\u017Ftyle',
      });
      expect(kept).toEqual([
        'bomLead', 'bomTrail', 'nbspLead', 'nbspInner', 'nbspTrail', 'figureSpaceTrail', 'narrowNbspLead',
        'zeroWidthSpaceLead', 'kelvinItem', 'dottedCapitalI', 'longS',
      ]);
      return kept;
    });

  parityTest('findTrajectory counts U+0085 and U+1680 as profile padding the way Postgres does (PGLite differs on both)',
    { methods: ['insertFact', 'findTrajectory'] }, async (engine, backend) => {
      const kept = await keptMetrics(engine, { nextLineLead: '\u0085profile.diet', nextLineTrail: 'profile.diet\u0085', ogham: '\u1680profile.diet' });
      // Named finding: PGLite (C.UTF-8) treats U+0085 as `\s` and U+1680 as not; Postgres (en_US.utf8, glibc) the other way round.
      expect(kept).toEqual(backend === 'pglite' ? ['ogham'] : ['nextLineLead', 'nextLineTrail']);
      return ['nextLineLead', 'nextLineTrail'];
    });
});
