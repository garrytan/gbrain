import { describe, test, expect } from 'bun:test';
import {
  extractEntityRefs,
  extractMarkdownLinks,
  extractPageLinks,
  extractFrontmatterLinks,
  imageOfCandidates,
  inferLinkType,
  makeResolver,
  parseTimelineEntries,
  deriveTimelineAnchor,
  isAutoLinkEnabled,
  FRONTMATTER_LINK_MAP,
  unwrapWikilink,
  buildBasenameIndex,
  queryBasenameIndex,
  normalizeBasename,
  type SlugResolver,
} from '../src/core/link-extraction.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { targetTakesVerb } from '../src/core/link-target-roles.ts';

// v0.27.1 cherry-3: image-to-page path-proximity heuristic.
describe('imageOfCandidates', () => {
  test('proposes parallel-directory swap from photos/ to meetings/', () => {
    const out = imageOfCandidates('originals/photos/2026-05-04-foo.jpg');
    expect(out).toContain('originals/meetings/2026-05-04-foo');
  });

  test('proposes same-directory text sibling as fallback', () => {
    const out = imageOfCandidates('originals/photos/foo.png');
    // photos/foo.png → photos/foo (same dir, basename without extension)
    expect(out).toContain('originals/photos/foo');
  });

  test('returns [] when slug has no parent directory', () => {
    expect(imageOfCandidates('foo.jpg')).toEqual([]);
  });

  test('strips image extension from candidate basenames', () => {
    const out = imageOfCandidates('originals/screenshots/whiteboard.heic');
    for (const c of out) {
      expect(c.endsWith('.heic')).toBe(false);
      expect(c.endsWith('.jpg')).toBe(false);
    }
  });

  test('handles uppercase paths case-insensitively', () => {
    const out = imageOfCandidates('Originals/Photos/Foo.JPG');
    expect(out.some(s => s.includes('foo'))).toBe(true);
  });
});

describe('inferLinkType — image type', () => {
  test('image page type returns image_of', () => {
    expect(inferLinkType('image' as any, 'a meeting photo')).toBe('image_of');
  });
});

// ─── extractEntityRefs ─────────────────────────────────────────

describe('extractEntityRefs', () => {
  test('extracts filesystem-relative refs ([Name](../people/slug.md))', () => {
    const refs = extractEntityRefs('Met with [Alice Chen](../people/alice-chen.md) at the office.');
    expect(refs.length).toBe(1);
    expect(refs[0]).toEqual({ name: 'Alice Chen', slug: 'people/alice-chen', dir: 'people', upLevels: 1, index: 9 });
  });

  test('extracts engine-style slug refs ([Name](people/slug))', () => {
    const refs = extractEntityRefs('See [Alice Chen](people/alice-chen) for context.');
    expect(refs.length).toBe(1);
    expect(refs[0]).toEqual({ name: 'Alice Chen', slug: 'people/alice-chen', dir: 'people', index: 4 });
  });

  test('extracts company refs', () => {
    const refs = extractEntityRefs('We invested in [Acme AI](companies/acme-ai).');
    expect(refs.length).toBe(1);
    expect(refs[0].dir).toBe('companies');
    expect(refs[0].slug).toBe('companies/acme-ai');
  });

  test('extracts multiple refs in same content', () => {
    const refs = extractEntityRefs('[Alice](people/alice) and [Bob](people/bob) met at [Acme](companies/acme).');
    expect(refs.length).toBe(3);
    expect(refs.map(r => r.slug)).toEqual(['people/alice', 'people/bob', 'companies/acme']);
  });

  test('handles ../../ deep paths', () => {
    const refs = extractEntityRefs('[Alice](../../people/alice.md)');
    expect(refs.length).toBe(1);
    expect(refs[0].slug).toBe('people/alice');
  });

  test('handles unicode names', () => {
    const refs = extractEntityRefs('Met [Héctor García](people/hector-garcia)');
    expect(refs.length).toBe(1);
    expect(refs[0].name).toBe('Héctor García');
  });

  test('returns empty array on no matches', () => {
    expect(extractEntityRefs('No links here.')).toEqual([]);
  });

  test('skips malformed markdown (unclosed bracket)', () => {
    expect(extractEntityRefs('[Alice(people/alice)')).toEqual([]);
  });

  test('#2576: non-whitelisted dirs (notes/, ops/) ARE extracted as candidates', () => {
    // Pre-#2576 the DIR_PATTERN whitelist silently dropped these. Now any
    // dir-shaped path is a candidate; page-existence checks downstream
    // (resolveCandidateSources / put_page allSlugs / addLinksBatch JOIN)
    // decide whether an edge is persisted.
    const refs = extractEntityRefs('See [random](notes/random).');
    expect(refs.map(r => r.slug)).toEqual(['notes/random']);
    expect(refs[0].dir).toBe('notes');
  });

  test('extracts meeting refs', () => {
    const refs = extractEntityRefs('See [Standup](meetings/2026-01-15-standup).');
    expect(refs.length).toBe(1);
    expect(refs[0].dir).toBe('meetings');
  });

  test('percent-decodes a markdown-link target before resolution', () => {
    // ANY_DIR_SEGMENT requires a lowercase leading directory segment, so
    // this producer's realistic percent-encoded input keeps the dir
    // lowercase and encodes a character in the basename — here `%2D` for
    // `-`, decoding to the exact page slug `people/alice-chen`.
    const refs = extractEntityRefs('Met with [Alice Chen](people/alice%2Dchen) at the office.');
    expect(refs.length).toBe(1);
    expect(refs[0].slug).toBe('people/alice-chen');
  });

  test('keeps a malformed percent-escape raw instead of throwing', () => {
    expect(() => extractEntityRefs('[Alice](people/alice%zzchen)')).not.toThrow();
    const refs = extractEntityRefs('[Alice](people/alice%zzchen)');
    expect(refs.length).toBe(1);
    expect(refs[0].slug).toBe('people/alice%zzchen');
  });

  // ─── issue #972: generic `[[bare-name]]` wikilinks (pass 2c) ─────────────

  test('tags bare wikilinks with needsResolution flag', () => {
    const refs = extractEntityRefs(
      'See [[Fast-Weigh]] and [[2026-05-07-cost-plan-rosa-pilot]] for context.',
    );
    expect(refs.length).toBe(2);
    expect(refs.every(r => r.needsResolution === true)).toBe(true);
    expect(refs.map(r => r.slug).sort()).toEqual([
      '2026-05-07-cost-plan-rosa-pilot',
      'Fast-Weigh',
    ]);
    // dir is empty string when the bare wikilink has no `/`
    for (const r of refs) {
      expect(r.dir).toBe('');
    }
  });

  test('does NOT double-emit when DIR_PATTERN wikilink also passes 2b', () => {
    // [[people/alice]] matches 2b (DIR_PATTERN-gated). 2c must NOT emit
    // a duplicate ref. [[Fast-Weigh]] only matches 2c (no DIR_PATTERN).
    const refs = extractEntityRefs('See [[people/alice]] and [[Fast-Weigh]].');
    const aliceRefs = refs.filter(r => r.slug === 'people/alice');
    const wikiRefs = refs.filter(r => r.slug === 'Fast-Weigh');
    expect(aliceRefs.length).toBe(1);
    expect(aliceRefs[0].needsResolution).toBeUndefined();
    expect(wikiRefs.length).toBe(1);
    expect(wikiRefs[0].needsResolution).toBe(true);
  });

  test('recognizes reference-page wikilinks as concrete targets', () => {
    const refs = extractEntityRefs('See [[reference/mcminnville-market-data]] for source context.');
    expect(refs.length).toBe(1);
    expect(refs[0]).toMatchObject({
      name: 'reference/mcminnville-market-data',
      slug: 'reference/mcminnville-market-data',
      dir: 'reference',
    });
    expect(refs[0].needsResolution).toBeUndefined();
  });

  test('skips qualified-syntax tokens (those belong to 2a)', () => {
    // [[wiki:topics/ai]] looks like 2a's qualified shape — even though
    // it wouldn't satisfy DIR_PATTERN, 2c must not claim it either
    // (the leading `:` is the qualified-syntax tell).
    const refs = extractEntityRefs('See [[wiki:topics/ai]] and [[bare-name]].');
    const bare = refs.find(r => r.slug === 'bare-name');
    expect(bare).toBeDefined();
    expect(bare!.needsResolution).toBe(true);
    const wrongQualified = refs.filter(
      r => r.slug.includes(':') && r.needsResolution === true,
    );
    expect(wrongQualified.length).toBe(0);
  });

  test('a wikilink inside a markdown-link label is inert (codex P2a)', () => {
    // `[see [[acme]]](companies/acme.md)` must NOT spawn a stray generic
    // basename ref for the inner `[[acme]]`. Pass-1 can't match the nested
    // brackets, so the label-wikilink span is masked out of pass 2c.
    const refs = extractEntityRefs('[see [[acme]]](companies/acme.md)');
    expect(refs.filter(r => r.needsResolution)).toEqual([]);
    // But an independent bare wikilink on the same line still emits.
    const refs2 = extractEntityRefs('[Acme](companies/acme) and bare [[acme]] here.');
    expect(refs2.find(r => r.slug === 'companies/acme' && !r.needsResolution)).toBeDefined();
    expect(refs2.find(r => r.slug === 'acme' && r.needsResolution)).toBeDefined();
  });

  test('strips .md suffix from bare wikilinks', () => {
    const refs = extractEntityRefs('See [[struktura.md]] for context.');
    expect(refs.length).toBe(1);
    expect(refs[0].slug).toBe('struktura');
    expect(refs[0].needsResolution).toBe(true);
  });

  test('extracts display name from [[slug|Display]] shape', () => {
    const refs = extractEntityRefs('See [[struktura|The Project]] for details.');
    expect(refs.length).toBe(1);
    expect(refs[0].slug).toBe('struktura');
    expect(refs[0].name).toBe('The Project');
    expect(refs[0].needsResolution).toBe(true);
  });

  test('strips #anchor from bare wikilinks', () => {
    const refs = extractEntityRefs('Jump to [[notes#section-2]].');
    expect(refs.length).toBe(1);
    expect(refs[0].slug).toBe('notes');
    expect(refs[0].needsResolution).toBe(true);
  });

  test('skips bare wikilinks inside fenced code blocks', () => {
    const refs = extractEntityRefs(
      '```\nThis is a code block with [[fake-link]] inside.\n```\nReal: [[real-link]].',
    );
    expect(refs.length).toBe(1);
    expect(refs[0].slug).toBe('real-link');
  });

  // An HTML comment is hidden text: a link commented out ("ask [[x]] later")
  // used to become a real `mentions` edge, unlike the mention and attendance
  // passes, which already blank comments.
  const slugsOf = (content: string) => extractEntityRefs(content).map(r => r.slug);

  test('skips wikilinks and markdown links inside an HTML comment', () => {
    expect(slugsOf('Nothing here.\n<!-- TODO maybe ask [[people/alice-example]] later -->\n')).toEqual([]);
    expect(slugsOf('<!-- see [Alice](people/alice-example.md) -->')).toEqual([]);
    expect(slugsOf('<!--\nDraft:\n- [[companies/acme-example]]\n-->\nDone.')).toEqual([]);
  });

  test('keeps links before and after a comment on the same line', () => {
    expect(slugsOf('[[people/alice-example]] <!-- [[people/hidden-example]] --> [[companies/acme-example]]'))
      .toEqual(['people/alice-example', 'companies/acme-example']);
    expect(slugsOf('```\n[[fake-link]]\n```\n<!-- [[people/hidden-example]] -->\nReal: [[real-link]].')).toEqual(['real-link']);
  });

  test('an unclosed comment at the start of a line hides the rest, a stray --> hides nothing, and <!-- inside code opens no comment', () => {
    expect(slugsOf('[[people/alice-example]]\n<!-- [[people/hidden-example]]\n\n[[companies/acme-example]]')).toEqual(['people/alice-example']);
    expect(slugsOf('--> [[people/alice-example]]')).toEqual(['people/alice-example']);
    expect(slugsOf('Write `<!--` to start a comment. [[people/alice-example]]')).toEqual(['people/alice-example']);
  });

  // Close to CommonMark 0.31: inside a line, <!-- opens a comment only when --> closes it before the paragraph ends;
  // <!--> and <!---> are complete empty comments; an escaped \<!-- is text. The links stay visible, so they stay edges.
  test('a <!-- that CommonMark renders as text hides no link', () => {
    expect(slugsOf('Note: the arrow <!-- is not closed, see [[people/c-example]]\n\nNext [[people/d-example]]\n'))
      .toEqual(['people/c-example', 'people/d-example']);
    expect(slugsOf('a <!-- not closed here [[people/c-example]]\n\nb [[people/d-example]] -->\n')).toEqual(['people/c-example', 'people/d-example']);
    expect(slugsOf('x <!--> [[people/e-example]]\n')).toEqual(['people/e-example']);
    expect(slugsOf('x <!---> [[people/f-example]]\n')).toEqual(['people/f-example']);
    expect(slugsOf('x \\<!-- [[people/g-example]] -->\n')).toEqual(['people/g-example']);
    expect(slugsOf('x <!-- a --!> [[people/l-example]]\n')).toEqual(['people/l-example']);
    expect(slugsOf('see <http://x.example/<!--> [[people/s-example]]\n')).toEqual(['people/s-example']);
  });

  test('after list or quote markers, or a bare CR, a <!-- first on its line opens an HTML block that CommonMark hides', () => {
    expect(slugsOf('- todo\n- <!-- draft\n\n  ask [[people/alice-example]] later\n  -->\n- done [[people/bob-example]]\n')).toEqual(['people/bob-example']);
    expect(slugsOf('- <!-- ask [[people/alice-example]] later\n')).toEqual([]);
    expect(slugsOf('1. item\n\n    <!-- old\n\n    [[people/alice-example]]\n    -->\n')).toEqual([]);
    expect(slugsOf('intro\r<!-- hidden [[people/alice-example]]\r\rmore\r')).toEqual([]);
    expect(slugsOf('> <!-- note\n>\n> [[people/alice-example]]\n> -->\n')).toEqual([]);
    // Not a block start: text before it on the line, or `-` with no space after it; a bare-CR blank line ends the paragraph.
    expect(slugsOf('- a <!-- not closed [[people/alice-example]]\n\nb\n')).toEqual(['people/alice-example']);
    expect(slugsOf('-<!-- [[people/alice-example]]\n')).toEqual(['people/alice-example']);
    expect(slugsOf('a <!-- x\r\r[[people/alice-example]]\r-->\r')).toEqual(['people/alice-example']);
  });

  test('a comment inside a line ends with its paragraph: a heading, fence, quote, list item or comment block closes it', () => {
    expect(slugsOf('Intro <!--\n- [[people/alice-example]] -->\n')).toEqual(['people/alice-example']);
    expect(slugsOf('Intro <!--\n> [[people/alice-example]] -->\n')).toEqual(['people/alice-example']);
    expect(slugsOf('Intro <!--\n2. [[people/hidden-example]] -->\n')).toEqual([]);
    expect(slugsOf('Draft <!--\n<!-- old --> <!-- [[people/hidden-example]]\n')).toEqual([]);
    expect(slugsOf('Note <!--\n> <!-- x --> <!-- [Bob](people/hidden-example.md)\n')).toEqual([]);
    // Inside a quote, a `>` line goes on with the paragraph, so --> there still closes the comment.
    expect(slugsOf('> a <!-- [[people/hidden-example]]\n> b -->\n')).toEqual([]);
    // A blank quote line, or a heading or list item inside the quote, still ends the quoted paragraph.
    for (const end of ['>', '> # H', '> - b']) {
      expect(slugsOf(`> a <!-- [[people/alice-example]]\n${end}\n> b -->\n`)).toEqual(['people/alice-example']);
    }
    // Only the line's first characters tell whether it is quoted, however long it is.
    expect(slugsOf('> ' + 'x'.repeat(70) + ' <!-- [[people/hidden-example]]\n> b -->\n')).toEqual([]);
    expect(slugsOf('a <!-- x\n# H [[people/alice-example]] -->\n')).toEqual(['people/alice-example']);
    expect(slugsOf('a <!-- x\n```\n-->\n```\n[[people/alice-example]]\n')).toEqual(['people/alice-example']);
  });

  test('a comment inside a line may span lines of one paragraph, and a doubled backslash does not escape it', () => {
    expect(slugsOf('a <!-- one\n[[people/hidden-example]] two --> b [[people/alice-example]]\n')).toEqual(['people/alice-example']);
    expect(slugsOf('x \\\\<!-- [[people/hidden-example]] --> [[people/alice-example]]\n')).toEqual(['people/alice-example']);
  });
});

