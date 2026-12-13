/**
 * Contract: putPage refuses to replace a live, non-empty page with a blank body unless allowEmptyOverwrite is passed.
 * "Blank" is JavaScript's String.prototype.trim() rule (isBlankBody, src/core/utils.ts), which the SQL engines apply
 * (src/core/engine-sql/pages.ts). Every arm must keep or refuse exactly as PGLite and Postgres do, for bodies made of
 * characters the JavaScript and Rust whitespace rules disagree on: U+FEFF (JavaScript whitespace, not Unicode
 * White_Space) and U+0085 (Unicode White_Space, not JavaScript whitespace).
 *
 * Red test only: the fix waits for a ruling.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ORIGINAL = 'Real content that a blank write must not replace.';

for (const [label, body] of [
  ['a byte order mark', '\uFEFF'],
  ['a next-line control', '\u0085'],
  ['a byte order mark, a next-line control and a space', '\uFEFF\u0085 '],
  ['the empty string (control)', ''],
  ['one space (control)', ' '],
] as const) {
  parityTest(`putPage over a non-empty page with ${label} keeps or refuses as SQL does`, {
    methods: ['putPage', 'getPage'],
  }, async engine => {
    await engine.putPage('notes/guarded', { type: 'note', title: 'Guarded', compiled_truth: ORIGINAL });
    const outcome = await engine.putPage('notes/guarded', { type: 'note', title: 'Guarded', compiled_truth: body }).then(
      () => 'written',
      (error: Error) => (/refusing to overwrite non-empty page/.test(error.message) ? 'refused' : `error: ${error.message}`),
    );
    const page = await engine.getPage('notes/guarded');
    // Only whether the original body survived: PGLite returns a stored leading U+FEFF without it while Postgres
    // keeps it, a separate storage difference this guard case does not judge.
    const stored = page?.compiled_truth === ORIGINAL ? 'original' : 'replaced';
    // isBlankBody's rule: refused exactly when JavaScript's trim() leaves nothing, and then the page keeps its body.
    const blank = body.trim() === '';
    expect(outcome).toBe(blank ? 'refused' : 'written');
    if (blank) expect(stored).toBe('original');
    else expect(stored).toBe('replaced');
    return { outcome, stored };
  });
}
