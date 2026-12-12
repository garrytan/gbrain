/**
 * BrainEngine parity: which page bodies count as blank for the empty-overwrite guard.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `putPage` refuses a blank body over a page that has content (unless the caller passes
 *    `allowEmptyOverwrite`), and "blank" means what JavaScript `String.prototype.trim` calls empty
 *    (`isBlankBody`, src/core/utils.ts) on every engine arm. U+FEFF (a byte-order mark) is blank; U+0085
 *    (next line) is not.
 *  - Regression: Rust `str::trim` has the opposite verdict for those two characters, so a body of only a
 *    BOM silently overwrote real content on a Rust brain (data loss), while a body of only U+0085 was refused.
 *  - Why existing coverage misses it: the empty-overwrite cases (test/put-page-empty-overwrite-guard.test.ts,
 *    the engine-parity case in test/e2e/engine-parity.test.ts) use '' and ASCII whitespace, where every rule agrees.
 *  - Seam: none. Real engines, typed methods only.
 *  - Every odd character is built with String.fromCharCode so the source stays ASCII.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { flipInput, pageMeta, segmentText, stageGeneration } from '../helpers/page-body-fixtures.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const ch = (code: number) => String.fromCharCode(code);
/** Code units of a string, so an odd character shows in a diff instead of vanishing. */
const units = (text: string | null | undefined) =>
  text == null ? text : Array.from(text, (c) => c.charCodeAt(0).toString(16)).join(' ');

const NOTE = { type: 'note' as const, title: 'Blank body', timeline: '' };
const REFUSAL = /^putPage: refusing to overwrite non-empty page 'notes\/blank-body'/;

/** The write's outcome as a comparable value: the refusal's kind (not its size wording) or `written`. */
async function overwrite(engine: BrainEngine, body: string): Promise<string> {
  try {
    await engine.putPage('notes/blank-body', { ...NOTE, compiled_truth: body });
    return 'written';
  } catch (e) {
    const message = (e as Error).message;
    return REFUSAL.test(message) ? 'refused: empty overwrite' : `refused: ${message}`;
  }
}

describe('engine parity: JavaScript whitespace decides a blank body', () => {
  // Blank for JavaScript (WhiteSpace and LineTerminator), so a write over 'kept' is refused.
  const blank: Array<[string, string]> = [
    ['U+FEFF byte-order mark', ch(0xfeff)],
    ['byte-order mark between spaces', ` ${ch(0xfeff)} \n`],
    ['no-break space', ch(0xa0)],
    ['line separator', ch(0x2028)],
    ['paragraph separator', ch(0x2029)],
    ['ideographic space', ch(0x3000)],
    ['vertical tab and form feed', `${ch(0x0b)}${ch(0x0c)}`],
  ];
  for (const [label, body] of blank) {
    parityTest(
      `a body of only ${label} is refused over a page with content, and the content stays`,
      { methods: ['putPage', 'getPage'] },
      async (engine) => {
        await engine.putPage('notes/blank-body', { ...NOTE, compiled_truth: 'kept' });
        const outcome = await overwrite(engine, body);
        const after = await engine.getPage('notes/blank-body');
        expect(outcome).toBe('refused: empty overwrite');
        expect(after?.compiled_truth).toBe('kept');
        return { outcome, after: units(after?.compiled_truth) };
      },
    );
  }

  // Not blank for JavaScript, so the write goes through and replaces the content.
  const content: Array<[string, string]> = [
    ['U+0085 next line', ch(0x85)],
    ['zero-width space', ch(0x200b)],
    ['Mongolian vowel separator', ch(0x180e)],
  ];
  for (const [label, body] of content) {
    parityTest(
      `a body of only ${label} is content, so it replaces a page with content`,
      { methods: ['putPage', 'getPage'] },
      async (engine) => {
        await engine.putPage('notes/blank-body', { ...NOTE, compiled_truth: 'kept' });
        const outcome = await overwrite(engine, body);
        const after = await engine.getPage('notes/blank-body');
        expect(outcome).toBe('written');
        expect(units(after?.compiled_truth)).toBe(units(body));
        return { outcome, after: units(after?.compiled_truth) };
      },
    );
  }

  // The same rule on the page that already exists: a stored U+0085 is content, so an empty body over it is refused.
  parityTest(
    'a stored body of only U+0085 is content, so an empty body over it is refused',
    { methods: ['putPage', 'getPage'] },
    async (engine) => {
      await engine.putPage('notes/blank-body', { ...NOTE, compiled_truth: ch(0x85) });
      const outcome = await overwrite(engine, '');
      const after = await engine.getPage('notes/blank-body');
      expect(outcome).toBe('refused: empty overwrite');
      return { outcome, after: units(after?.compiled_truth) };
    },
  );

  // A stored body of only whitespace is blank, so an empty body over it is no loss.
  parityTest(
    'a stored body of only a no-break space is blank, so an empty body over it is written',
    { methods: ['putPage', 'getPage'] },
    async (engine) => {
      await engine.putPage('notes/blank-body', { ...NOTE, compiled_truth: ch(0xa0) });
      const outcome = await overwrite(engine, '');
      const after = await engine.getPage('notes/blank-body');
      expect(outcome).toBe('written');
      return { outcome, after: units(after?.compiled_truth) };
    },
  );

  // A segmented body is stored out of line (the page's body columns are empty), so the guard counts it by size.
  parityTest(
    'a body of only U+FEFF is refused over a segmented page, which keeps its body',
    { methods: ['putPage', 'createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts',
      'stageManifestRows', 'flipBodyGeneration', 'setBodyStagingState', 'readPageSnapshot'] },
    async (engine) => {
      const texts = [segmentText('# Intro\nfirst segment\n'), segmentText('## Rest\nsecond segment\n')];
      const { id: pageId } = await engine.createSegmentedPageShell('notes/blank-body', pageMeta(), { sourceId: 'default' });
      const staged = await stageGeneration(engine, { pageId, slug: 'notes/blank-body', genFrom: 1, texts, sourceId: 'default' });
      // Not `publishSegmentedPage`: it flips inside `transaction`, which the Rust engine refuses, so the case would never reach the guard.
      await engine.flipBodyGeneration(flipInput(pageId, 0, staged.stagingId, texts));
      await engine.setBodyStagingState(staged.stagingId, 'committed');
      const before = await engine.readPageSnapshot('notes/blank-body', { sourceId: 'default' });
      const outcome = await overwrite(engine, ch(0xfeff));
      const after = await engine.readPageSnapshot('notes/blank-body', { sourceId: 'default' });
      expect(before).not.toBeNull();
      expect(outcome).toBe('refused: empty overwrite');
      // A refused write changes nothing, so the page keeps its revision.
      expect(after?.revision).toBe(before!.revision);
      return { outcome, unchanged: after?.revision === before!.revision };
    },
  );
});