// ─── extractPageLinks ──────────────────────────────────────────

// Resolver that always returns whatever the caller asks for (pretend every
// page exists). Used by tests that only want to exercise the non-resolver
// paths (markdown + bare-slug + frontmatter.source).
const allowAllResolver = {
  resolve: async (name: string) => {
    if (/^[a-z][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/.test(name)) return name;
    return null;
  },
};

// Resolver that never resolves. Used to test that the non-frontmatter
// paths still produce candidates even when no fuzzy matching is possible.
const nullResolver = { resolve: async () => null };

describe('extractPageLinks', () => {
  test('a bare slug inside an HTML comment is no candidate; outside one it still is', async () => {
    const slugs = async (body: string) =>
      (await extractPageLinks('notes/x', body, {}, 'concept', allowAllResolver)).candidates.map(c => c.targetSlug);
    expect(await slugs('Nothing.\n<!-- ask people/alice-example later -->\n')).not.toContain('people/alice-example');
    expect(await slugs('Ask people/alice-example later.\n')).toContain('people/alice-example');
  });

  test('returns LinkCandidate[] with inferred types', async () => {
    const { candidates } = await extractPageLinks(
      'docs/x',
      '[Alice](people/alice) is the CEO of Acme.',
      {},
      'concept',
      allowAllResolver,
    );
    expect(candidates.length).toBeGreaterThan(0);
    const aliceLink = candidates.find(c => c.targetSlug === 'people/alice');
    expect(aliceLink).toBeDefined();
    // #6191: a person is not an employer, so the role phrase no longer types this edge works_at.
    expect(aliceLink!.linkType).toBe('mentions');
    const { candidates: employer } = await extractPageLinks('people/alice', 'Alice is the CEO of [Acme](companies/acme).', {}, 'person', allowAllResolver);
    expect(employer.find(c => c.targetSlug === 'companies/acme')!.linkType).toBe('works_at');
    // #10921: a concept page is not an entity subject, so its role phrase stays mentions.
    const { candidates: conceptSubject } = await extractPageLinks('docs/x', 'Alice is the CEO of [Acme](companies/acme).', {}, 'concept', allowAllResolver);
    expect(conceptSubject.find(c => c.targetSlug === 'companies/acme')!.linkType).toBe('mentions');
  });

  test('#2011: excerpt window slicing a non-BMP char yields well-formed context', async () => {
    // Reproduce the abort trigger: a markdown ref whose 240-char context window
    // boundary lands inside an emoji's surrogate pair. Pre-fix, the slice kept a
    // lone high surrogate in `context`, which Postgres rejected at the ::jsonb
    // cast and aborted the whole `extract --stale` run.
    const ROCKET = '🚀'; // U+1F680 = [0xD83D, 0xDE80]
    const head = '[Alice](people/alice)';
    const idx = head.indexOf('Alice'); // excerpt centers on ref.name
    const half = 120; // width 240 / 2
    // Place the emoji so its HIGH half sits at index (idx+half-1) and its LOW
    // half at (idx+half) — exactly the excerpt `end` boundary, splitting it.
    const padLen = idx + half - 1 - head.length;
    const content = head + 'x'.repeat(padLen) + ROCKET + ' trailing context';

    // Sanity: confirm the fixture actually splits a pair (the raw window is
    // malformed). If this ever stops being malformed, the regression is moot.
    const rawWindow = content.slice(Math.max(0, idx - half), idx + half);
    expect(rawWindow.isWellFormed()).toBe(false);

    const { candidates } = await extractPageLinks('docs/x', content, {}, 'concept', allowAllResolver);
    const alice = candidates.find(c => c.targetSlug === 'people/alice');
    expect(alice).toBeDefined();
    expect(alice!.context.isWellFormed()).toBe(true);
    expect(JSON.parse(JSON.stringify(alice!.context))).toBe(alice!.context);
  });

  test('dedups multiple mentions of same entity (within-page dedup)', async () => {
    const content = '[Alice](people/alice) said this. Later, [Alice](people/alice) said that.';
    const { candidates } = await extractPageLinks('docs/x', content, {}, 'concept', allowAllResolver);
    const aliceLinks = candidates.filter(c => c.targetSlug === 'people/alice');
    expect(aliceLinks.length).toBe(1);
  });

  test('extracts frontmatter source as source-type link', async () => {
    const { candidates } = await extractPageLinks(
      'docs/x', 'Some content.', { source: 'meetings/2026-01-15' }, 'person', allowAllResolver,
    );
    const sourceLink = candidates.find(c => c.linkType === 'source');
    expect(sourceLink).toBeDefined();
    expect(sourceLink!.targetSlug).toBe('meetings/2026-01-15');
  });

  // ─── global_basename for frontmatter link fields (issue #972 follow-up) ───

  test('frontmatter [[wikilink]] resolves via global_basename when resolve() misses', async () => {
    // `sources: [[2025-12-25_mentor-extraction]]` — bare title, no '/', so the
    // standard resolver misses; the basename index finds the single match.
    const resolver: SlugResolver = {
      resolve: async () => null,
      resolveBasenameMatches: async (name) =>
        name === '2025-12-25_mentor-extraction'
          ? ['trading/raw/2025-12-25_mentor-extraction']
          : [],
    };
    const { candidates } = await extractPageLinks(
      'trading/wiki/backtesting', 'Body.',
      { sources: ['[[2025-12-25_mentor-extraction]]'] },
      'concept', resolver, { globalBasename: true },
    );
    // `sources` is direction:'incoming' → edge is resolved → page.
    const edge = candidates.find(c => c.linkType === 'discussed_in');
    expect(edge).toBeDefined();
    expect(edge!.fromSlug).toBe('trading/raw/2025-12-25_mentor-extraction');
    expect(edge!.targetSlug).toBe('trading/wiki/backtesting');
  });

  test('frontmatter basename fallback stays unresolved when ambiguous (>1 match)', async () => {
    const resolver: SlugResolver = {
      resolve: async () => null,
      resolveBasenameMatches: async () => ['a/dup', 'b/dup'],
    };
    const { candidates, unresolved } = await extractPageLinks(
      'wiki/x', 'Body.', { sources: ['[[dup]]'] }, 'concept', resolver, { globalBasename: true },
    );
    expect(candidates.find(c => c.linkType === 'discussed_in')).toBeUndefined();
    expect(unresolved.some(u => u.field === 'sources')).toBe(true);
  });

  test('frontmatter basename fallback is gated OFF when globalBasename is false', async () => {
    const resolver: SlugResolver = {
      resolve: async () => null,
      resolveBasenameMatches: async () => ['raw/note'],
    };
    const { candidates } = await extractPageLinks(
      'wiki/x', 'Body.', { sources: ['[[note]]'] }, 'concept', resolver, // globalBasename omitted = false
    );
    expect(candidates.find(c => c.linkType === 'discussed_in')).toBeUndefined();
  });

  test('extracts bare slug references in text', async () => {
    const { candidates } = await extractPageLinks(
      'docs/x', 'See companies/acme for details.', {}, 'concept', nullResolver,
    );
    const acme = candidates.find(c => c.targetSlug === 'companies/acme');
    expect(acme).toBeDefined();
  });

  test('returns empty when no refs found', async () => {
    const { candidates } = await extractPageLinks(
      'docs/x', 'Plain text with no links.', {}, 'concept', nullResolver,
    );
    expect(candidates).toEqual([]);
  });

  test('meeting page references default to attended type', async () => {
    const { candidates } = await extractPageLinks(
      'meetings/x', 'Attendees: [Alice](people/alice), [Bob](people/bob).',
      {}, 'meeting' as never, nullResolver,
    );
    const aliceLink = candidates.find(c => c.targetSlug === 'people/alice');
    expect(aliceLink!.linkType).toBe('attended');
  });

  // ─── issue #972: bare wikilink → resolver.resolveBasenameMatches ─────────

  test('bare wikilink skips basename resolution when globalBasename flag is OFF', async () => {
    // Resolver that WOULD resolve, but we never reach it because the
    // flag is off — this is the back-compat invariant. #4062: the flag
    // only gates BASENAME resolution; the root-exact direct candidate is
    // emitted regardless (downstream existence checks drop it when no
    // root page exists).
    const resolver: SlugResolver = {
      resolve: async () => null,
      resolveBasenameMatches: async () => ['projects/struktura'],
    };
    const { candidates } = await extractPageLinks(
      'concepts/knowledge-graph',
      'This relates to [[struktura]].',
      {}, 'concept', resolver,
      // opts.globalBasename omitted (= false)
    );
    expect(candidates.find(c => c.targetSlug === 'projects/struktura')).toBeUndefined();
    expect(candidates.map(c => c.targetSlug)).toEqual(['struktura']);
    expect(candidates[0].linkSource).toBe('markdown');
  });

  test('bare wikilink emits one candidate per basename match when flag ON', async () => {
    const resolver: SlugResolver = {
      resolve: async () => null,
      resolveBasenameMatches: async (name) => {
        if (name === 'struktura') return ['projects/struktura', 'archive/struktura'];
        return [];
      },
    };
    const { candidates } = await extractPageLinks(
      'concepts/knowledge-graph',
      'This relates to [[struktura]].',
      {}, 'concept', resolver, { globalBasename: true },
    );
    // #4062: the root-exact direct candidate rides along (dropped downstream
    // when no root page exists); the basename matches carry the wikilink
    // edge type + provenance.
    const basename = candidates.filter(c => c.linkType === 'wikilink_basename');
    expect(basename.map(c => c.targetSlug).sort()).toEqual(['archive/struktura', 'projects/struktura']);
    for (const c of basename) {
      expect(c.linkSource).toBe('wikilink-resolved');
    }
    expect(candidates.map(c => c.targetSlug).sort()).toEqual(
      ['archive/struktura', 'projects/struktura', 'struktura'],
    );
  });

  test('bare wikilink with single basename match emits one candidate', async () => {
    const resolver: SlugResolver = {
      resolve: async () => null,
      resolveBasenameMatches: async (name) =>
        name === 'struktura' ? ['projects/struktura'] : [],
    };
    const { candidates } = await extractPageLinks(
      'concepts/knowledge-graph',
      'See [[struktura]] for details.',
      {}, 'concept', resolver, { globalBasename: true },
    );
    const basename = candidates.filter(c => c.linkType === 'wikilink_basename');
    expect(basename.length).toBe(1);
    expect(basename[0].targetSlug).toBe('projects/struktura');
    // #4062: plus the root-exact direct candidate.
    expect(candidates.map(c => c.targetSlug).sort()).toEqual(['projects/struktura', 'struktura']);
  });

  test('basename self-link is dropped (codex P2c)', async () => {
    // `[[struktura]]` on the page concepts/struktura resolves back to itself —
    // the self-loop must be dropped.
    const resolver: SlugResolver = {
      resolve: async () => null,
      resolveBasenameMatches: async (name) =>
        name === 'struktura' ? ['concepts/struktura', 'projects/struktura'] : [],
    };
    const { candidates } = await extractPageLinks(
      'concepts/struktura',                      // the page being processed
      'See [[struktura]].',
      {}, 'concept', resolver, { globalBasename: true },
    );
    // Only the OTHER match survives; no self-edge to concepts/struktura.
    // (#4062: the root-exact direct candidate `struktura` rides along.)
    expect(candidates.find(c => c.targetSlug === 'concepts/struktura')).toBeUndefined();
    expect(candidates.filter(c => c.linkType === 'wikilink_basename').map(c => c.targetSlug))
      .toEqual(['projects/struktura']);
  });

  test('aliased wikilink resolves the TARGET, not the display text (codex #972)', async () => {
    // `[[struktura|the project]]` must resolve basename `struktura`, never
    // the alias "the project". Regression for the codex-caught bug where
    // extractPageLinks resolved ref.name (display) instead of ref.slug.
    const seen: string[] = [];
    const resolver: SlugResolver = {
      resolve: async () => null,
      resolveBasenameMatches: async (name) => {
        seen.push(name);
        return name === 'struktura' ? ['projects/struktura'] : [];
      },
    };
    const { candidates } = await extractPageLinks(
      'concepts/knowledge-graph',
      'This relates to [[struktura|the project]].',
      {}, 'concept', resolver, { globalBasename: true },
    );
    expect(seen).toContain('struktura');
    expect(seen).not.toContain('the project');
    expect(candidates.filter(c => c.linkType === 'wikilink_basename').map(c => c.targetSlug))
      .toEqual(['projects/struktura']);
    // #4062: the direct candidate also targets the TARGET, never the alias.
    expect(candidates.find(c => c.targetSlug === 'the-project')).toBeUndefined();
  });

  test('bare wikilink with zero basename matches emits no basename rows', async () => {
    const resolver: SlugResolver = {
      resolve: async () => null,
      resolveBasenameMatches: async () => [],
    };
    const { candidates } = await extractPageLinks(
      'concepts/x', 'Mention [[never-existed]].',
      {}, 'concept', resolver, { globalBasename: true },
    );
    // No wikilink-resolved rows. #4062: the root-exact direct candidate is
    // still emitted — downstream existence checks (resolveCandidateSources /
    // put_page allSlugs filter / addLinksBatch JOINs) drop it since no page
    // named `never-existed` exists, so no dangling row is ever persisted.
    expect(candidates.filter(c => c.linkSource === 'wikilink-resolved')).toEqual([]);
    expect(candidates.map(c => c.targetSlug)).toEqual(['never-existed']);
    expect(candidates[0].linkSource).toBe('markdown');
  });

  test('path-qualified wikilink outside DIR_PATTERN queries by final segment', async () => {
    // `[[notes/struktura]]` (dir not in DIR_PATTERN) falls to the generic
    // pass. The resolver's basename index is keyed by final path segments,
    // so the lookup must strip the dirname — mirroring the FS path
    // (resolveSlugAll). Regression: the raw literal was passed through,
    // which never matched, so these links silently dropped.
    const seen: string[] = [];
    const resolver: SlugResolver = {
      resolve: async () => null,
      resolveBasenameMatches: async (name) => {
        seen.push(name);
        return name === 'struktura' ? ['notes/struktura'] : [];
      },
    };
    const { candidates } = await extractPageLinks(
      'concepts/x', 'See [[notes/struktura]].',
      {}, 'concept', resolver, { globalBasename: true },
    );
    expect(seen).toContain('struktura');
    expect(seen).not.toContain('notes/struktura');
    expect(candidates.map(c => c.targetSlug)).toEqual(['notes/struktura']);
    // #2576: the literal path now yields the direct verb-typed candidate
    // (parity with whitelisted dirs), not a wikilink_basename demotion.
    expect(candidates[0].linkType).toBe('mentions');
    expect(candidates[0].linkSource).toBe('markdown');
  });

  test('path-qualified wikilink keeps only matches ending with the written path', async () => {
    // The written path disambiguates: `[[notes/struktura]]` must never
    // attach to `wiki/struktura` even though both share the basename.
    const resolver: SlugResolver = {
      resolve: async () => null,
      resolveBasenameMatches: async (name) =>
        name === 'struktura' ? ['notes/struktura', 'wiki/struktura'] : [],
    };
    const { candidates } = await extractPageLinks(
      'concepts/x', 'See [[notes/struktura]].',
      {}, 'concept', resolver, { globalBasename: true },
    );
    expect(candidates.map(c => c.targetSlug)).toEqual(['notes/struktura']);
  });

  test('path-qualified wikilink matches a deeper real slug by path suffix', async () => {
    // The page lives at vault/notes/struktura; the author wrote the shorter
    // tail `[[notes/struktura]]`. Suffix matching connects them, while the
    // basename-only sibling `wiki/struktura` stays excluded.
    const resolver: SlugResolver = {
      resolve: async () => null,
      resolveBasenameMatches: async (name) =>
        name === 'struktura' ? ['vault/notes/struktura', 'wiki/struktura'] : [],
    };
    const { candidates } = await extractPageLinks(
      'concepts/x', 'See [[notes/struktura]].',
      {}, 'concept', resolver, { globalBasename: true },
    );
    // #2576: the literal path is ALSO emitted as a direct candidate (typed,
    // linkSource 'markdown') — downstream existence checks drop it when no
    // `notes/struktura` page exists, so only the suffix match persists.
    expect(candidates.map(c => c.targetSlug)).toEqual(['notes/struktura', 'vault/notes/struktura']);
    const suffixMatch = candidates.find(c => c.targetSlug === 'vault/notes/struktura')!;
    expect(suffixMatch.linkType).toBe('wikilink_basename');
    expect(suffixMatch.linkSource).toBe('wikilink-resolved');
  });

  test('path-qualified self-link is dropped like the bare form', async () => {
    // `[[notes/struktura]]` written on notes/struktura itself must not
    // produce a self-loop (same guard as the bare `[[own-tail]]` case).
    const resolver: SlugResolver = {
      resolve: async () => null,
      resolveBasenameMatches: async (name) =>
        name === 'struktura' ? ['notes/struktura'] : [],
    };
    const { candidates } = await extractPageLinks(
      'notes/struktura', 'See [[notes/struktura]].',
      {}, 'concept', resolver, { globalBasename: true },
    );
    expect(candidates).toEqual([]);
  });

  test('bare wikilink resolution does not interfere with DIR_PATTERN wikilinks', async () => {
    // 2b refs (people/alice) take the verb-inferred type;
    // 2c refs (struktura) take wikilink_basename. Same call.
    const resolver: SlugResolver = {
      resolve: async () => null,
      resolveBasenameMatches: async (name) =>
        name === 'struktura' ? ['projects/struktura'] : [],
    };
    const { candidates } = await extractPageLinks(
      'concepts/x',
      '[[people/alice]] is the lead. The work is [[struktura]].',
      {}, 'concept', resolver, { globalBasename: true },
    );
    const alice = candidates.find(c => c.targetSlug === 'people/alice');
    const strk = candidates.find(c => c.targetSlug === 'projects/struktura');
    expect(alice).toBeDefined();
    expect(alice!.linkType).not.toBe('wikilink_basename'); // verb-inferred
    expect(strk).toBeDefined();
    expect(strk!.linkType).toBe('wikilink_basename');
  });

  // ─── issue #1964: dir-qualified wikilinks with raw Obsidian paths ────────

  test('#1964: dir-qualified wikilink resolves via sync-consistent slugification (flag OFF)', async () => {
    // `[[llm-wiki/entities/AI 3.0]]` is a raw Obsidian path; the page slug
    // is the sync-slugified `llm-wiki/entities/ai-3.0`. Must resolve WITHOUT
    // global_basename (it's dir-qualified) and must NOT leak to a same-tail
    // page in a different directory.
    const resolver: SlugResolver = {
      resolve: async () => null,
      resolveBasenameMatches: async (name) =>
        name === 'ai-3.0' ? ['other/ai-3.0', 'llm-wiki/entities/ai-3.0'] : [],
    };
    const { candidates } = await extractPageLinks(
      'llm-wiki/notes/roadmap',
      'See [[llm-wiki/entities/AI 3.0]] for the model.',
      {}, 'concept', resolver,
      // opts.globalBasename omitted (= false) — path is dir-qualified
    );
    // #2576/#3560 also emits raw-literal + bare-path candidates alongside;
    // downstream existence checks drop them (no such pages). The resolved
    // wikilink edge is what this test pins.
    const resolved = candidates.filter(c => c.linkSource === 'wikilink-resolved');
    expect(resolved.map(c => c.targetSlug)).toEqual(['llm-wiki/entities/ai-3.0']);
    expect(resolved[0].linkType).toBe('wikilink_basename');
  });

  test('#1964: path-suffix match resolves wiki-root-relative paths against a real index', async () => {
    // Author writes `[[llm-wiki/entities/AI 3.0]]` but the brain nests the
    // wiki under a vault dir. Suffix match rescues it; queried through the
    // REAL basename index so the tail-key lookup is exercised end to end.
    const idx = buildBasenameIndex(['vault/llm-wiki/entities/ai-3.0', 'people/ai-3.0']);
    const resolver: SlugResolver = {
      resolve: async () => null,
      resolveBasenameMatches: async (name) => queryBasenameIndex(idx, name),
    };
    const { candidates } = await extractPageLinks(
      'vault/llm-wiki/notes/roadmap',
      'See [[llm-wiki/entities/AI 3.0]].',
      {}, 'concept', resolver,
    );
    // Filter to the resolved wikilink edge — #2576/#3560's raw-literal and
    // bare-path candidates are emitted alongside and dropped downstream.
    const resolved = candidates.filter(c => c.linkSource === 'wikilink-resolved');
    expect(resolved.map(c => c.targetSlug)).toEqual(['vault/llm-wiki/entities/ai-3.0']);
  });

  test('wikilink interiors are masked from the bare-path pass (no parent-page edge)', async () => {
    // Codex wave-i finding: `[[llm-wiki/entities/AI 3.0]]` leaves its
    // lowercase prefix `llm-wiki/entities` as a bare-path match if the
    // scanner sees wikilink interiors — a spurious 'markdown' edge to the
    // PARENT page whenever it exists. The mask blanks `[[...]]` spans before
    // pass 2; the wikilink pass owns those interiors.
    const resolver: SlugResolver = {
      resolve: async () => null,
      resolveBasenameMatches: async (name) =>
        name === 'ai-3.0' ? ['llm-wiki/entities/ai-3.0'] : [],
    };
    const { candidates } = await extractPageLinks(
      'llm-wiki/notes/roadmap',
      'See [[llm-wiki/entities/AI 3.0]] for the model. Also see ops/runbook.',
      {}, 'concept', resolver,
    );
    // The parent-prefix must NOT appear from the wikilink interior...
    expect(candidates.map(c => c.targetSlug)).not.toContain('llm-wiki/entities');
    // ...while a genuine bare path in prose still produces its candidate,
    expect(candidates.map(c => c.targetSlug)).toContain('ops/runbook');
    // and the wikilink itself still resolves through its own pass.
    expect(candidates.filter(c => c.linkSource === 'wikilink-resolved')
      .map(c => c.targetSlug)).toEqual(['llm-wiki/entities/ai-3.0']);
  });

  test('opts.skipFrontmatter suppresses the frontmatter pass', async () => {
    // Real resolver shape that WOULD resolve frontmatter source: too,
    // but skipFrontmatter blocks the path entirely.
    const resolver: SlugResolver = {
      resolve: async (name) =>
        name === 'meetings/2026-01-15' ? 'meetings/2026-01-15' : null,
    };
    const fm = { source: 'meetings/2026-01-15' };
    const withFm = await extractPageLinks(
      'docs/x', 'plain content', fm, 'person', resolver,
      { skipFrontmatter: false },
    );
    const withoutFm = await extractPageLinks(
      'docs/x', 'plain content', fm, 'person', resolver,
      { skipFrontmatter: true },
    );
    expect(withFm.candidates.find(c => c.linkType === 'source')).toBeDefined();
    expect(withoutFm.candidates.find(c => c.linkType === 'source')).toBeUndefined();
    // Issue #972 (codex P2e): skipFrontmatter must return an empty unresolved
    // list (the pass is skipped entirely), never undefined.
    expect(withoutFm.unresolved).toEqual([]);
  });

  test('skipFrontmatter suppresses unresolved frontmatter refs too (codex P2e)', async () => {
    // A frontmatter field the resolver CANNOT resolve normally populates
    // `unresolved`; with skipFrontmatter the whole pass is gone so it's [].
    const resolver: SlugResolver = { resolve: async () => null };
    const fm = { key_people: ['Nobody Known'] };
    const withFm = await extractPageLinks(
      'companies/acme', 'plain content', fm, 'company', resolver,
      { skipFrontmatter: false },
    );
    const withoutFm = await extractPageLinks(
      'companies/acme', 'plain content', fm, 'company', resolver,
      { skipFrontmatter: true },
    );
    expect(withFm.unresolved.length).toBeGreaterThan(0);   // pass ran, ref unresolved
    expect(withoutFm.unresolved).toEqual([]);              // pass skipped
  });

  test('globalBasename does nothing when resolver lacks resolveBasenameMatches', async () => {
    // The frontmatter-only synthetic resolver doesn't implement basename
    // lookup. Make sure we don't blow up — no basename rows are emitted.
    // (#4062: the root-exact direct candidate doesn't need the resolver.)
    const resolver: SlugResolver = { resolve: async () => null };
    const { candidates } = await extractPageLinks(
      'concepts/x', 'See [[struktura]].',
      {}, 'concept', resolver, { globalBasename: true },
    );
    expect(candidates.filter(c => c.linkSource === 'wikilink-resolved')).toEqual([]);
    expect(candidates.map(c => c.targetSlug)).toEqual(['struktura']);
  });
});

// ─── inferLinkType ─────────────────────────────────────────────

describe('inferLinkType', () => {
  test('meeting + person ref -> attended', () => {
    expect(inferLinkType('meeting', 'Attendees: Alice')).toBe('attended');
  });

  test('CEO of -> works_at', () => {
    expect(inferLinkType('person', 'Alice is CEO of Acme.')).toBe('works_at');
  });

  test('VP at -> works_at', () => {
    expect(inferLinkType('person', 'Bob, VP at Stripe, said.')).toBe('works_at');
  });

  test('invested in -> invested_in', () => {
    expect(inferLinkType('person', 'YC invested in Acme.')).toBe('invested_in');
  });

  test('founded -> founded', () => {
    expect(inferLinkType('person', 'Alice founded NovaPay.')).toBe('founded');
  });

  test('co-founded -> founded', () => {
    expect(inferLinkType('person', 'Bob co-founded Beta Health.')).toBe('founded');
  });

  test('advises -> advises', () => {
    expect(inferLinkType('person', 'Emily advises Acme on go-to-market.')).toBe('advises');
  });

  test('"board member" alone is too ambiguous (investors also hold board seats) -> mentions', () => {
    // Tightened in v0.10.4 after BrainBench rich-prose surfaced that partner
    // bios ("She sits on the boards of [portfolio company]") were classified
    // as advises. Generic board language now requires explicit advisor/advise
    // rooting to count.
    expect(inferLinkType('person', 'Jane is a board member at Beta Health.')).toBe('mentions');
  });

  test('explicit advisor language -> advises', () => {
    expect(inferLinkType('person', 'Jane is an advisor to Beta Health.')).toBe('advises');
    expect(inferLinkType('person', 'Joined the advisory board at Beta Health.')).toBe('advises');
  });

  test('investment narrative variants -> invested_in', () => {
    expect(inferLinkType('person', 'Wendy led the Series A for Cipher Labs.')).toBe('invested_in');
    expect(inferLinkType('person', 'Bob is an early investor in Acme.')).toBe('invested_in');
    expect(inferLinkType('person', 'She invests in fintech startups.')).toBe('invested_in');
    expect(inferLinkType('person', 'Acme is a portfolio company of Founders Fund.')).toBe('invested_in');
    expect(inferLinkType('person', 'Sequoia led the seed round for Vox.')).toBe('invested_in');
  });

  test('default -> mentions', () => {
    expect(inferLinkType('person', 'Random context with no relationship verbs.')).toBe('mentions');
  });

  test('precedence: founded beats works_at', () => {
    // "founded" appears first in regex precedence
    expect(inferLinkType('person', 'Alice founded Acme and is the CEO of it.')).toBe('founded');
  });

  test('media page -> mentions (not attended)', () => {
    expect(inferLinkType('media', 'Alice attended the workshop.')).toBe('mentions');
  });

  // ─── v0.10.5: works_at residuals (drive 58% → >85% on rich prose) ───

  test('v0.10.5 works_at: rank-prefixed engineer at', () => {
    expect(inferLinkType('person', 'Adam is a senior engineer at Delta.')).toBe('works_at');
    expect(inferLinkType('person', 'She is a staff engineer at Stripe.')).toBe('works_at');
    expect(inferLinkType('person', 'Promoted to principal engineer at Acme.')).toBe('works_at');
  });

  test('v0.10.5 works_at: discipline-prefixed engineer at', () => {
    expect(inferLinkType('person', 'Backend engineer at NovaPay.')).toBe('works_at');
    expect(inferLinkType('person', 'Full-stack engineer at Vox.')).toBe('works_at');
    expect(inferLinkType('person', 'ML engineer at DeepMind.')).toBe('works_at');
    expect(inferLinkType('person', 'Security engineer at Stripe.')).toBe('works_at');
  });

  test('v0.10.5 works_at: possessive time at', () => {
    expect(inferLinkType('person', 'During her time at Goldman, she built the team.')).toBe('works_at');
    expect(inferLinkType('person', 'His time at Delta taught him systems thinking.')).toBe('works_at');
  });

  test('v0.10.5 works_at: leadership verbs beyond "leads engineering"', () => {
    expect(inferLinkType('person', 'She heads up design at Beta.')).toBe('works_at');
    expect(inferLinkType('person', 'He manages engineering at Gamma.')).toBe('works_at');
    expect(inferLinkType('person', 'She leads the platform team at Delta.')).toBe('works_at');
    expect(inferLinkType('person', 'Running product at Stripe.')).toBe('works_at');
  });

  test('v0.10.5 works_at: tenure/stint/role as', () => {
    expect(inferLinkType('person', 'Her tenure as head of engineering was short.')).toBe('works_at');
    expect(inferLinkType('person', 'A brief stint as VP of Product.')).toBe('works_at');
    expect(inferLinkType('person', 'His role at Delta was to unblock the pipeline team.')).toBe('works_at');
  });

  test('v0.10.5 works_at: page-role employee prior for ambiguous context', () => {
    // Per-edge context doesn't mention a work verb, but globalContext establishes
    // the person IS a senior engineer at a company. The employee role prior
    // should bias outbound company refs toward works_at.
    const globalContext = 'Adam Lopez is a senior engineer at Delta. His work is excellent.';
    const perEdgeContext = 'Adam is excellent.';  // no work verb in the window
    expect(inferLinkType('person', perEdgeContext, globalContext, 'companies/delta-3')).toBe('works_at');
  });

  test('v0.10.5 works_at: page-role CTO-of prior', () => {
    const globalContext = 'Beth is the CTO of Prism, shipping their platform.';
    const perEdgeContext = 'Beth is shipping.';  // no work verb near slug
    expect(inferLinkType('person', perEdgeContext, globalContext, 'companies/prism-43')).toBe('works_at');
  });

  // ─── v0.10.5: advises residuals (drive 41% → >85% on rich prose) ───

  test('v0.10.5 advises: "as an advisor" / "as a security advisor"', () => {
    expect(inferLinkType('person', 'Joined Acme as an advisor in 2022.')).toBe('advises');
    expect(inferLinkType('person', 'Brought on as a security advisor.')).toBe('advises');
    expect(inferLinkType('person', 'Serves as a technical advisor to the team.')).toBe('advises');
  });

  test('v0.10.5 advises: prefixed advisor (security advisor to X)', () => {
    expect(inferLinkType('person', 'She is the security advisor to Orbit Labs.')).toBe('advises');
    expect(inferLinkType('person', 'He is a strategic advisor at Prism.')).toBe('advises');
    expect(inferLinkType('person', 'Product advisor to several early-stage startups.')).toBe('advises');
  });

  test('v0.10.5 advises: "in an advisory capacity"', () => {
    expect(inferLinkType('person', 'Engaged with Prism in an advisory capacity.')).toBe('advises');
    expect(inferLinkType('person', 'Continued in an advisory role through 2024.')).toBe('advises');
  });

  test('v0.10.5 advises: advisory engagement / partnership / contract', () => {
    expect(inferLinkType('person', 'Began a formal advisory engagement with Prism.')).toBe('advises');
    expect(inferLinkType('person', 'Signed an advisory contract last year.')).toBe('advises');
    expect(inferLinkType('person', 'Multi-year advisory partnership with Beta.')).toBe('advises');
  });

  test('v0.10.5 advises: page-role "is an advisor" prior', () => {
    // Per-edge window has no advisor verb (just possessive "her work"), but
    // page-level establishes the subject IS an advisor. Prior should fire.
    const globalContext = 'Alice Davis is an advisor at Prism. Her work has been invaluable.';
    const perEdgeContext = 'Alice Davis has been invaluable.';  // no advise verb in window
    expect(inferLinkType('person', perEdgeContext, globalContext, 'companies/prism-43')).toBe('advises');
  });

  test('v0.10.5 advises: "serves as advisor" page prior', () => {
    // Avoid "portfolio" in global context since that trips PARTNER_ROLE_RE.
    // Real advisor pages rarely use "portfolio" (that's a partner word).
    const globalContext = 'Beth serves as advisor to three early-stage startups.';
    const perEdgeContext = 'Beth sees Acme regularly.';
    expect(inferLinkType('person', perEdgeContext, globalContext, 'companies/acme')).toBe('advises');
  });

  // ─── Regression guards: v0.10.5 expansions must not break tightened rules ───

  test('v0.10.5 regression: "sits on the board" still mentions (not advises)', () => {
    expect(inferLinkType('person', 'She sits on the board of Acme.')).toBe('mentions');
  });

  test('v0.10.5 regression: "backs companies" still resolves to invested_in via partner prior', () => {
    // Partner prior takes precedence over employee prior.
    const globalContext = 'Wendy is a venture partner who backs companies at the seed stage. Her portfolio is diverse.';
    const perEdgeContext = 'Wendy recently discussed Cipher.';
    expect(inferLinkType('person', perEdgeContext, globalContext, 'companies/cipher-13')).toBe('invested_in');
  });

  test('v0.10.5 regression: partner + advisor co-mention stays invested_in for investee', () => {
    // If someone is both a partner AND mentions advisory work, the outbound
    // companies should lean toward invested_in (partner precedence). This
    // protects against a common pattern where partners say "I also advise X".
    const globalContext = 'Jane is a partner at Accel. She also advises multiple startups.';
    const perEdgeContext = 'Jane has worked with Acme.';
    expect(inferLinkType('person', perEdgeContext, globalContext, 'companies/acme')).toBe('invested_in');
  });
});

// ─── parseTimelineEntries ──────────────────────────────────────

describe('parseTimelineEntries', () => {
  test('parses standard format: - **YYYY-MM-DD** | summary', () => {
    const entries = parseTimelineEntries('- **2026-01-15** | Met with Alice');
    expect(entries.length).toBe(1);
    expect(entries[0]).toEqual({ date: '2026-01-15', summary: 'Met with Alice', detail: '', source: 'markdown' });
  });

  test('parses dates in years 0001-0099', () => {
    expect(parseTimelineEntries('- **0099-01-01** | Event')).toEqual([{
      date: '0099-01-01',
      summary: 'Event',
      detail: '',
      source: 'markdown',
    }]);
  });

  test('parses dash variant: - **YYYY-MM-DD** -- summary', () => {
    const entries = parseTimelineEntries('- **2026-01-15** -- Met with Bob');
    expect(entries.length).toBe(1);
    expect(entries[0].summary).toBe('Met with Bob');
  });

  test('parses single dash: - **YYYY-MM-DD** - summary', () => {
    const entries = parseTimelineEntries('- **2026-01-15** - Met with Carol');
    expect(entries.length).toBe(1);
    expect(entries[0].summary).toBe('Met with Carol');
  });

  test('parses without leading dash: **YYYY-MM-DD** | summary', () => {
    const entries = parseTimelineEntries('**2026-01-15** | Standalone entry');
    expect(entries.length).toBe(1);
  });

  test('parses multiple entries', () => {
    const content = `## Timeline
- **2026-01-15** | First event
- **2026-02-20** | Second event
- **2026-03-10** | Third event`;
    const entries = parseTimelineEntries(content);
    expect(entries.length).toBe(3);
    expect(entries.map(e => e.date)).toEqual(['2026-01-15', '2026-02-20', '2026-03-10']);
  });

  test('parses dated level-three headings used by compiled wiki pages', () => {
    const entries = parseTimelineEntries(
      '### 2026-08-07 — Example orchestration event',
    );
    expect(entries).toEqual([{
      date: '2026-08-07',
      summary: 'Example orchestration event',
      detail: '',
      source: 'markdown',
    }]);
  });

  test('captures body text below a dated heading as timeline detail', () => {
    const content = `## Evidence updates

### 2026-08-07 — Example orchestration event
- Evidence: [[sources/example-source|Example source]]
- Interpretation: bounded implementation lanes.

### 2026-08-08 — Follow-up review
Review completed.`;
    const entries = parseTimelineEntries(content);
    expect(entries).toEqual([
      {
        date: '2026-08-07',
        summary: 'Example orchestration event',
        detail: '- Evidence: [[sources/example-source|Example source]] - Interpretation: bounded implementation lanes.',
        source: 'markdown',
      },
      {
        date: '2026-08-08',
        summary: 'Follow-up review',
        detail: 'Review completed.',
        source: 'markdown',
      },
    ]);
  });

  test('skips invalid dates (2026-13-45)', () => {
    const entries = parseTimelineEntries('- **2026-13-45** | Bad date');
    expect(entries.length).toBe(0);
  });

  test('skips invalid dates (2026-02-30)', () => {
    const entries = parseTimelineEntries('- **2026-02-30** | Feb 30 doesnt exist');
    expect(entries.length).toBe(0);
  });

  test('returns empty when no timeline lines found', () => {
    expect(parseTimelineEntries('Just some plain text.')).toEqual([]);
  });

  test('skips generated backlink receipts because their dates are not entity events (#4277)', () => {
    const entries = parseTimelineEntries(
      '- **2026-06-13** | Referenced in [Acme](../companies/acme.md)',
    );
    expect(entries).toEqual([]);
  });

  test('skips a receipt without swallowing the real entries around it (#4277)', () => {
    const content = `## Timeline
- **2026-01-15** | Met with Alice
- **2026-06-13** | Referenced in [Acme](../companies/acme.md)
- **2026-07-01** | Signed the term sheet`;
    const entries = parseTimelineEntries(content);
    expect(entries.map(e => e.summary)).toEqual(['Met with Alice', 'Signed the term sheet']);
  });

  test('keeps a Source — Summary pipe bullet whose summary merely mentions Referenced in', () => {
    // Write-through renders `- **DATE** | source — summary`; the receipt
    // guard must only fire when the rest STARTS with the generated marker.
    const entries = parseTimelineEntries(
      '- **2026-06-13** | inbox — Referenced in [Acme](../companies/acme.md) — follow up',
    );
    expect(entries.length).toBe(1);
    expect(entries[0].source).toBe('inbox');
  });

  test('handles mixed content (timeline lines interspersed with prose)', () => {
    const content = `Some intro paragraph.

- **2026-01-15** | An event happened

More prose here.

- **2026-02-20** | Another event`;
    const entries = parseTimelineEntries(content);
    expect(entries.length).toBe(2);
  });
});

// ─── deriveTimelineAnchor ──────────────────────────────────────

describe('deriveTimelineAnchor', () => {
  test('anchors at a frontmatter effective_date with the page title as summary', () => {
    const a = deriveTimelineAnchor({
      slug: 'meetings/2026-04-24-handover',
      title: 'Ops handover',
      effectiveDate: new Date('2026-04-24T09:00:00Z'),
      effectiveDateSource: 'event_date',
    });
    expect(a).toEqual({ date: '2026-04-24', summary: 'Ops handover', detail: '' });
  });

  test('accepts a filename-sourced date and an ISO-string effectiveDate', () => {
    const a = deriveTimelineAnchor({
      slug: 'daily/2022-04-20-standup',
      title: '',
      effectiveDate: '2022-04-20',
      effectiveDateSource: 'filename',
    });
    expect(a).toEqual({ date: '2022-04-20', summary: '2022-04-20-standup', detail: '' });
  });

  test('returns null for the fallback (updated_at) source — not a real content date', () => {
    expect(deriveTimelineAnchor({
      slug: 'notes/x', title: 'X',
      effectiveDate: new Date('2026-01-01T00:00:00Z'),
      effectiveDateSource: 'fallback',
    })).toBeNull();
  });

  test('returns null when no date or no source', () => {
    expect(deriveTimelineAnchor({ slug: 'a', effectiveDate: null, effectiveDateSource: 'date' })).toBeNull();
    expect(deriveTimelineAnchor({ slug: 'a', effectiveDate: new Date('2026-01-01Z'), effectiveDateSource: null })).toBeNull();
  });

  test('returns null on an unparseable date string', () => {
    expect(deriveTimelineAnchor({ slug: 'a', title: 'A', effectiveDate: 'not-a-date', effectiveDateSource: 'date' })).toBeNull();
  });

  test('falls back to the slug basename when title is empty', () => {
    const a = deriveTimelineAnchor({
      slug: 'people/jane-example-com', title: '   ',
      effectiveDate: '2025-12-31', effectiveDateSource: 'published',
    });
    expect(a?.summary).toBe('jane-example-com');
  });
});

// ─── isAutoLinkEnabled ─────────────────────────────────────────

function makeFakeEngine(configMap: Map<string, string | null>): BrainEngine {
  return {
    getConfig: async (key: string) => configMap.get(key) ?? null,
  } as unknown as BrainEngine;
}

describe('isAutoLinkEnabled', () => {
  test('null/undefined -> true (default on)', async () => {
    const engine = makeFakeEngine(new Map());
    expect(await isAutoLinkEnabled(engine)).toBe(true);
  });

  test('"false" -> false', async () => {
    const engine = makeFakeEngine(new Map([['auto_link', 'false']]));
    expect(await isAutoLinkEnabled(engine)).toBe(false);
  });

  test('"FALSE" (case-insensitive) -> false', async () => {
    const engine = makeFakeEngine(new Map([['auto_link', 'FALSE']]));
    expect(await isAutoLinkEnabled(engine)).toBe(false);
  });

  test('"0" -> false', async () => {
    const engine = makeFakeEngine(new Map([['auto_link', '0']]));
    expect(await isAutoLinkEnabled(engine)).toBe(false);
  });

  test('"no" -> false', async () => {
    const engine = makeFakeEngine(new Map([['auto_link', 'no']]));
    expect(await isAutoLinkEnabled(engine)).toBe(false);
  });

  test('"off" -> false', async () => {
    const engine = makeFakeEngine(new Map([['auto_link', 'off']]));
    expect(await isAutoLinkEnabled(engine)).toBe(false);
  });

  test('"true" -> true', async () => {
    const engine = makeFakeEngine(new Map([['auto_link', 'true']]));
    expect(await isAutoLinkEnabled(engine)).toBe(true);
  });

  test('"1" -> true', async () => {
    const engine = makeFakeEngine(new Map([['auto_link', '1']]));
    expect(await isAutoLinkEnabled(engine)).toBe(true);
  });

  test('whitespace and case: "  False  " -> false', async () => {
    const engine = makeFakeEngine(new Map([['auto_link', '  False  ']]));
    expect(await isAutoLinkEnabled(engine)).toBe(false);
  });

  test('garbage value -> true (fail-safe to default)', async () => {
    const engine = makeFakeEngine(new Map([['auto_link', 'garbage']]));
    expect(await isAutoLinkEnabled(engine)).toBe(true);
  });
});

// ─── Frontmatter link extraction (v0.13) ────────────────────────

/**
 * In-memory resolver for frontmatter tests. Maps names to slugs via an
 * explicit fixture map; returns null for anything missing. Mirrors what
 * the real resolver does on a production brain but with deterministic
 * inputs (no pg_trgm, no searchPages).
 */
function makeFixtureResolver(pages: Record<string, string>): SlugResolver {
  return {
    async resolve(name: string, dirHint?: string | string[]) {
      const hints = Array.isArray(dirHint) ? dirHint : (dirHint ? [dirHint] : []);
      // Already a slug — check if present.
      if (/^[a-z][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/.test(name)) {
        return pages[name] ?? null;
      }
      const slugified = name.toLowerCase().replace(/\s+/g, '-');
      for (const hint of hints) {
        if (!hint) continue;
        const candidate = `${hint}/${slugified}`;
        if (pages[candidate]) return candidate;
      }
      return null;
    },
  };
}

describe('extractFrontmatterLinks — field-map coverage', () => {
  const pages = {
    'people/pedro': 'people/pedro',
    'people/garry': 'people/garry',
    'people/alice-example': 'people/alice-example',
    'companies/stripe': 'companies/stripe',
    'companies/brex': 'companies/brex',
    'companies/sequoia': 'companies/sequoia',
    'companies/benchmark': 'companies/benchmark',
    'meetings/2026-04-03': 'meetings/2026-04-03',
    'deal/riveter-seed': 'deal/riveter-seed',
  };
  const resolver = makeFixtureResolver(pages);

  test('person.company → outgoing works_at', async () => {
    const { candidates } = await extractFrontmatterLinks(
      'people/pedro', 'person' as never, { company: 'Stripe' }, resolver,
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      fromSlug: 'people/pedro',
      targetSlug: 'companies/stripe',
      linkType: 'works_at',
      linkSource: 'frontmatter',
      originSlug: 'people/pedro',
      originField: 'company',
    });
  });

  test('person.companies (array alias) → multiple works_at edges', async () => {
    const { candidates } = await extractFrontmatterLinks(
      'people/pedro', 'person' as never, { companies: ['Stripe', 'Brex'] }, resolver,
    );
    expect(candidates).toHaveLength(2);
    for (const c of candidates) {
      expect(c.fromSlug).toBe('people/pedro');
      expect(c.linkType).toBe('works_at');
      expect(c.targetSlug).toMatch(/^companies\/(stripe|brex)$/);
    }
  });

  test('company.key_people → INCOMING works_at (person → company)', async () => {
    const { candidates } = await extractFrontmatterLinks(
      'companies/stripe', 'company' as never, { key_people: ['Pedro', 'Garry'] }, resolver,
    );
    expect(candidates).toHaveLength(2);
    for (const c of candidates) {
      // Incoming: from = resolved person, to = the page being written.
      expect(c.targetSlug).toBe('companies/stripe');
      expect(c.fromSlug).toMatch(/^people\/(pedro|garry)$/);
      expect(c.linkType).toBe('works_at');
      expect(c.originSlug).toBe('companies/stripe');
      expect(c.originField).toBe('key_people');
    }
  });

  test('meeting.attendees → INCOMING attended (person → meeting)', async () => {
    const { candidates } = await extractFrontmatterLinks(
      'meetings/2026-04-03', 'meeting' as never, { attendees: ['Pedro', 'Garry'] }, resolver,
    );
    expect(candidates).toHaveLength(2);
    for (const c of candidates) {
      expect(c.targetSlug).toBe('meetings/2026-04-03');
      expect(c.linkType).toBe('attended');
      expect(c.fromSlug).toMatch(/^people\/(pedro|garry)$/);
    }
  });

  test('deal.investors (multi-dir hint) → INCOMING invested_in', async () => {
    const { candidates } = await extractFrontmatterLinks(
      'deal/riveter-seed', 'deal' as never,
      { investors: ['Sequoia', 'Benchmark'] }, resolver,
    );
    expect(candidates).toHaveLength(2);
    for (const c of candidates) {
      expect(c.targetSlug).toBe('deal/riveter-seed');
      expect(c.linkType).toBe('invested_in');
      expect(c.fromSlug).toMatch(/^companies\/(sequoia|benchmark)$/);
    }
  });

  test('source field → outgoing source edge', async () => {
    const { candidates } = await extractFrontmatterLinks(
      'people/pedro', 'person' as never, { source: 'meetings/2026-04-03' }, resolver,
    );
    const src = candidates.find(c => c.linkType === 'source');
    expect(src).toBeDefined();
    expect(src!.fromSlug).toBe('people/pedro');
    expect(src!.targetSlug).toBe('meetings/2026-04-03');
  });

  test('unresolvable name goes to unresolved list, not candidates', async () => {
    const { candidates, unresolved } = await extractFrontmatterLinks(
      'meetings/x', 'meeting' as never,
      { attendees: ['Pedro', 'Unknown Person'] }, resolver,
    );
    expect(candidates).toHaveLength(1);
    expect(unresolved).toHaveLength(1);
    expect(unresolved[0]).toEqual({ field: 'attendees', name: 'Unknown Person' });
  });

  test('bad types (number, null, empty) skipped silently', async () => {
    const { candidates, unresolved } = await extractFrontmatterLinks(
      'meetings/x', 'meeting' as never,
      { attendees: [42, null, '', 'Pedro', { nothing: true }] }, resolver,
    );
    // Only 'Pedro' produces a candidate. 42/null/'' silently skipped.
    // Object without name/slug/title is skipped. No unresolved entry for skipped.
    expect(candidates).toHaveLength(1);
    expect(candidates[0].fromSlug).toBe('people/pedro');
    expect(unresolved).toHaveLength(0);
  });

  test('array of objects: uses .name, carries role into context', async () => {
    const { candidates } = await extractFrontmatterLinks(
      'deal/riveter-seed', 'deal' as never,
      { investors: [{ name: 'Sequoia', role: 'lead' }] }, resolver,
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0].context).toContain('Sequoia');
    expect(candidates[0].context).toContain('lead');
  });

  test('context enrichment — not bare field name', async () => {
    const { candidates } = await extractFrontmatterLinks(
      'companies/stripe', 'company' as never, { key_people: ['Pedro'] }, resolver,
    );
    // Per plan Finding 7: context must include field + value, not bare 'frontmatter.key_people'.
    expect(candidates[0].context).toBe('frontmatter.key_people: Pedro');
  });

  test('pageType filter — field ignored on non-matching page', async () => {
    // `company` field only fires on person pages. On a concept page it's ignored.
    const { candidates } = await extractFrontmatterLinks(
      'concepts/x', 'concept' as never, { company: 'Stripe' }, resolver,
    );
    expect(candidates).toHaveLength(0);
  });
});

