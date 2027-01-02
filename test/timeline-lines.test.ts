/**
 * Where a page's Timeline begins (#11927). The pages are shared with the Rust engine (`the_pages_of_both_engines` in gbrain-pages); every reader
 * on this side is asked with the same ones.
 */
import { describe, expect, test } from 'bun:test';
import pages from './fixtures/timeline-lines/pages.json';
import { insertBacklinkEntry } from '../src/commands/backlinks.ts';
import { FACTS_FENCE_BEGIN, renderFactsTable, replaceOrInsertFactsFence } from '../src/core/facts-fence.ts';
import { parseMarkdown, serializeMarkdown, splitBody } from '../src/core/markdown.ts';
import { SectionScanner } from '../src/core/markdown-sections.ts';
import { scanMarkdownString } from '../src/core/page-body/body-scan.ts';
import { StreamedTruthSentinelTracker } from '../src/core/streamed-timeline-sentinel.ts';
import { findTimelineSplitIndex, needsEmptyTimelineSentinel } from '../src/core/timeline-lines.ts';

const windows = (text: string) => text.replaceAll('\n', '\r\n');

describe('where the Timeline begins', () => {
  for (const { name, page, truth, timeline } of pages) test(name, () => {
    for (const end of [(text: string) => text, windows]) {
      const split = splitBody(end(page));
      expect({ truth: split.compiled_truth.trim(), timeline: split.timeline.trim() }).toEqual({ truth: end(truth), timeline: end(timeline) });
      for (const buffer of [undefined, 4]) {
        const scan = scanMarkdownString(end(page), 'notes/a.md', {}, buffer);
        if (scan.kind !== 'ok') throw new Error(scan.kind);
        const parsed = parseMarkdown(end(page), 'notes/a.md');
        expect(scan.text).toEqual({ compiled_truth: parsed.compiled_truth, timeline: parsed.timeline });
      }
      for (const size of [1, 7, 4096]) {
        const tracker = new StreamedTruthSentinelTracker(), bytes = Buffer.from(end(page));
        for (let at = 0; at < bytes.length; at += size) tracker.push(bytes.subarray(at, at + size));
        expect(tracker.finish()).toBe(needsEmptyTimelineSentinel(end(page)));
      }
    }
  });

  test('a saved page is read the same again', () => {
    for (const { page } of pages) {
      const { compiled_truth, timeline } = parseMarkdown(`---\ntitle: A\n---\n\n${page}`, 'notes/a.md');
      const again = parseMarkdown(serializeMarkdown({}, compiled_truth, timeline, { type: 'note', title: 'A', tags: [] }), 'notes/a.md');
      expect({ truth: again.compiled_truth, timeline: again.timeline }).toEqual({ truth: compiled_truth, timeline });
    }
  });
});

describe('who writes above the Timeline', () => {
  const example = '```md\n## Referenced by\n\n## Timeline\n```';

  test('a back-link goes above the Timeline and never into an example', () => {
    expect(insertBacklinkEntry(`# A\n\n${example}\n\nText.\n`, 0, '- new')).toBe(`# A\n\n${example}\n\nText.\n\n## Referenced by\n\n- new\n`);
    expect(insertBacklinkEntry(`# A\n\n${example}\n\n## Timeline\n\n- old\n`, 0, '- new'))
      .toBe(`# A\n\n${example}\n\n## Referenced by\n\n- new\n\n## Timeline\n\n- old\n`);
    expect(insertBacklinkEntry(`# A\n\n## Referenced by\n\n${'```\n## Notes\n```'}\n\n## Notes\n`, 0, '- new'))
      .toBe(`# A\n\n## Referenced by\n\n${'```\n## Notes\n```'}\n- new\n\n## Notes\n`);
  });

  test('a facts table goes above the mark below the fields', () => {
    const fact = { rowNum: 1, claim: 'a', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', active: true } as const;
    const page = '---\ntitle: A\n---\n## Timeline\n\nWords.\n\n---\n\n## Timeline\n\n- 2026-08-01: x\n';
    const out = replaceOrInsertFactsFence(page, renderFactsTable([fact]));
    expect(out.indexOf(FACTS_FENCE_BEGIN)).toBeGreaterThan(out.indexOf('Words.'));
    expect(out.indexOf(FACTS_FENCE_BEGIN)).toBeLessThan(out.indexOf('\n---\n\n## Timeline'));
  });
});

test('#12886: a mark that is only the first piece of a longer line ends no section', () => {
  const page = Buffer.from(`## Plans\n\nText.\n<!-- timeline -->${' '.repeat(2_000_000)}and more words\n\nLast.\n`);
  const scanner = new SectionScanner({ targetHeading: 'Plans' });
  for (let at = 0; at < page.length; at += 65_536) scanner.push(page.subarray(at, at + 65_536));
  const { sawTimeline, matches } = scanner.finish();
  expect(findTimelineSplitIndex(page.toString().split('\n'))).toBe(-1);
  expect(sawTimeline).toBe(false);
  expect(matches[0]!.endedAtTimeline).toBe(false);
});
