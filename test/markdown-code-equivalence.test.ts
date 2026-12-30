import { describe, expect, test } from 'bun:test';
import { inlineCodeEndAt, scanMarkdownCode, type MarkdownCodeMap } from '../src/core/fence-scan.ts';
import { stripCodeBlocks } from '../src/core/markdown-code.ts';

/**
 * The per-character stripCodeBlocks the slice-copying version replaced, kept verbatim as the oracle, plus the
 * commonMarkComments branch written the plain way (no caching).
 */
function referenceStripCodeBlocks(content: string, opts: { onHtmlComment?: (start: number, end: number) => void; commonMarkComments?: boolean } = {}): string {
  let fence: string | undefined;
  let inline: MarkdownCodeMap | undefined;
  let out = '';
  let i = 0;
  let htmlLineEnd = -1;
  while (i < content.length) {
    if (i === 0 || content[i - 1] === '\n') {
      const newline = content.indexOf('\n', i);
      const end = newline === -1 ? content.length : newline + 1;
      const line = content.slice(i, end);
      const marker = /^ {0,3}(`{3,}|~{3,})([^\n]*)/.exec(line);
      if (fence || (marker && (marker[1][0] === '~' || !marker[2].includes('`')))) {
        if (!fence) fence = marker![1];
        else if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
        out += line.replace(/[^\r\n]/g, ' ');
        i = end;
        continue;
      }
    }
    if (opts.onHtmlComment && !opts.commonMarkComments && content.startsWith('<!--', i)) {
      const close = content.indexOf('-->', i + 4);
      const end = close === -1 ? content.length : close + 3;
      opts.onHtmlComment(i, end);
      out += content.slice(i, end).replace(/[^\r\n]/g, ' ');
      i = end;
      continue;
    }
    if (opts.onHtmlComment && opts.commonMarkComments && content.startsWith('<!--', i)) {
      // The same approximation of CommonMark 0.31, without the caching, so the fuzz checks the cache, not the spec;
      // link-extraction.test.ts checks cases whose expected output follows CommonMark. First on its line after
      // indent and list or quote markers, or later on the line an HTML block's comment ended on, <!-- opens a block
      // comment, to the next --> or the end. Elsewhere: escaped is
      // text, <!--> and <!---> are empty comments, and a comment needs --> before the paragraph ends (a blank line,
      // or a line starting a heading, fence, quote unless already quoted, bullet or `1.` item, or comment block).
      const lineStart = Math.max(content.lastIndexOf('\n', i - 1), content.lastIndexOf('\r', i - 1)) + 1;
      const block = i < htmlLineEnd
        || (i - lineStart <= 64 && /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t])))*[ \t]*$/.test(content.slice(lineStart, i)));
      const slashes = block ? 0 : /\\*$/.exec(content.slice(0, i))![0].length;
      const close = content.indexOf('-->', i + 4);
      const quoted = /^ {0,3}>/.test(content.slice(lineStart, Math.min(i, lineStart + 4)));
      const paragraphEnd = (quoted
        ? /(?:\r\n|\r(?!\n)|\n)(?=((?: {0,3}>[ \t]?)*))\1(?:[ \t]*(?:\r\n|\r|\n|$)| {0,3}(?:```|~~~|#{1,6}(?:[ \t]|\r|\n|$)|[-*+][ \t]+[^ \t\r\n]|1[.)][ \t]+[^ \t\r\n]|<!--))/
        : /(?:\r\n|\r(?!\n)|\n)(?:[ \t]*(?:\r\n|\r|\n|$)| {0,3}(?:```|~~~|#{1,6}(?:[ \t]|\r|\n|$)|>|[-*+][ \t]+[^ \t\r\n]|1[.)][ \t]+[^ \t\r\n]|<!--))/)
        .exec(content.slice(i));
      let end: number;
      if (slashes % 2 === 1) end = -1;
      else if (content.startsWith('<!-->', i)) end = i + 5;
      else if (content.startsWith('<!--->', i)) end = i + 6;
      else if (block) end = close === -1 ? content.length : close + 3;
      else end = close !== -1 && (!paragraphEnd || close < i + paragraphEnd.index) ? close + 3 : -1;
      if (end === -1) {
        out += '<!--';
        i += 4;
        continue;
      }
      if (block) {
        const nextBreak = content.slice(end).search(/[\r\n]/);
        htmlLineEnd = Math.max(htmlLineEnd, nextBreak === -1 ? content.length : end + nextBreak);
      }
      opts.onHtmlComment(i, end);
      out += content.slice(i, end).replace(/[^\r\n]/g, ' ');
      i = end;
      continue;
    }
    if (content.startsWith('```', i)) {
      const end = content.indexOf('```', i + 3);
      const afterFence = end === -1 ? content.length : end + 3;
      out += content.slice(i, afterFence).replace(/[^\r\n]/g, ' ');
      i = afterFence;
      continue;
    }
    if (content[i] === '`') {
      inline ??= scanMarkdownCode(content.replace(/\r(?!\n)/g, ' '));
      const end = inlineCodeEndAt(inline, i);
      if (end === -1) {
        out += content[i];
        i++;
        continue;
      }
      out += content.slice(i, end).replace(/[^\r\n]/g, ' ');
      i = end;
      continue;
    }
    out += content[i];
    i++;
  }
  return out;
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABET = [
  '`', '`', '`', '``', '```', '````', '~', '~~~', '~~~~', ' ', ' ', '   ', '    ', '\n', '\n', '\r\n', '\r', '\t',
  '<!--', '-->', '<!-', '--', '<', '>', '-', 'a', 'b', 'x', 'js', 'Z', '1', '#', '* ', '\\', '|', '.', 'é', '中', '😀', '𝔸',
];

function randomMarkdown(r: () => number): string {
  const n = Math.floor(r() * 80);
  let s = '';
  for (let k = 0; k < n; k++) s += ALPHABET[Math.floor(r() * ALPHABET.length)];
  return s;
}

function both(input: string, withComments: boolean | 'commonmark') {
  const run = (fn: typeof stripCodeBlocks) => {
    const calls: Array<[number, number]> = [];
    const out = fn(input, withComments ? { onHtmlComment: (s, e) => calls.push([s, e]), commonMarkComments: withComments === 'commonmark' } : {});
    return { out, calls };
  };
  return { actual: run(stripCodeBlocks), expected: run(referenceStripCodeBlocks) };
}

describe('stripCodeBlocks matches the per-character reference', () => {
  test('fuzz: output and onHtmlComment calls are identical', () => {
    const r = rng(6844);
    for (let k = 0; k < 40_000; k++) {
      const input = randomMarkdown(r);
      for (const withComments of [false, true, 'commonmark'] as const) {
        const { actual, expected } = both(input, withComments);
        if (actual.out !== expected.out || JSON.stringify(actual.calls) !== JSON.stringify(expected.calls)) {
          throw new Error(`mismatch (comments=${withComments}) on ${JSON.stringify(input)}`);
        }
        expect(actual.out.length).toBe(input.length);
      }
    }
  });

  test('fixtures: fences, CR line endings, unclosed spans and comments', () => {
    const fixtures = [
      '',
      'plain text with no code',
      '```ts\nconst a = 1;\n```\nafter `inline` and ``a `b` c`` done',
      '~~~\ncode ``` inside\n~~~~\nprose',
      '````\n```\nstill code\n````\nout',
      '```js `x`\nnot a fence ``` closes here\n',
      '  ```\r\nfenced\r\n  ```\r\nafter\r\n',
      'a `b\rc` d\r```\r~~~\rtext',
      '<!-- note `x` -->\n```\n<!-- inside -->\n```\n<!-- unclosed',
      '`unclosed inline\n```unclosed triple',
      '    ```\nindented four is not a fence\n```',
      '😀 `𝔸` 中文 ~~~\n~~~ 😀\n𝔸\n~~~',
      // Long quoted lines, a line prefix of 63 to 65 characters before a comment on the first and a later line, and
      // quoted paragraphs that end inside the quote.
      ...[61, 62, 63].map(n => 'a\n> ' + 'x'.repeat(n) + '<!-- y\n> z -->'),
      ...[63, 64, 65].map(n => ' '.repeat(n) + '<!-- y\n\nz -->'),
      'a\n' + ' '.repeat(64) + '<!-- y\n\nz -->',
      '> a <!-- y\n>\n> b -->', '> a <!-- y\n> # H -->', '> a <!-- y\n> - b -->',
      '> ' + 'x'.repeat(70) + ' <!-- y\n> b -->',
    ];
    for (const input of fixtures) {
      for (const withComments of [false, true, 'commonmark'] as const) {
        const { actual, expected } = both(input, withComments);
        expect(actual).toEqual(expected);
      }
    }
  });

  test('a line of many quote markers after a quoted comment is read in linear time', () => {
    // With a backtracking pattern for the markers, 26 of them took seconds.
    const content = '> a <!-- y\n' + '> '.repeat(200) + 'x -->\n';
    const started = performance.now();
    stripCodeBlocks(content, { onHtmlComment: () => {}, commonMarkComments: true });
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test('large mixed documents are identical', () => {
    const r = rng(68);
    for (let k = 0; k < 50; k++) {
      let doc = '';
      while (doc.length < 20_000) doc += randomMarkdown(r) + (r() < 0.2 ? '\n```py\nprint(1)\n```\n' : ' words and more words. ');
      for (const withComments of [false, true, 'commonmark'] as const) {
        const { actual, expected } = both(doc, withComments);
        expect(actual).toEqual(expected);
      }
    }
  });
});