describe('makeResolver — fallback chain', () => {
  // Minimal engine fake with controlled pages + findByTitleFuzzy.
  function makeFakeEngine(
    slugs: string[],
    fuzzyMap: Map<string, { slug: string; similarity: number }> = new Map(),
  ): BrainEngine {
    const lookup = new Set(slugs);
    let getPageCalls = 0;
    let fuzzyCalls = 0;
    let searchCalls = 0;
    const engine = {
      async getPage(slug: string) {
        getPageCalls++;
        return lookup.has(slug) ? { slug } as any : null;
      },
      async findByTitleFuzzy(name: string) {
        fuzzyCalls++;
        return fuzzyMap.get(name) ?? null;
      },
      async searchKeyword() {
        searchCalls++;
        return [];
      },
    } as unknown as BrainEngine;
    (engine as any)._counts = () => ({ getPageCalls, fuzzyCalls, searchCalls });
    return engine;
  }

  test('step 1: slug passthrough', async () => {
    const engine = makeFakeEngine(['people/pedro']);
    const r = makeResolver(engine);
    expect(await r.resolve('people/pedro')).toBe('people/pedro');
  });

  test('step 2: dir-hint construction', async () => {
    const engine = makeFakeEngine(['companies/stripe']);
    const r = makeResolver(engine);
    expect(await r.resolve('Stripe', 'companies')).toBe('companies/stripe');
  });

  test('step 3: pg_trgm fuzzy hit', async () => {
    const engine = makeFakeEngine(
      ['companies/brex'],
      new Map([['Brex Inc', { slug: 'companies/brex', similarity: 0.8 }]]),
    );
    const r = makeResolver(engine);
    expect(await r.resolve('Brex Inc', 'companies')).toBe('companies/brex');
  });

  test('batch mode NEVER calls searchKeyword (deterministic migration)', async () => {
    const engine = makeFakeEngine([]);
    const r = makeResolver(engine, { mode: 'batch' });
    const result = await r.resolve('Unknown Name', 'companies');
    expect(result).toBeNull();
    const counts = (engine as any)._counts();
    expect(counts.searchCalls).toBe(0);
  });

  test('cache: same name → single getPage call', async () => {
    const engine = makeFakeEngine(['people/pedro']);
    const r = makeResolver(engine);
    await r.resolve('people/pedro');
    await r.resolve('people/pedro');
    await r.resolve('people/pedro');
    const counts = (engine as any)._counts();
    expect(counts.getPageCalls).toBe(1);
  });

  test('unresolvable → null (no dead link written)', async () => {
    const engine = makeFakeEngine([]);
    const r = makeResolver(engine, { mode: 'batch' });
    expect(await r.resolve('Nonexistent Person', 'people')).toBeNull();
  });

  // ─── issue #972: resolveBasenameMatches ───────────────────────────────

  // Extended fake engine that also implements `getAllSlugs` so
  // resolveBasenameMatches has something to walk.
  function makeFakeEngineWithSlugs(slugs: string[]): BrainEngine {
    const lookup = new Set(slugs);
    let getAllCalls = 0;
    const engine = {
      async getPage(slug: string) {
        return lookup.has(slug) ? { slug } as any : null;
      },
      async findByTitleFuzzy() { return null; },
      async searchKeyword() { return []; },
      async getAllSlugs() {
        getAllCalls++;
        return new Set(slugs);
      },
    } as unknown as BrainEngine;
    (engine as any)._counts = () => ({ getAllCalls });
    return engine;
  }

  test('resolveBasenameMatches: exact tail hit returns the slug', async () => {
    const engine = makeFakeEngineWithSlugs([
      'projects/struktura',
      'people/alice',
    ]);
    const r = makeResolver(engine);
    expect(await r.resolveBasenameMatches!('struktura')).toEqual(['projects/struktura']);
  });

  test('resolveBasenameMatches: multi-match returns ALL hits', async () => {
    const engine = makeFakeEngineWithSlugs([
      'projects/struktura',
      'archive/struktura',
      'notes/struktura',
    ]);
    const r = makeResolver(engine);
    const out = await r.resolveBasenameMatches!('struktura');
    expect(out.sort()).toEqual([
      'archive/struktura',
      'notes/struktura',
      'projects/struktura',
    ]);
  });

  test('resolveBasenameMatches: case-insensitive fallback', async () => {
    const engine = makeFakeEngineWithSlugs(['companies/fast-weigh']);
    const r = makeResolver(engine);
    // Raw `Fast-Weigh` does not match the lowercase tail, but the
    // lowercased+slugified key does — both should hit.
    expect(await r.resolveBasenameMatches!('fast-weigh')).toEqual(['companies/fast-weigh']);
    expect(await r.resolveBasenameMatches!('Fast-Weigh')).toContain('companies/fast-weigh');
  });

  test('resolveBasenameMatches: no matches returns []', async () => {
    const engine = makeFakeEngineWithSlugs(['projects/struktura']);
    const r = makeResolver(engine);
    expect(await r.resolveBasenameMatches!('never-existed')).toEqual([]);
  });

  test('resolveBasenameMatches: scopes the index by sourceId (codex #972)', async () => {
    // Regression: a bare [[struktura]] in source A must NOT resolve to a
    // same-tail page in source B. makeResolver({sourceId}) must pass the
    // scope to getAllSlugs so the index only contains the source's slugs.
    let sawOpts: any;
    const bySource: Record<string, string[]> = {
      'src-a': ['projects/struktura'],
      'src-b': ['archive/struktura'],
    };
    const engine = {
      async getPage() { return null; },
      async findByTitleFuzzy() { return null; },
      async searchKeyword() { return []; },
      async getAllSlugs(opts?: { sourceId?: string }) {
        sawOpts = opts;
        const sid = opts?.sourceId;
        return new Set(sid ? (bySource[sid] ?? []) : Object.values(bySource).flat());
      },
    } as unknown as BrainEngine;
    const r = makeResolver(engine, { mode: 'batch', sourceId: 'src-a' });
    const out = await r.resolveBasenameMatches!('struktura');
    expect(sawOpts).toEqual({ sourceId: 'src-a' });
    expect(out).toEqual(['projects/struktura']);          // src-a only
    expect(out).not.toContain('archive/struktura');        // no cross-source
  });

  test('resolveBasenameMatches: no sourceId stays brain-wide (back-compat)', async () => {
    let sawOpts: any = 'unset';
    const engine = {
      async getPage() { return null; },
      async findByTitleFuzzy() { return null; },
      async searchKeyword() { return []; },
      async getAllSlugs(opts?: { sourceId?: string }) {
        sawOpts = opts;
        return new Set(['projects/struktura', 'archive/struktura']);
      },
    } as unknown as BrainEngine;
    const r = makeResolver(engine, { mode: 'batch' });
    const out = await r.resolveBasenameMatches!('struktura');
    expect(sawOpts).toBeUndefined();                        // unscoped call
    expect(out.sort()).toEqual(['archive/struktura', 'projects/struktura']);
  });

  test('resolveBasenameMatches: empty input returns []', async () => {
    const engine = makeFakeEngineWithSlugs(['projects/struktura']);
    const r = makeResolver(engine);
    expect(await r.resolveBasenameMatches!('')).toEqual([]);
    expect(await r.resolveBasenameMatches!('   ')).toEqual([]);
  });

  test('resolveBasenameMatches: index built once, reused across calls', async () => {
    const engine = makeFakeEngineWithSlugs([
      'projects/struktura',
      'archive/struktura',
    ]);
    const r = makeResolver(engine);
    await r.resolveBasenameMatches!('struktura');
    await r.resolveBasenameMatches!('struktura');
    await r.resolveBasenameMatches!('struktura');
    // Single getAllSlugs() call across three resolveBasenameMatches calls.
    expect((engine as any)._counts().getAllCalls).toBe(1);
  });

  test('resolveBasenameMatches: degrades gracefully when getAllSlugs missing', async () => {
    // Test seam for engines that don't implement getAllSlugs (legacy / mocks).
    const engine = {
      async getPage() { return null; },
      async findByTitleFuzzy() { return null; },
      async searchKeyword() { return []; },
    } as unknown as BrainEngine;
    const r = makeResolver(engine);
    expect(await r.resolveBasenameMatches!('struktura')).toEqual([]);
  });

  test('resolveBasenameMatches: handles top-level slugs (no `/`)', async () => {
    const engine = makeFakeEngineWithSlugs(['struktura', 'notes/struktura']);
    const r = makeResolver(engine);
    // Both should match because basename of `struktura` is `struktura`.
    const out = await r.resolveBasenameMatches!('struktura');
    expect(out.sort()).toEqual(['notes/struktura', 'struktura']);
  });

  test('opts.sourceId is forwarded to findByTitleFuzzy (twin of #1436 fix)', async () => {
    // Captures every (name, dirPrefix, minSimilarity, sourceId) call so we
    // can assert the resolver threads sourceId through. Without the wire-up,
    // findByTitleFuzzy would be called with sourceId=undefined and the SQL
    // could return cross-source slug suggestions that the FK filter
    // downstream silently drops.
    const calls: Array<{ name: string; dirPrefix?: string; minSimilarity?: number; sourceId?: string }> = [];
    const engine = {
      async getPage() { return null; },
      async findByTitleFuzzy(name: string, dirPrefix?: string, minSimilarity?: number, sourceId?: string) {
        calls.push({ name, dirPrefix, minSimilarity, sourceId });
        return null;
      },
      async searchKeyword() { return []; },
    } as unknown as BrainEngine;
    const r = makeResolver(engine, { mode: 'batch', sourceId: 'src-a' });
    await r.resolve('Alice Example', 'people');
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(c => c.sourceId === 'src-a')).toBe(true);
  });

  test('opts.sourceId omitted → findByTitleFuzzy receives undefined (back-compat)', async () => {
    const calls: Array<{ sourceId?: string }> = [];
    const engine = {
      async getPage() { return null; },
      async findByTitleFuzzy(_name: string, _dirPrefix?: string, _min?: number, sourceId?: string) {
        calls.push({ sourceId });
        return null;
      },
      async searchKeyword() { return []; },
    } as unknown as BrainEngine;
    const r = makeResolver(engine, { mode: 'batch' });
    await r.resolve('Alice Example', 'people');
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(c => c.sourceId === undefined)).toBe(true);
  });
});

