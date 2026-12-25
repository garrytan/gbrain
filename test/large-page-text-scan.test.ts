/**
 * Reading a large page takes time in step with its length and gives the same result as the regexes.
 *
 * Authoring gate:
 * 1. Protects: import, sync and the autopilot sweep read every page in one synchronous call. One page
 *    must not hold the others up, and no link, relationship cue or prose count may change.
 * 2. Fails when: a scanner over src/core/text-scan.ts skips or adds a match, captures something else,
 *    or rereads the text.
 * 3. Existing coverage (link-extraction*, link-temporal-evidence, content-sanity) pins hand-picked
 *    short text, with no time limit.
 * 4. Seam: __setScanLimitForTests turns the time limit off, so a slow read is measured instead of stopped. The regexes
 *    the scanners are compared with are the ones they run.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { extractEntityRefs, extractMarkdownLinks, extractPageLinks, parseTimelineEntries, type SlugResolver } from '../src/core/link-extraction.ts';
import * as patterns from '../src/core/link-patterns.ts';
import { assessProse } from '../src/core/content-sanity.ts';
import { deriveTemporalEvidence, narrativeRefs } from '../src/core/link-temporal-evidence.ts';
import * as prose from '../src/core/prose-patterns.ts';
import { parseLineGrammar, stripTrailingCitation } from '../src/core/line-grammar.ts';
import { rangeTester } from '../src/core/machine-sections.ts';
import { __setScanLimitForTests, restOfLine } from '../src/core/text-scan.ts';
import { supersededInlineCitationEntries } from '../src/core/timeline-citations.ts';
import { extractTimelineFromContent } from '../src/core/timeline-extract.ts';

const LIMIT_MS = 3_000;
beforeAll(() => __setScanLimitForTests(Infinity));
afterAll(() => __setScanLimitForTests(null));
const resolver = { resolve: async () => null, resolveBasenameMatches: async () => [] } as unknown as SlugResolver;

const dated = (text: string) => deriveTemporalEvidence({ slug: 'people/example', compiled_truth: '', timeline: `- **2026-03-01** | ${text}.`, frontmatter: {} },
  [{ from_slug: 'people/example', to_slug: 'companies/acme-example', link_type: 'works_at' }]);

async function timed(text: string): Promise<number> {
  const start = performance.now();
  extractEntityRefs(text);
  extractMarkdownLinks(text);
  assessProse(text);
  narrativeRefs(text);
  dated(text);
  await extractPageLinks('meetings/example', text, { type: 'meeting' }, 'meeting', resolver, { globalBasename: true });
  return performance.now() - start;
}

function ordinaryPage(sections: number): string {
  return Array.from({ length: sections }, (_, i) => [
    `## Week ${i}`,
    `Met [Alice Example ${i}](people/alice-example-${i}) and [[people/bob-example-${i}|Bob]] about [[companies/acme-example-${i}]].`,
    `Notes are in [the file](./notes-${i}.md#agenda), [[shared:topics/plan-${i}|the plan]] and [[Loose Note ${i}]].`,
    `See concepts/pricing-${i} too, [a site](https://example.com/${i}), an [aside] (not a link), array[${i}] and [see [[inner-${i}]]](projects/x-${i}.md).`,
    `> quoted [text] with a half-open [bracket and a stray ]] or [[ here`,
    '',
  ].join('\n')).join('\n');
}

describe('time grows with the length of the text', () => {
  test('a large ordinary page, with every link on it', async () => {
    const page = ordinaryPage(1_500);
    expect(page.length).toBeGreaterThan(500_000);
    expect(await timed(page)).toBeLessThan(LIMIT_MS * 3);
    const refs = extractEntityRefs(page);
    for (const i of [0, 777, 1_499]) {
      expect(refs.filter(r => new RegExp(`(?<!\\d)${i}$`).test(r.slug)).map(r => r.slug)).toEqual([
        `people/alice-example-${i}`, `notes-${i}`, `topics/plan-${i}`,
        `people/bob-example-${i}`, `companies/acme-example-${i}`, `Loose Note ${i}`]);
    }
    expect(refs).toHaveLength(1_500 * 6);
    expect(extractMarkdownLinks(page).filter(l => l.relTarget.endsWith('notes-777.md')).map(l => l.relTarget)).toEqual(['./notes-777.md']);
  }, 60_000);

  const slow: Array<[string, (text: string) => unknown]> = [
    ['links', text => { extractEntityRefs(text); }], ['prose', assessProse], ['cues', narrativeRefs], ['dated cues', dated]];
  test.each(slow)('%s on one long line', (name, read) => {
    const start = performance.now();
    read('['.repeat(name === 'links' ? 4_000 : 100_000));
    expect(performance.now() - start).toBeLessThan(LIMIT_MS);
  }, 120_000);

  test.each(['[', '[[', '[a', '](', ']]', '[a](', '[a](b/', '[a](b/c#', '[a](./', '[a](x.md#', '[a](x.md ', '[[a|', '[[a#', '[[people/', '[[wiki:a',
    '[[x]](', '[a [[x]]', '[a [[x]] b](', 'a-', 'a/', '-/', 'a/b ', '[x](people/a) ', '[[people/a]] ',
    '![', '![](', '[](', '<a', '<a ', 'Started a_b [', 'Started a_b [[', '[[a]](', '[](b ', '[a](b ', '[a](b "', '[a](b "c" ', '[a]( ', '[a\n', '[[a\n', '|', '```', '~~~', '`', '<!--- gbrain:facts:begin -->', '<!--- gbrain:facts:end --><!--- gbrain:takes:begin -->'])('a page of 100,000 characters: %#', async token => {
    expect(await timed(token.repeat(Math.ceil(100_000 / token.length)))).toBeLessThan(LIMIT_MS);
  }, 60_000);
});

describe('a page made of a few long parts', () => {
  let N = 300_000;
  const line = '- **2026-03-01** | ';
  const fill = (part: string, share = 1) => part.repeat(Math.floor(N * share / part.length));
  const growing = () => { let out = '`` '; for (let run = 3; out.length < N / 5; run++) out += `${'`'.repeat(run)} `; return out; };
  const texts = [
    `${line}${fill('Started a_b [')}]] [[companies/ab]]`, `${line}${fill('Started a_b [')}]() [[companies/ab]]`,
    `${line}${fill('left [[companies/ab]] ')}`, `${line}a${fill(' ')}b`, fill('### 2026-01-01 - a\n'),
    `- a\n${fill('<!---->', 0.4)}\n${fill('a\n', 0.6)}`, `${fill('# links\n', 0.4)}# normal\n${fill('companies/ab ', 0.6)}`,
    fill('companies/ab ', 0.5) + fill('hello world ', 0.5), fill('[[companies/ab]] ', 0.5) + fill('hello world ', 0.5),
    `[Source: a, 2026-01-01] ${fill('[Source:')}`, fill('[Source:'), `${fill('[Source:')}]`,
    `-${fill(' ', 0.5)}${fill('---\r', 0.5)}`,
  ];
  // Rereading these costs less per character, so only a longer page tells it from one read.
  N = 2_000_000;
  const longer = [
    growing() + fill("`a' ", 0.8), fill('- works_at [[companies/ab]]\n'), `- ${fill('[source:')}`, `- ${fill('[source:')}]`,
    fill('###\t2026-01-01 - a\n'), fill('### 2026-01-01 - a\r'),
  ];
  const cases = [...texts.map((text, i) => [`300,000 characters: ${i}`, text, LIMIT_MS] as const), ...longer.map((text, i) => [`2,000,000 characters: ${i}`, text, 3 * LIMIT_MS] as const)];
  test.each(cases)('%s', async (_name, text, limitMs) => {
    const start = performance.now();
    for (const type of ['person', 'note'] as const) {
      await extractPageLinks('people/example', text, { type }, type, resolver, { globalBasename: true });
    }
    deriveTemporalEvidence({ slug: 'people/example', compiled_truth: text, timeline: '', frontmatter: {} },
      [{ from_slug: 'people/example', to_slug: 'companies/ab', link_type: 'works_at' }]);
    parseTimelineEntries(text);
    extractTimelineFromContent(text, 'people/example');
    supersededInlineCitationEntries(text);
    parseLineGrammar(text, { explainGuards: true });
    expect(performance.now() - start).toBeLessThan(limitMs);
  }, 120_000);
});

describe('every scanner finds exactly what its regex finds', () => {
  const pairs: Array<[string, RegExp, (text: string) => Iterable<RegExpExecArray>]> = [
    ['markdown link', patterns.ENTITY_REF_RE, patterns.entityRefMatches],
    ['same-directory link', patterns.SAME_DIR_MD_RE, patterns.sameDirMatches],
    ['file link', patterns.FILE_LINK_RE, patterns.fileLinkMatches],
    ['wikilink', patterns.WIKILINK_RE, patterns.wikilinkMatches],
    ['qualified wikilink', patterns.QUALIFIED_WIKILINK_RE, patterns.qualifiedWikilinkMatches],
    ['generic wikilink', patterns.WIKILINK_GENERIC_RE, patterns.genericWikilinkMatches],
    ['file wikilink', patterns.FILE_WIKILINK_RE, patterns.fileWikilinkMatches],
    ['wikilink in a label', patterns.MARKDOWN_LABEL_WIKILINK_RE, patterns.labelWikilinkMatches],
    ['wikilink span', patterns.WIKILINK_SPAN_RE, patterns.wikilinkSpanMatches],
    ['bare path', patterns.BARE_PATH_RE, patterns.barePathMatches],
    ['cue link', patterns.CUE_MD_LINK_RE, patterns.cueMarkdownLinkMatches],
    ['cue wikilink', patterns.CUE_WIKILINK_RE, patterns.cueWikilinkMatches],
    ['cue span', patterns.CUE_SPAN_RE, patterns.cueSpanMatches],
    ['explicit cue', patterns.EXPLICIT_CUE_RE, patterns.explicitCueMatches],
    ['image', prose.MD_IMAGE_RE, prose.imageMatches],
    ['prose link', prose.MD_LINK_RE, prose.linkMatches],
    ['tag', prose.HTML_TAG_RE, prose.htmlTagMatches],
    ['managed fence', prose.GBRAIN_FENCE_RE, prose.gbrainFenceMatches],
  ];
  const tokens = [
    ['[', '[[', ']', ']]', '](', '(', ')', '|', '#', '\n', ' ', '.md', '/', '../', './', 'people/', 'a', 'b-c', 'wiki:', ':', 'A', '_', 'é'],
    ['[[', ']]', '|', '#', 'people/', 'a', '\n', '[', ']', 'wiki:', '.md'],
    ['[a](', '[', 'a', '](', '.md)', '.md#', '.md', './', '../', '/', ')', ':', 'ops/'],
    ['[', '[[', ']]', ']', '](', 'x)', 'a', '\n', '(', 'people/a.md)'],
    ['a', 'b', '/', '-', '_', 'A', ' ', 'é', '1', '//', 'a/b'],
    ['[a](b', '[', ']', '](', '!', '![', 'a', ')', '"', ' "', ' ', '\n', '\t', '"c")', '(', '|'],
    ['Started ', 'Ended', 'Started works_at [', '\n', ' ', 'a_b', '[[', '[', ']]', ']', '](', 'a', ')', '|', '[[a]]', '[x](a)'],
    ['<', '</', '<a', '<A ', 'a', '1', '>', '<!--', '-->', ' ', '\n', '[', '](', ')'],
    ['<!--- gbrain:facts:begin -->', '<!--- gbrain:facts:end -->', '<!--- gbrain:takes:begin -->', '<!--- gbrain:takes:end -->', 'a', '\n'],
  ];
  let state = 13_348;
  const next = (below: number) => {
    state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
  const texts = Array.from({ length: 20_000 }, (_, i) =>
    Array.from({ length: 1 + next(24) }, () => tokens[i % tokens.length]![next(tokens[i % tokens.length]!.length)]).join(''));
  texts.push(ordinaryPage(20));
  const shape = (matches: Iterable<RegExpExecArray>) => Array.from(matches, m => [m.index, ...m]);

  test.each(pairs)('%s', (_name, regex, scan) => {
    let found = 0;
    for (const text of texts) {
      const expected = shape(text.matchAll(regex));
      found += expected.length;
      const actual = shape(scan(text));
      if (JSON.stringify(actual) !== JSON.stringify(expected)) expect({ text, actual }).toEqual({ text, actual: expected });
    }
    expect(found).toBeGreaterThan(30);
  });

  test('the rest of a line', () => {
    const regex = /^\s*(?:-\s*)?\*\*(\d)\*\*\s*([|\-–—]+)\s*(.+?)\s*$/;
    const line = restOfLine(regex);
    const parts = ['- ', '**1**', ' ', '|', '-', '–', 'a', '\r', '\u2028', '\t', '\u00a0'];
    let found = 0;
    for (let i = 0; i < 40_000; i++) {
      const text = (next(4) ? '- **1** |' : '') + Array.from({ length: next(9) }, () => parts[next(parts.length)]!).join('');
      const expected = regex.exec(text);
      if (expected) found++;
      expect({ text, groups: line.exec(text)?.slice(1) ?? null }).toEqual({ text, groups: expected ? [...expected].slice(1) : null });
    }
    expect(found).toBeGreaterThan(1_000);
  });

  test('a trailing citation', () => {
    const regex = /\[Source:(?:[^\][]|\[[^\]]*\]\([^)]*\))*\]\s*$/i;
    const parts = ['İ', '[Source:', '[source:', '[', ']', '](', '(', ')', 'a', ' ', '[a](b)'];
    let found = 0;
    for (let i = 0; i < 40_000; i++) {
      const text = Array.from({ length: next(12) }, () => parts[next(parts.length)]!).join('') + (next(3) ? ']' : '');
      const at = regex.exec(text)?.index;
      if (at !== undefined) found++;
      expect({ text, kept: stripTrailingCitation(text) }).toEqual({ text, kept: at === undefined ? text : text.slice(0, at) });
    }
    expect(found).toBeGreaterThan(1_000);
  });

  test('a dated header keeps only its own text, however it is written', () => {
    for (const [space, end] of [[' ', '\n'], ['\t', '\n'], ['\u00a0', '\n'], [' ', '\r']] as const) {
      const text = [`###${space}2026-01-01 - One`, 'First.', `###${space}2026-01-02 - Two`, 'Second.'].join(end);
      expect(extractTimelineFromContent(text, 'people/example').map(entry => [entry.summary, entry.detail])).toEqual([['One', 'First.'], ['Two', 'Second.']]);
    }
  });

  test('positions inside overlapping ranges', () => {
    for (let i = 0; i < 2_000; i++) {
      const ranges = Array.from({ length: next(6) }, () => { const start = next(30); return [start, start + next(12)] as [number, number]; });
      const inside = rangeTester(ranges);
      for (let at = 0; at < 45; at++) expect(inside(at)).toBe(ranges.some(([start, end]) => at >= start && at < end));
    }
  });
});