describe('FRONTMATTER_LINK_MAP integrity', () => {
  test('every mapping has fields + type + direction + dirHint', () => {
    for (const m of FRONTMATTER_LINK_MAP) {
      expect(m.fields.length).toBeGreaterThan(0);
      expect(m.type).toBeTruthy();
      expect(['outgoing', 'incoming']).toContain(m.direction);
      expect(m.dirHint !== undefined).toBe(true);
    }
  });

  test('key_people maps to INCOMING works_at on company page', () => {
    const m = FRONTMATTER_LINK_MAP.find(m => m.fields.includes('key_people'));
    expect(m).toBeDefined();
    expect(m!.direction).toBe('incoming');
    expect(m!.pageType).toBe('company');
    expect(m!.type).toBe('works_at');
  });

  test('attendees maps to INCOMING attended on meeting page', () => {
    const m = FRONTMATTER_LINK_MAP.find(m => m.fields.includes('attendees'));
    expect(m!.direction).toBe('incoming');
    expect(m!.pageType).toBe('meeting');
    expect(m!.type).toBe('attended');
  });

  test('investors uses multi-dir hint (companies/funds/people)', () => {
    const m = FRONTMATTER_LINK_MAP.find(m => m.fields.includes('investors'));
    expect(Array.isArray(m!.dirHint)).toBe(true);
    expect(m!.dirHint).toContain('companies');
    expect(m!.dirHint).toContain('funds');
    expect(m!.dirHint).toContain('people');
  });
});


// ─────────────────────────────────────────────────────────────────
// v0.18.0 Step 4 — qualified wikilink syntax [[source-id:dir/slug]]
// ─────────────────────────────────────────────────────────────────
describe("extractEntityRefs — v0.18.0 qualified wikilinks", () => {
  test("[[wiki:topics/ai]] extracts with sourceId=wiki", () => {
    const refs = extractEntityRefs("See [[concepts/ai]] vs [[wiki:concepts/ai]] for wiki-specific take.");
    // One unqualified + one qualified.
    expect(refs.length).toBe(2);
    const qual = refs.find(r => r.sourceId === "wiki");
    expect(qual).toBeDefined();
    expect(qual!.slug).toBe("concepts/ai");
    expect(qual!.name).toBe("concepts/ai");
    const unqual = refs.find(r => r.sourceId === undefined);
    expect(unqual).toBeDefined();
    expect(unqual!.slug).toBe("concepts/ai");
  });

  test("[[gstack:projects/foo|Display Name]] preserves display + sourceId", () => {
    const refs = extractEntityRefs("See [[gstack:projects/foo|The Foo Project]] for details.");
    expect(refs.length).toBe(1);
    expect(refs[0]).toEqual({ name: "The Foo Project", slug: "projects/foo", dir: "projects", sourceId: "gstack", index: 4 });
  });

  test("qualified source-id format is validated (must match [a-z0-9-]+ kebab rules)", () => {
    // Uppercase source IDs are not qualified — fall through to unqualified wikilink or no match.
    const refs = extractEntityRefs("Legit: [[yc-media:concepts/seed]] Not legit: [[NotValid:concepts/x]]");
    const qualified = refs.filter(r => r.sourceId);
    expect(qualified.length).toBe(1);
    expect(qualified[0].sourceId).toBe("yc-media");
  });

  test("masking prevents unqualified regex from matching inside a qualified link", () => {
    // Without the mask, [[wiki:concepts/ai]] could also match as
    // unqualified with slug "wiki:concepts/ai" (invalid dir) — the
    // DIR_PATTERN whitelist normally blocks it, but masking is
    // defense-in-depth.
    const refs = extractEntityRefs("Ref: [[wiki:concepts/ai]]");
    expect(refs.length).toBe(1);
    expect(refs[0].sourceId).toBe("wiki");
  });

  test("markdown [Name](path) links always have no sourceId (unqualified by shape)", () => {
    const refs = extractEntityRefs("[Alice](people/alice-chen) met [[wiki:people/bob]]");
    const mdLink = refs.find(r => r.slug === "people/alice-chen");
    expect(mdLink!.sourceId).toBeUndefined();
    const wiki = refs.find(r => r.slug === "people/bob");
    expect(wiki!.sourceId).toBe("wiki");
  });
});

describe("v0.18.0 migration v22 — links_resolution_type", () => {
  test("migration v22 exists with CHECK constraint", async () => {
    const { MIGRATIONS } = await import("../src/core/migrate.ts");
    const v22 = MIGRATIONS.find(m => m.version === 22);
    expect(v22).toBeDefined();
    expect(v22!.name).toBe("links_resolution_type");
    expect(v22!.sql).toContain("ADD COLUMN IF NOT EXISTS resolution_type");
    expect(v22!.sql).toContain("links_resolution_type_check");
    expect(v22!.sql).toContain("qualified");
    expect(v22!.sql).toContain("unqualified");
  });
});


describe('parseTimelineEntries — Format 3: inline [Source: ..., YYYY-MM-DD] citations', () => {
  test('extracts an entry from a dated citation', () => {
    const entries = parseTimelineEntries('Closed the seed round. [Source: board notes, 2025-04-02]');
    expect(entries).toHaveLength(1);
    expect(entries[0].date).toBe('2025-04-02');
    expect(entries[0].summary).toBe('Closed the seed round.');
    expect(entries[0].detail).toBe('Source: board notes');
  });

  test('keeps commas inside the citation source', () => {
    const entries = parseTimelineEntries('Alice joined. [Source: email re: offer, signed, 2025-05-10]');
    expect(entries).toHaveLength(1);
    expect(entries[0].detail).toBe('Source: email re: offer, signed');
  });

  test('uses the full paragraph for a wrapped inline citation summary', () => {
    const entries = parseTimelineEntries(`The imported app showed product fit for commercial use
after the prototype demo. [Source: user interview, 2026-07-30]`);
    expect(entries).toHaveLength(1);
    expect(entries[0].date).toBe('2026-07-30');
    expect(entries[0].summary).toBe(
      'The imported app showed product fit for commercial use after the prototype demo.',
    );
    expect(entries[0].detail).toBe('Source: user interview');
  });

  test('does not double-extract a timeline bullet carrying its own citation', () => {
    const entries = parseTimelineEntries('- **2025-03-18** | Meeting notes [Source: notes, 2025-03-18]');
    expect(entries).toHaveLength(1); // bullet pass only
  });

  test('keeps a prose citation directly under a timeline bullet', () => {
    const entries = parseTimelineEntries(`- **2025-03-18** | Meeting notes
Follow-up decision recorded. [Source: memo, 2025-03-20]`);
    expect(entries).toHaveLength(2);
    expect(entries[0].date).toBe('2025-03-18');
    expect(entries[1]).toEqual({
      date: '2025-03-20',
      summary: 'Follow-up decision recorded.',
      detail: 'Source: memo',
      source: 'memo', // #3957: citation label carried in the dedup-key column
    });
  });

  test('ignores dated citations inside fenced code blocks', () => {
    const entries = parseTimelineEntries(`\`\`\`
Fake claim. [Source: generated fixture, 2025-01-01]
\`\`\`
Real claim. [Source: memo, 2025-01-02]`);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({
      date: '2025-01-02',
      summary: 'Real claim.',
      detail: 'Source: memo',
      source: 'memo', // #3957
    });
  });

  test('skips invalid calendar dates and bare citations', () => {
    expect(parseTimelineEntries('Claim. [Source: memo, 2026-13-45]')).toHaveLength(0);
    expect(parseTimelineEntries('[Source: import batch, 2025-07-01]')).toHaveLength(0);
  });
});
// ─── Frontmatter [[wikilink]] + slug-path resolution ──────────────────────
// Mainstream Obsidian authors frontmatter links as `related: ["[[Page]]"]`,
// and PARA-numbered vaults use digit-leading / nested slug paths like
// `[[90-people/nicolai]]`. Both were silently dropped: brackets were treated
// as part of the value and the step-1 slug regex (`^[a-z]…`) rejected
// digit-leading / nested paths, while full-path fuzzy scored below threshold.
// Fix: unwrapWikilink() before resolution + an exact getPage() for any
// slug-shaped value (exact-match only → no false positives).

describe('unwrapWikilink', () => {
  test('wrapped title → bare title', () => {
    expect(unwrapWikilink('[[Monday Range]]')).toBe('Monday Range');
  });
  test('wrapped slug-path (digit-leading folder) → bare slug', () => {
    expect(unwrapWikilink('[[90-people/nicolai]]')).toBe('90-people/nicolai');
  });
  test('wrapped nested slug-path → bare slug', () => {
    expect(unwrapWikilink('[[01-trading/wiki/strategies/opening-range-breakout]]'))
      .toBe('01-trading/wiki/strategies/opening-range-breakout');
  });
  test('strips |alias', () => {
    expect(unwrapWikilink('[[90-people/nicolai|Nicolai]]')).toBe('90-people/nicolai');
  });
  test('strips #heading', () => {
    expect(unwrapWikilink('[[Page#Section]]')).toBe('Page');
  });
  test('strips ^block', () => {
    expect(unwrapWikilink('[[Page^abc123]]')).toBe('Page');
  });
  test('surrounding whitespace tolerated', () => {
    expect(unwrapWikilink('  [[Page]]  ')).toBe('Page');
  });
  test('bare title passes through unchanged', () => {
    expect(unwrapWikilink('Monday Range')).toBe('Monday Range');
  });
  test('bare slug passes through unchanged', () => {
    expect(unwrapWikilink('90-people/nicolai')).toBe('90-people/nicolai');
  });
  test('partially-wrapped value is NOT unwrapped (anchored)', () => {
    // Not a wholly-wrapped value → left intact so existing behavior is exact.
    expect(unwrapWikilink('see [[Page]] for detail')).toBe('see [[Page]] for detail');
  });
});

describe('makeResolver — slug-path exact getPage (step 1 broadened)', () => {
  function fakeEngine(
    slugs: string[],
    fuzzyMap: Map<string, { slug: string; similarity: number }> = new Map(),
  ): BrainEngine {
    const lookup = new Set(slugs);
    return {
      async getPage(slug: string) { return lookup.has(slug) ? { slug } as any : null; },
      async findByTitleFuzzy(name: string) { return fuzzyMap.get(name) ?? null; },
      async searchKeyword() { return []; },
    } as unknown as BrainEngine;
  }

  test('digit-leading folder slug resolves via exact getPage', async () => {
    const r = makeResolver(fakeEngine(['90-people/nicolai']));
    expect(await r.resolve('90-people/nicolai')).toBe('90-people/nicolai');
  });

  test('nested (>2 segment) slug resolves via exact getPage', async () => {
    const r = makeResolver(fakeEngine(['01-trading/wiki/strategies/opening-range-breakout']));
    expect(await r.resolve('01-trading/wiki/strategies/opening-range-breakout'))
      .toBe('01-trading/wiki/strategies/opening-range-breakout');
  });

  test('regression: single-segment lowercase slug still resolves', async () => {
    const r = makeResolver(fakeEngine(['people/pedro']));
    expect(await r.resolve('people/pedro')).toBe('people/pedro');
  });

  test('exact-only: slug-shaped value with no matching page falls through (no false positive)', async () => {
    // `90-people/ghost` is slug-shaped but absent → step-1 getPage misses,
    // no fuzzy hit → null. Never invents an edge.
    const r = makeResolver(fakeEngine(['90-people/nicolai']));
    expect(await r.resolve('90-people/ghost')).toBeNull();
  });

  test('non-slug value still routes to fuzzy', async () => {
    const r = makeResolver(fakeEngine(
      ['01-trading/monday-range'],
      new Map([['Monday Range', { slug: '01-trading/monday-range', similarity: 1 }]]),
    ));
    expect(await r.resolve('Monday Range')).toBe('01-trading/monday-range');
  });
});

describe('makeResolver — exact path candidates for dotted and Obsidian-path values (#6701, #6623)', () => {
  function countingEngine(slugs: string[]): BrainEngine & { fuzzyCalls: () => number } {
    const lookup = new Set(slugs);
    let fuzzy = 0;
    return {
      async getPage(slug: string) { return lookup.has(slug) ? { slug } as any : null; },
      async findByTitleFuzzy() { fuzzy++; return null; },
      async searchKeyword() { return []; },
      fuzzyCalls: () => fuzzy,
    } as unknown as BrainEngine & { fuzzyCalls: () => number };
  }

  test('an Obsidian path with spaces and capitals resolves to the slug sync minted, without fuzzy', async () => {
    const engine = countingEngine(['sources/voice/2030-01-01-1200-call-with-mira']);
    const r = makeResolver(engine);
    expect(await r.resolve('sources/voice/2030-01-01 1200 Call with Mira')).toBe('sources/voice/2030-01-01-1200-call-with-mira');
    expect(engine.fuzzyCalls()).toBe(0);
  });

  test('a path with a .md suffix resolves to its page', async () => {
    const r = makeResolver(countingEngine(['people/mira-example']));
    expect(await r.resolve('people/Mira Example.md')).toBe('people/mira-example');
  });

  test('a dotted slug resolves by exact lookup', async () => {
    const engine = countingEngine(['companies/acme.io', 'notes/v1.0.0']);
    const r = makeResolver(engine);
    expect(await r.resolve('companies/acme.io')).toBe('companies/acme.io');
    expect(await r.resolve('notes/v1.0.0')).toBe('notes/v1.0.0');
    expect(engine.fuzzyCalls()).toBe(0);
  });

  test('a path with no page still falls through to null', async () => {
    const r = makeResolver(countingEngine(['people/mira-example']));
    expect(await r.resolve('people/Someone Else')).toBeNull();
  });
});

describe('extractFrontmatterLinks — [[wikilink]] related: values (end-to-end)', () => {
  function fakeEngine(
    slugs: string[],
    fuzzyMap: Map<string, { slug: string; similarity: number }> = new Map(),
  ): BrainEngine {
    const lookup = new Set(slugs);
    return {
      async getPage(slug: string) { return lookup.has(slug) ? { slug } as any : null; },
      async findByTitleFuzzy(name: string) { return fuzzyMap.get(name) ?? null; },
      async searchKeyword() { return []; },
    } as unknown as BrainEngine;
  }

  test('wrapped slug-path related: resolves (the core win)', async () => {
    const resolver = makeResolver(fakeEngine(['90-people/nicolai']));
    const { candidates, unresolved } = await extractFrontmatterLinks(
      'wiki/originals/ideas/note', 'note' as never,
      { related: '[[90-people/nicolai]]' }, resolver,
    );
    expect(unresolved).toHaveLength(0);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      fromSlug: 'wiki/originals/ideas/note',
      targetSlug: '90-people/nicolai',
      linkType: 'related_to',
      linkSource: 'frontmatter',
    });
  });

  test('wrapped nested slug-path related: resolves', async () => {
    const resolver = makeResolver(fakeEngine(['01-trading/wiki/strategies/opening-range-breakout']));
    const { candidates } = await extractFrontmatterLinks(
      'wiki/note', 'note' as never,
      { related: ['[[01-trading/wiki/strategies/opening-range-breakout]]'] }, resolver,
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0].targetSlug).toBe('01-trading/wiki/strategies/opening-range-breakout');
  });

  test('wrapped value with |alias resolves to the target', async () => {
    const resolver = makeResolver(fakeEngine(['90-people/nicolai']));
    const { candidates } = await extractFrontmatterLinks(
      'wiki/note', 'note' as never,
      { related: '[[90-people/nicolai|Nicolai]]' }, resolver,
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0].targetSlug).toBe('90-people/nicolai');
  });

  test('regression: bare slug related: still resolves', async () => {
    const resolver = makeResolver(fakeEngine(['90-people/nicolai']));
    const { candidates } = await extractFrontmatterLinks(
      'wiki/note', 'note' as never,
      { related: '90-people/nicolai' }, resolver,
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0].targetSlug).toBe('90-people/nicolai');
  });

  test('regression: wrapped title resolves via fuzzy (brackets harmless)', async () => {
    const resolver = makeResolver(fakeEngine(
      ['01-trading/monday-range'],
      new Map([['Monday Range', { slug: '01-trading/monday-range', similarity: 1 }]]),
    ));
    const { candidates } = await extractFrontmatterLinks(
      'wiki/note', 'note' as never,
      { related: '[[Monday Range]]' }, resolver,
    );
    expect(candidates).toHaveLength(1);
    expect(candidates[0].targetSlug).toBe('01-trading/monday-range');
  });

  test('unknown wrapped slug → unresolved (no crash), original value preserved', async () => {
    const resolver = makeResolver(fakeEngine(['90-people/nicolai']));
    const { candidates, unresolved } = await extractFrontmatterLinks(
      'wiki/note', 'note' as never,
      { related: '[[99-archive/does-not-exist]]' }, resolver,
    );
    expect(candidates).toHaveLength(0);
    expect(unresolved).toHaveLength(1);
    expect(unresolved[0]).toEqual({ field: 'related', name: '[[99-archive/does-not-exist]]' });
  });
});

// ─── #2367: normalizeBasename must keep non-Latin scripts ──────────────
//
// normalizeBasename previously stripped everything outside [a-z0-9\s-],
// so a CJK basename collapsed to '' (every lookup missed) and accented
// names diverged from slugifySegment ('Café' → 'caf' vs 'cafe'). It now
// follows slugifySegment's normalization (NFD → strip accents → NFC →
// lowercase → SLUG_WORD_CHARS filter) and then folds stroke letters to
// ASCII via latin-fold (#4855) — so the key can differ from a page slug
// that kept đ/ø/ł; the dir-hint candidate step tries both forms (see the
// #4855 describe at the end of this file).

describe('normalizeBasename — CJK + accent folding (#2367)', () => {
  test('Korean display name normalizes to the slugifySegment form, not empty', () => {
    expect(normalizeBasename('루카텍 올핸즈 미팅')).toBe('루카텍-올핸즈-미팅');
  });

  test('accented name folds like slugifySegment (Café → cafe, not caf)', () => {
    expect(normalizeBasename('Café Notes')).toBe('cafe-notes');
  });

  test('ASCII keys unchanged from the old behavior', () => {
    expect(normalizeBasename('Fast-Weigh')).toBe('fast-weigh');
    expect(normalizeBasename('Alice Smith')).toBe('alice-smith');
    expect(normalizeBasename('v1.0.0_beta!')).toBe('v100beta');
  });

  test('basename index: spaced CJK display name hits the hyphenated slug tail', () => {
    const idx = buildBasenameIndex(['meetings/루카텍-올핸즈-미팅']);
    expect(queryBasenameIndex(idx, '루카텍 올핸즈 미팅'))
      .toEqual(['meetings/루카텍-올핸즈-미팅']);
  });

  // Stroke letters (đ ł ø ß …) have no Unicode decomposition, so the accent
  // strip leaves them unfolded and the key diverges from the ASCII page slug
  // — the lookup then misses in silence. Each name here carries BOTH a
  // decomposing accent (folded by the strip) and a stroke letter (folded by
  // the shared table), so a half-fix handling only one class still fails.
  test('stroke letters fold to the ASCII form the page slug uses', () => {
    expect(normalizeBasename('Đức Example')).toBe('duc-example');
    expect(normalizeBasename('Łukasz Example')).toBe('lukasz-example');
    expect(normalizeBasename('Søren Example')).toBe('soren-example');
  });

  test('basename index: a stroke-letter display name hits its ASCII slug tail', () => {
    const idx = buildBasenameIndex(['people/duc-example', 'people/lukasz-example']);
    expect(queryBasenameIndex(idx, 'Đức Example')).toEqual(['people/duc-example']);
    expect(queryBasenameIndex(idx, 'Łukasz Example')).toEqual(['people/lukasz-example']);
  });

  // A spaced separator ("Backlog - vault") keeps its hyphen AND gains one per
  // space, so the key read "backlog---vault" while sync mints the slug tail
  // "backlog-vault" (slugifySegment collapses hyphen runs). Every such wikilink
  // missed the index in silence.
  test('hyphen runs collapse like slugifySegment', () => {
    expect(normalizeBasename('Backlog - vault')).toBe('backlog-vault');
    expect(normalizeBasename('Implications - The Linchpin')).toBe('implications-the-linchpin');
    expect(normalizeBasename('Releases -- v2')).toBe('releases-v2');
    expect(normalizeBasename('- Draft -')).toBe('draft');
  });

  test('basename index: a spaced-dash display name hits its slug tail', () => {
    const idx = buildBasenameIndex(['50-backlog/backlog-vault']);
    expect(queryBasenameIndex(idx, 'Backlog - vault')).toEqual(['50-backlog/backlog-vault']);
  });

  test('index side folds too, so a stroke-letter slug stays reachable', () => {
    // Symmetry: both sides run through normalizeBasename, so a page whose own
    // slug kept the stroke letter still answers to the ASCII display name.
    const idx = buildBasenameIndex(['people/đuc-example']);
    expect(queryBasenameIndex(idx, 'Duc Example')).toEqual(['people/đuc-example']);
  });

  test('end-to-end: bare CJK wikilink resolves via the basename index', async () => {
    const idx = buildBasenameIndex(['meetings/루카텍-올핸즈-미팅']);
    const resolver: SlugResolver = {
      resolve: async () => null,
      resolveBasenameMatches: async (name) => queryBasenameIndex(idx, name),
    };
    const { candidates } = await extractPageLinks(
      'notes/weekly', '어제 [[루카텍 올핸즈 미팅]] 노트 참고.',
      {}, 'concept', resolver, { globalBasename: true },
    );
    const resolved = candidates.filter(c => c.linkSource === 'wikilink-resolved');
    expect(resolved.map(c => c.targetSlug)).toEqual(['meetings/루카텍-올핸즈-미팅']);
  });

  test('makeResolver step 2 dir-hint slugifies accented names like the slug grammar', async () => {
    // The resolver used an inline clone of the old ASCII-only normalizer for
    // its dir-hint candidate ('Café Notes' + 'notes' → 'notes/caf-notes'),
    // which could never match a page slugged by slugifySegment.
    const engine = {
      async getPage(slug: string) {
        return slug === 'notes/cafe-notes' ? { slug } as any : null;
      },
      async findByTitleFuzzy() { return null; },
      async searchKeyword() { return []; },
    } as unknown as BrainEngine;
    const r = makeResolver(engine, { mode: 'batch' });
    expect(await r.resolve('Café Notes', 'notes')).toBe('notes/cafe-notes');
  });

  test('makeResolver.resolveBasenameMatches finds CJK slugs from getAllSlugs', async () => {
    const engine = {
      async getPage() { return null; },
      async findByTitleFuzzy() { return null; },
      async searchKeyword() { return []; },
      async getAllSlugs() { return ['meetings/루카텍-올핸즈-미팅', 'people/alice']; },
    } as unknown as BrainEngine;
    const r = makeResolver(engine, { mode: 'batch' });
    expect(await r.resolveBasenameMatches!('루카텍 올핸즈 미팅'))
      .toEqual(['meetings/루카텍-올핸즈-미팅']);
  });
});

// ─── #4062: table-escaped pipes + bare-wikilink flag-off candidates ────

describe('#4062 — escaped-pipe wikilinks (markdown tables)', () => {
  test('pass 2b: [[dir/slug\\|Alias]] strips the escape backslash from the slug', () => {
    const refs = extractEntityRefs('| [[companies/example-co\\|Example Co]] | note |');
    expect(refs.length).toBe(1);
    expect(refs[0].slug).toBe('companies/example-co');
    expect(refs[0].name).toBe('Example Co');
  });

  test('pass 2a: qualified [[src:dir/slug\\|Alias]] strips the escape backslash', () => {
    const refs = extractEntityRefs('| [[wiki:companies/example-co\\|X]] | note |');
    expect(refs.length).toBe(1);
    expect(refs[0].slug).toBe('companies/example-co');
    expect(refs[0].sourceId).toBe('wiki');
  });

  test('pass 2c: generic [[bare-name\\|Alias]] strips the escape backslash', () => {
    const refs = extractEntityRefs('| [[example-rail\\|Example Rail]] | note |');
    expect(refs.length).toBe(1);
    expect(refs[0].slug).toBe('example-rail');
    expect(refs[0].needsResolution).toBe(true);
  });

  test('escaped pipe before .md suffix still strips the extension', () => {
    const refs = extractEntityRefs('| [[companies/example-co.md\\|Example]] |');
    expect(refs.length).toBe(1);
    expect(refs[0].slug).toBe('companies/example-co');
  });
});

describe('#4062 — bare [[name]] emits a root-exact direct candidate flag-off', () => {
  const resolver: SlugResolver = {
    async resolve() { return null; },
    async resolveBasenameMatches(name: string) {
      return name === 'example-rail' ? ['example-rail', 'projects/example-rail'] : [];
    },
  };

  test('flag-off: [[example-rail]] yields a verb-typed root-exact candidate', async () => {
    const r = await extractPageLinks(
      'notes/some-page', 'see [[example-rail]] for details', {}, 'concept' as any,
      resolver, { globalBasename: false, skipFrontmatter: true },
    );
    expect(r.candidates.length).toBe(1);
    expect(r.candidates[0].targetSlug).toBe('example-rail');
    expect(r.candidates[0].linkType).toBe('mentions');
    expect(r.candidates[0].linkSource).toBe('markdown');
  });

  test('flag-off: display alias slugifies to the root-exact target', async () => {
    const r = await extractPageLinks(
      'notes/some-page', 'see [[Example Rail]] for details', {}, 'concept' as any,
      resolver, { globalBasename: false, skipFrontmatter: true },
    );
    expect(r.candidates.map(c => c.targetSlug)).toEqual(['example-rail']);
  });

  test('flag-off: self-loop guarded — [[own-slug]] on the root page emits nothing', async () => {
    const r = await extractPageLinks(
      'example-rail', 'this page is [[example-rail]] itself', {}, 'concept' as any,
      resolver, { globalBasename: false, skipFrontmatter: true },
    );
    expect(r.candidates.length).toBe(0);
  });

  test('flag-on: root-exact match not double-emitted (direct candidate covers it)', async () => {
    const r = await extractPageLinks(
      'notes/some-page', 'see [[example-rail]] for details', {}, 'concept' as any,
      resolver, { globalBasename: true, skipFrontmatter: true },
    );
    const targets = r.candidates.map(c => `${c.targetSlug}:${c.linkType}`).sort();
    // Root-exact gets the direct verb-typed edge; the OTHER basename match
    // keeps the wikilink_basename provenance.
    expect(targets).toEqual([
      'example-rail:mentions',
      'projects/example-rail:wikilink_basename',
    ]);
  });
});

// ─── Role-prior suppression in Timeline / See-also / machine-list sections ─
//
// The page-role prior (advisor/employee/partner bio language biasing bare
// person→company links) must not type list-shaped links inside Timeline or
// See-also sections — that is what re-minted thousands of unevidenced
// works_at/advises edges on re-import. Per-edge verbs still win everywhere.
describe('extractPageLinks — role prior suppressed in Timeline/See-also', () => {
  // Real entity pages separate the bio from Timeline/See-also by far more
  // than the 240-char per-edge window; the padding keeps the fixtures from
  // letting per-edge verb regexes see bio text (that bleed is pre-existing
  // behavior, not what these tests exercise).
  const advisorBio =
    'Jane is an advisor to several startups and serves as advisor across fintech.\n' +
    'Filler context about the neighborhood, the weather, and travel plans. '.repeat(6) + '\n';

  test('advisor bio no longer types a Timeline company link (advises -> mentions)', async () => {
    const content =
      advisorBio +
      '\n## Timeline\n' +
      '- 2026-05-12 — met with [Acme](companies/acme) about the roadmap\n';
    const { candidates } = await extractPageLinks('people/jane', content, {}, 'person', allowAllResolver);
    const acme = candidates.find(c => c.targetSlug === 'companies/acme');
    expect(acme).toBeDefined();
    expect(acme!.linkType).toBe('mentions');
  });

  test('advisor bio still types a prose company link outside those sections', async () => {
    const content =
      advisorBio +
      '\nShe spends most weeks with [Acme](companies/acme) and the broader group.\n' +
      '\n## Timeline\n- 2026-05-12 — quarterly review\n';
    const { candidates } = await extractPageLinks('people/jane', content, {}, 'person', allowAllResolver);
    const acme = candidates.find(c => c.targetSlug === 'companies/acme');
    expect(acme).toBeDefined();
    expect(acme!.linkType).toBe('advises');
  });

  test('per-edge verb inside Timeline still wins over suppression', async () => {
    const content =
      advisorBio +
      '\n## Timeline\n' +
      '- 2026-05-12 — Jane is an advisor to [Acme](companies/acme) as of this week\n';
    const { candidates } = await extractPageLinks('people/jane', content, {}, 'person', allowAllResolver);
    const acme = candidates.find(c => c.targetSlug === 'companies/acme');
    expect(acme).toBeDefined();
    expect(acme!.linkType).toBe('advises');
  });

  test('See-also bare wikilink stays mentions despite employee bio', async () => {
    const content =
      'Jane is a senior engineer at somewhere important.\n' +
      'Filler context about the neighborhood, the weather, and travel plans. '.repeat(6) + '\n' +
      '\n## See also\n- [[companies/acme]]\n';
    const { candidates } = await extractPageLinks('people/jane', content, {}, 'person', allowAllResolver);
    const acme = candidates.find(c => c.targetSlug === 'companies/acme');
    expect(acme).toBeDefined();
    expect(acme!.linkType).toBe('mentions');
  });

  test('section ends at the next same-level heading — prior applies again after', async () => {
    const content =
      advisorBio +
      '\n## Timeline\n- 2026-05-12 — planning\n' +
      '\n## Work\nCurrent focus is [Acme](companies/acme) strategy.\n';
    const { candidates } = await extractPageLinks('people/jane', content, {}, 'person', allowAllResolver);
    const acme = candidates.find(c => c.targetSlug === 'companies/acme');
    expect(acme).toBeDefined();
    expect(acme!.linkType).toBe('advises');
  });

  test('a `## Timeline` line inside a fenced code block does not open a suppression range', async () => {
    // Headings are matched on the code-stripped content (same length-preserving
    // mask the passes use), so a fence quoting a heading never blanks the
    // prior for the prose that follows it.
    const content =
      advisorBio +
      '\n```md\n## Timeline\n```\n' +
      '\nShe spends most weeks with [Acme](companies/acme) and the broader group.\n';
    const { candidates } = await extractPageLinks('people/jane', content, {}, 'person', allowAllResolver);
    const acme = candidates.find(c => c.targetSlug === 'companies/acme');
    expect(acme).toBeDefined();
    expect(acme!.linkType).toBe('advises');
  });

  test('machine-list sections (Related / Email mention links) are suppressed too', async () => {
    const content =
      'Jane is an advisor to several startups and serves as advisor across fintech.\n' +
      'Filler context about the neighborhood, the weather, and travel plans. '.repeat(6) + '\n' +
      '\n## Related\n- [[companies/acme]]\n' +
      '\n## Email mention links\n- mentions [[companies/beta-corp]] — forwarded thread\n';
    const { candidates } = await extractPageLinks('people/jane', content, {}, 'person', allowAllResolver);
    for (const t of ['companies/acme', 'companies/beta-corp']) {
      const c = candidates.find(x => x.targetSlug === t);
      expect(c).toBeDefined();
      expect(c!.linkType).toBe('mentions');
    }
  });

  // EntityRef.index half: the display text also appears in the bio, so
  // first-occurrence anchoring (content.indexOf) lands in the bio and its
  // 'advisor to' verb types the Timeline link even with suppression alone.
  test('Timeline link to a bio-named entity anchors at the link, not the bio mention', async () => {
    const content =
      'Jane is an advisor to Acme and serves as advisor across fintech.\n' +
      'Filler context about the neighborhood, the weather, and travel plans. '.repeat(6) + '\n' +
      '\n## Timeline\n' +
      '- 2026-05-12 — met with [Acme](companies/acme) about the roadmap\n';
    const { candidates } = await extractPageLinks('people/jane', content, {}, 'person', allowAllResolver);
    const acme = candidates.find(c => c.targetSlug === 'companies/acme');
    expect(acme).toBeDefined();
    expect(acme!.linkType).toBe('mentions');
  });

  // A column-0 tag line (`#links`) is not an ATX heading — it must not open
  // a suppression span that runs to EOF.
  test('a `#links` tag line at column 0 does not suppress the prior', async () => {
    const content =
      advisorBio +
      '#links\n' +
      'She spends most weeks with [Acme](companies/acme) and the broader group.\n';
    const { candidates } = await extractPageLinks('people/jane', content, {}, 'person', allowAllResolver);
    const acme = candidates.find(c => c.targetSlug === 'companies/acme');
    expect(acme).toBeDefined();
    expect(acme!.linkType).toBe('advises');
  });
});

// #4062 lane, #4855 grammar: the flag-off root-exact candidate tried ONLY
// slugifyPath, which keeps stroke letters (`đuc-example`) while a brain that
// synced the folded name lives at `duc-example`. Try both grammars — exact
// slugs, existence-checked downstream — so `[[Đức Example]]` reaches either.
describe('#4062 — bare [[name]] direct candidate tries both slug grammars', () => {
  const resolver: SlugResolver = { async resolve() { return null; } };

  test('flag-off: a stroke-letter wikilink emits the folded AND unfolded root slugs', async () => {
    const r = await extractPageLinks(
      'notes/some-page', 'met [[Đức Example]] today', {}, 'concept' as any,
      resolver, { globalBasename: false, skipFrontmatter: true },
    );
    expect(r.candidates.map(c => c.targetSlug).sort()).toEqual(['duc-example', 'đuc-example']);
    expect(new Set(r.candidates.map(c => c.linkSource))).toEqual(new Set(['markdown']));
  });

  test('flag-off: an ASCII wikilink still emits exactly one candidate (grammars agree)', async () => {
    const r = await extractPageLinks(
      'notes/some-page', 'see [[Example Rail]]', {}, 'concept' as any,
      resolver, { globalBasename: false, skipFrontmatter: true },
    );
    expect(r.candidates.map(c => c.targetSlug)).toEqual(['example-rail']);
  });

  test('flag-off: self-loop guard covers the folded form too', async () => {
    const r = await extractPageLinks(
      'duc-example', 'this is [[Đức Example]] itself', {}, 'concept' as any,
      resolver, { globalBasename: false, skipFrontmatter: true },
    );
    expect(r.candidates.map(c => c.targetSlug)).toEqual(['đuc-example']);
  });
});

// ─── #4855: the dir-hint candidate step tries BOTH slug grammars ──────────
//
// normalizeBasename folds stroke letters to ASCII (latin-fold), but the
// page-slug grammar (sync.ts slugifySegment, #3417) deliberately keeps them,
// so a page synced from `Đức Example.md` lives at 'people/đuc-example'. The
// dir-hint step must try the unfolded form too, or a hint hit turns into a
// miss — fatal on the FS resolver, which has no fuzzy step 3 to rescue it.

describe('makeResolver — dir-hint step tries both slug grammars (#4855)', () => {
  function pagesOnly(slugs: string[]): BrainEngine {
    const lookup = new Set(slugs);
    return {
      async getPage(slug: string) { return lookup.has(slug) ? { slug } as any : null; },
      async findByTitleFuzzy() { return null; },
      async searchKeyword() { return []; },
    } as unknown as BrainEngine;
  }

  test('unfolded page slug (sync grammar) still resolves from the stroke-letter display name', async () => {
    const r = makeResolver(pagesOnly(['people/đuc-example']));
    expect(await r.resolve('Đức Example', 'people')).toBe('people/đuc-example');
  });

  test('folded ASCII page slug resolves from the same display name', async () => {
    const r = makeResolver(pagesOnly(['people/duc-example']));
    expect(await r.resolve('Đức Example', 'people')).toBe('people/duc-example');
  });
});

// #4995: markdown links carrying a `#anchor` either produced an unmatchable
// slug (pass 1 kept `x.md#anchor` in the slug) or matched nothing (sameDir
// pass excluded `#`), while every wikilink regex already stripped anchors. A
// brain that links with anchors had an empty graph. Pass-1 targets are also
// lowercased: validateSlug stores every slug lowercase on both engines, so a
// mixed-case candidate could never resolve.
describe('#4995 — markdown link anchors are stripped, pass-1 targets lowercased', () => {
  test('pass-1 dir-shaped link drops the anchor and the .md', () => {
    expect(extractEntityRefs('[D](registry/sessions/tally.md#x)')).toEqual([
      { name: 'D', slug: 'registry/sessions/tally', dir: 'registry', index: 0 },
    ]);
    expect(extractEntityRefs('[D](registry/sessions/tally#x)')[0].slug).toBe('registry/sessions/tally');
    expect(extractEntityRefs('[D](../registry/tally.md#a b)')[0]).toEqual(
      { name: 'D', slug: 'registry/tally', dir: 'registry', upLevels: 1, index: 0 },
    );
  });

  test('sameDir link drops the anchor (bare and ./ arms)', () => {
    expect(extractEntityRefs('See [see](b.md#section).').filter(r => r.sameDir)).toEqual([
      { name: 'see', slug: 'b', dir: '', sameDir: true, index: 4 },
    ]);
    const dot = extractEntityRefs('[x](./beta.md#section)').filter(r => r.sameDir);
    expect(dot).toHaveLength(1);
    expect(dot[0].slug).toBe('beta');
  });

  test('extractPageLinks emits the anchored sibling as a candidate', async () => {
    const { candidates } = await extractPageLinks(
      'a', 'See [see](b.md#section).', {}, 'concept', nullResolver, { skipFrontmatter: true },
    );
    expect(candidates.map(c => c.targetSlug)).toEqual(['b']);
  });

  test('extractPageLinks lowercases pass-1 and wikilink targets', async () => {
    const md = await extractPageLinks(
      'x', '[D](registry/DECISIONS.md)', {}, 'concept', nullResolver, { skipFrontmatter: true },
    );
    expect(md.candidates.map(c => c.targetSlug)).toEqual(['registry/decisions']);
    const wiki = await extractPageLinks(
      'x', 'See [[people/Alice]].', {}, 'concept', nullResolver, { skipFrontmatter: true, globalBasename: false },
    );
    expect(wiki.candidates.map(c => c.targetSlug)).toContain('people/alice');
  });
});

describe('#11006 — Obsidian table-escaped wikilinks [[name\\|alias]]', () => {
  test('extractMarkdownLinks strips trailing escape backslash on bare and path targets', () => {
    const bare = extractMarkdownLinks('| [[Alice\\|Ali]] | note |');
    expect(bare).toEqual([{ name: 'Ali', relTarget: 'Alice.md' }]);

    const withExt = extractMarkdownLinks('| [[people/alice.md\\|Ali]] | note |');
    expect(withExt).toEqual([{ name: 'Ali', relTarget: 'people/alice.md' }]);

    const withHeading = extractMarkdownLinks('| [[Alice#Bio\\|Ali]] | note |');
    expect(withHeading).toEqual([{ name: 'Ali', relTarget: 'Alice.md' }]);
  });

  test('extractEntityRefs trims whitespace left before an escaped pipe', () => {
    const refs = extractEntityRefs('| [[Alice \\| Ali]] | note |');
    expect(refs).toHaveLength(1);
    expect(refs[0]!.slug).toBe('Alice');
    expect(refs[0]!.name).toBe('Ali');
  });

  test('unwrapWikilink strips trailing escape backslash in frontmatter wikilinks', () => {
    expect(unwrapWikilink('[[Alice\\|Ali]]')).toBe('Alice');
    expect(unwrapWikilink('[[people/alice \\| Ali]]')).toBe('people/alice');
  });

  test('ordinary wikilinks, anchors, and inner backslashes remain unaffected', () => {
    expect(extractEntityRefs('[[Alice|Ali]]')[0]!.slug).toBe('Alice');
    expect(extractEntityRefs('[[Alice]]')[0]!.slug).toBe('Alice');
    expect(extractEntityRefs('[[Alice#h\\|Ali]]')[0]!.slug).toBe('Alice');
    expect(extractEntityRefs('[[a\\b]]')[0]!.slug).toBe('a\\b');
  });
});

describe('inferLinkType target guard (#6191)', () => {
  test('works_at never points at a meeting or person page', () => {
    expect(inferLinkType('person', 'Discussed pricing with the VP of Sales at [Q3 Kickoff](meetings/2026-q3-kickoff).', undefined,
      'meetings/2026-q3-kickoff', 'meeting')).toBe('mentions');
    expect(inferLinkType('person', 'She is Head of Platform, reporting to [Bob](people/bob-example).', undefined,
      'people/bob-example', 'person')).toBe('mentions');
    expect(inferLinkType('concept', 'The head of research presented at [Offsite](meetings/offsite).', undefined,
      'meetings/offsite', undefined)).toBe('mentions');
  });

  test('an unknown type falls back to the slug: people/, meetings/ and calendar/ are not employers', () => {
    expect(inferLinkType('person', 'Engineer at [Bob](people/bob-example).', undefined, 'people/bob-example', null)).toBe('mentions');
    expect(inferLinkType('person', 'Engineer at [Standup](calendar/standup).', undefined, 'calendar/standup', null)).toBe('mentions');
  });

  test('employers keep works_at', () => {
    expect(inferLinkType('person', 'Alice is an engineer at [Acme](companies/acme-example).', undefined, 'companies/acme-example', 'company')).toBe('works_at');
    expect(inferLinkType('person', 'Alice works at [Acme Labs](orgs/acme-labs).', undefined, 'orgs/acme-labs', 'organization')).toBe('works_at');
  });

  test('founded and invested_in never point at a meeting', () => {
    expect(inferLinkType('person', 'Founded the company right after [Kickoff](meetings/kickoff).', undefined, 'meetings/kickoff', 'meeting')).toBe('mentions');
    expect(inferLinkType('person', 'She founded it with [Bob](people/bob-example).', undefined, 'people/bob-example', 'person')).toBe('founded');
  });

  test('a person target keeps its own verb in "works at [A] and advises [B]"', () => {
    const ctx = 'Alice works at [Acme](companies/acme-example) and advises [Bob](people/bob-example).';
    expect(inferLinkType('person', ctx, undefined, 'companies/acme-example', 'company')).toBe('works_at');
    expect(inferLinkType('person', ctx, undefined, 'people/bob-example', 'person')).toBe('advises');
  });
});

describe('#9727: founded, invested_in and advises never type an edge to a meeting or a document', () => {
  const typeOf = (pageType: string, context: string, slug: string, targetType?: string | null) =>
    inferLinkType(pageType as any, context, undefined, slug, targetType, context.indexOf(slug));

  test('invested_in toward an email stays mentions', () => {
    const slug = 'emails/2024/07/2024-07-18-intro-acme-example';
    expect(typeOf('company', `Acme-example invested in a new round [Source: email, [[${slug}]]].`, slug, 'email')).toBe('mentions');
  });

  test('founded toward a source document stays mentions', () => {
    const slug = 'sources/2026-09-14-screening-call';
    expect(typeOf('company', `Founded in 2023 by alice-example [Source: [[${slug}]]]`, slug, 'source')).toBe('mentions');
  });

  test('advises toward a meeting stays mentions, by type and by slug', () => {
    const slug = 'meetings/2026-10-19-team-sync';
    expect(typeOf('company', `alice-example advised cutting the deck [[${slug}]]`, slug, 'meeting')).toBe('mentions');
    expect(typeOf('company', `alice-example advised cutting the deck [[${slug}]]`, slug, undefined)).toBe('mentions');
  });

  test('document targets refuse the verbs by slug prefix when the type is unknown', () => {
    for (const verb of ['founded', 'invested_in', 'advises']) {
      for (const slug of ['emails/x', 'conversations/x', 'sources/x', 'notes/x', 'inbox/x', 'meetings/x']) {
        expect(targetTakesVerb(verb, slug, undefined)).toBe(false);
      }
    }
  });

  test('companies and people keep the verbs', () => {
    expect(typeOf('person', 'alice-example advises [[companies/acme-example]] on pricing.', 'companies/acme-example', 'company')).toBe('advises');
    expect(typeOf('person', 'alice-example invested in [[companies/acme-example]] in 2024.', 'companies/acme-example', 'company')).toBe('invested_in');
    for (const verb of ['founded', 'invested_in', 'advises']) {
      expect(targetTakesVerb(verb, 'people/bob-example', 'person')).toBe(true);
      expect(targetTakesVerb(verb, 'companies/acme-example', 'company')).toBe(true);
    }
  });
});
