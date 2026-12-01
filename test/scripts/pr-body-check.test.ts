/**
 * scripts/pr-body-check.ts: the opt-in check a PR session runs on a body file
 * before it edits a PR body. It protects four rules: no internal words, at most
 * three lines before the first fold, approval lines in the dated
 * "YYYY-MM-DD owner go-ahead" form, and the sandbox-login author line.
 * A regression that drops any rule, or that scans code or URLs into false hits,
 * fails one of these cases. No other check reads PR bodies in this repo.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkPrBody, main } from '../../scripts/pr-body-check.ts';

const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function tempFile(name: string, text: string): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-pr-body-check-'));
  roots.push(root);
  const path = join(root, name);
  writeFileSync(path, text);
  return path;
}

const AUTHOR = "Ember opened this PR through the sandbox's GitHub login; GitHub shows the repository owner's account as author.";

const GOOD = [
  'Search now returns the newest page first when two pages tie.',
  'Nothing to do after upgrading.',
  '',
  '<details><summary>What changed</summary>',
  '',
  '- The tie-break in `rankResults` reads `updated_at`.',
  '',
  '</details>',
  '',
  '<details><summary>Agent notes</summary>',
  '',
  '## Approvals',
  '',
  'Plan: approved (2026-11-29 owner go-ahead for the tie-break fix).',
  '',
  AUTHOR,
  '',
  'SHIP_RECEIPT: pr=1 head=abc',
  '',
  '</details>',
  '',
].join('\n');

const rules = (body: string, extra: string[] = []) => checkPrBody(body, { extraWords: extra }).map((f) => f.rule);

describe('pr-body-check', () => {
  test('a body that follows every rule has no findings', () => {
    expect(checkPrBody(GOOD)).toEqual([]);
  });

  test('internal words are found as whole words in any case, plurals and digits included', () => {
    const body = GOOD.replace('Nothing to do after upgrading.', 'The Lane owner and two crews ruled (EMBER-lane12). Captain said ok.');
    const found = checkPrBody(body).filter((f) => f.rule === 'internal-word');
    expect(found.map((f) => f.word)).toEqual(['lane', 'crews', 'lane', 'captain']);
    expect(found.every((f) => f.line === 2 && f.where === 'visible')).toBe(true);
  });

  test('words that only contain an internal word, and URLs, are not hits', () => {
    const body = GOOD.replace('Nothing to do after upgrading.', 'A plane, a trainer and a stamped form; see https://example.com/lane/train.');
    expect(rules(body)).toEqual([]);
  });

  test('internal words below the fold and in code are still reported, with where they sit', () => {
    const body = GOOD.replace('- The tie-break', '- The autobot tie-break').replace('SHIP_RECEIPT: pr=1 head=abc', '```json\n{"note": "the train"}\n```');
    const found = checkPrBody(body).filter((f) => f.rule === 'internal-word');
    expect(found.map((f) => [f.word, f.where])).toEqual([['autobot', 'folded'], ['train', 'code']]);
  });

  test('more than three lines before the first fold is one finding; blank lines and comments do not count', () => {
    expect(rules(GOOD.replace('Nothing to do', '<!-- note -->\n\nNothing to do'))).toEqual([]);
    const body = GOOD.replace('Nothing to do after upgrading.', 'Line two.\nLine three.\nLine four.');
    const found = checkPrBody(body).filter((f) => f.rule === 'visible-lines');
    expect(found).toHaveLength(1);
    expect(found[0].line).toBe(4);
    expect(found[0].message).toContain('4 lines');
  });

  test('a body with no fold counts every line as visible', () => {
    const body = ['One.', 'Two.', 'Three.', AUTHOR].join('\n');
    expect(rules(body)).toEqual(['visible-lines']);
  });

  test('an approval line without the dated owner go-ahead form is reported', () => {
    const body = GOOD.replace('(2026-11-29 owner go-ahead for the tie-break fix)', '(the owner said do it)')
      .replace('## Approvals\n', '## Approvals\n\nApproved: yes (record r-1).\n');
    const found = checkPrBody(body).filter((f) => f.rule === 'approval-form');
    expect(found.map((f) => f.text)).toEqual(['Approved: yes (record r-1).', 'Plan: approved (the owner said do it).']);
  });

  test('an approval keyword outside the Approvals section and not leading a line is not an approval line', () => {
    const body = GOOD.replace('- The tie-break', '- After the approval record a-1, the tie-break');
    expect(rules(body)).toEqual([]);
  });

  test('a collapsed Approvals section is an Approvals section too', () => {
    const body = GOOD.replace('## Approvals', '</details>\n\n<details><summary>Approvals</summary>').replace('(2026-11-29 owner go-ahead for the tie-break fix)', '(owner said yes)');
    expect(rules(body)).toEqual(['approval-form']);
    expect(rules(body.replace('Plan: approved', 'The owner approved it'))).toEqual(['approval-form']);
    expect(rules(body.replace('Plan: approved (owner said yes)', '- Ruled note: edit:src/a.ts ruled by the owner (approval a-1)'))).toEqual([]);
  });

  test('the Approvals section ends at the next heading or fold', () => {
    const prose = 'The owner approved the test plan.';
    // Inside the section the same prose is an approval line, so a section that never ends would flag it.
    expect(rules(GOOD.replace('SHIP_RECEIPT: pr=1 head=abc', prose))).toEqual(['approval-form']);
    expect(rules(GOOD.replace('SHIP_RECEIPT: pr=1 head=abc', `## Checks\n\n${prose}`))).toEqual([]);
    expect(rules(GOOD.replace('SHIP_RECEIPT: pr=1 head=abc', `</details>\n\n${prose}`))).toEqual([]);
  });

  test('a missing or partial sandbox-login author line is reported once', () => {
    expect(rules(GOOD.replace(AUTHOR, ''))).toEqual(['author-line']);
    expect(rules(GOOD.replace(AUTHOR, "This PR was opened through the sandbox's GitHub login, so the repository owner shows as author."))).toEqual(['author-line']);
  });

  test('an author line that never says GitHub shows the owner as author is partial', () => {
    const partial = "Ember opened this PR through the sandbox's GitHub login for the repository owner.";
    expect(rules(GOOD.replace(AUTHOR, partial))).toEqual(['author-line']);
    const other = "Ember opened this PR through the sandbox's GitHub login, so the repository owner's account shows as the author.";
    expect(rules(GOOD.replace(AUTHOR, other))).toEqual([]);
  });

  test('code lines before the fold count as visible lines; fence markers do not', () => {
    const body = ['```text', 'One', 'Two', 'Three', 'Four', '```', '<details>', AUTHOR, '</details>'].join('\n');
    expect(rules(body)).toEqual(['visible-lines']);
    const three = ['```text', 'One', 'Two', 'Three', '```', '<details>', AUTHOR, '</details>'].join('\n');
    expect(rules(three)).toEqual([]);
  });

  test('a <details> line inside an HTML comment is not a fold', () => {
    const body = ['<!--', '<details>', '-->', 'One', 'Two', 'Three', 'Four', '<details>', AUTHOR, '</details>'].join('\n');
    expect(rules(body)).toEqual(['visible-lines']);
  });

  test('a fence closes only on the same marker at least as long, so later approval lines are still read', () => {
    const body = GOOD.replace('## Approvals', ['````md', '```', 'inner ~~~', '````', '## Approvals'].join('\n')).replace(
      'Plan: approved (2026-11-29 owner go-ahead for the tie-break fix).',
      'Plan: approved: yes',
    );
    expect(rules(body)).toEqual(['approval-form']);
  });

  test('a URL is masked only up to its closing delimiter, so words right after it are still found', () => {
    const body = GOOD.replace('Nothing to do after upgrading.', 'See [the run](https://example.com/x)lane notes.');
    expect(rules(body)).toEqual(['internal-word']);
    const html = GOOD.replace('Nothing to do after upgrading.', 'See <a href="https://example.com/x">crew</a>.');
    expect(rules(html)).toEqual(['internal-word']);
  });

  test('"author" must be a whole word, and "PR author" counts', () => {
    const base = "Ember opened this PR through the sandbox's GitHub login; GitHub lists the repository owner as the ";
    expect(rules(GOOD.replace(AUTHOR, `${base}authority for reviews.`))).toEqual(['author-line']);
    expect(rules(GOOD.replace(AUTHOR, `${base}PR author.`))).toEqual([]);
  });

  test('an indented line of four or more spaces never opens a fence', () => {
    const body = GOOD.replace('## Approvals', ['    ~~~~', '    ~~~', '## Approvals'].join('\n')).replace(
      'Plan: approved (2026-11-29 owner go-ahead for the tie-break fix).',
      'Plan: approved: yes',
    );
    expect(rules(body)).toEqual(['approval-form']);
  });

  test('text inside an HTML comment cannot supply the author line or end the Approvals section', () => {
    const hidden = GOOD.replace(AUTHOR, ['<!--', '```', AUTHOR, '```', '-->'].join('\n'));
    expect(rules(hidden)).toEqual(['author-line']);
    const heading = GOOD.replace('Plan: approved (2026-11-29 owner go-ahead for the tie-break fix).', ['<!--', '## Example', '-->', 'The owner approved it.'].join('\n'));
    expect(rules(heading)).toEqual(['approval-form']);
  });

  test('a comment that opens after text on a line hides the lines until it closes', () => {
    const body = ['Summary <!-- old example', '```', 'One', 'Two', 'Three', '```', '<details>', '-->', 'Two', 'Three', '<details>', AUTHOR, '</details>'].join('\n');
    expect(rules(body)).toEqual([]);
  });

  test('URLs with balanced parentheses or a bracketed IPv6 host stay masked', () => {
    for (const link of ['[the report](https://example.com/wiki/Regression_(train))', '<https://[2001:db8::1]/crew>']) {
      expect(rules(GOOD.replace('Nothing to do after upgrading.', `See ${link}.`))).toEqual([]);
    }
  });

  test('a comment opener inside inline code is text, so later lines are still checked', () => {
    expect(rules([AUTHOR, 'Use `<!--` in a template.', 'Third.', 'Fourth.'].join('\n'))).toEqual(['visible-lines']);
    const body = GOOD.replace('- The tie-break in', '- Write `<!--` to hide text. The tie-break in').replace(
      'Plan: approved (2026-11-29 owner go-ahead for the tie-break fix).',
      'Plan: approved.',
    );
    expect(rules(body)).toEqual(['approval-form']);
  });

  test('a URL ends at a table cell border, and each URL in a linked badge is masked', () => {
    expect(rules(GOOD.replace('Nothing to do after upgrading.', '|https://example.test/report|widget-co|'), ['widget-co'])).toEqual(['internal-word']);
    expect(rules(GOOD.replace('Nothing to do after upgrading.', 'See [![build](https://img.test/x.svg)](https://ci.test/lane).'))).toEqual([]);
  });

  test('a URL scheme in any case is masked', () => {
    expect(rules(GOOD.replace('Nothing to do after upgrading.', 'See HTTPS://Example.com/lane now.'))).toEqual([]);
  });

  test('a private phrase is found across a line wrap or inline markup', () => {
    const wrapped = checkPrBody(GOOD.replace('Nothing to do after upgrading.', 'Ask Acme\nExample to review.'), { extraWords: ['acme example'] });
    expect(wrapped.filter((f) => f.rule === 'internal-word').map((f) => [f.line, f.where])).toEqual([[2, 'visible']]);
    expect(rules(GOOD.replace('Nothing to do after upgrading.', 'Ask **Acme** Example to review.'), ['acme example'])).toEqual(['internal-word']);
  });

  test('the author line must be text a reader sees, with the opener as the one who opened the PR', () => {
    const title = `[notes]: https://example.com/notes "${AUTHOR}"`;
    expect(rules(GOOD.replace(AUTHOR, title))).toEqual(['author-line']);
    expect(rules(GOOD.replace(AUTHOR, `Ember reviewed. ${AUTHOR.replace('Ember', 'Nova')}`))).toEqual(['author-line']);
    for (const aside of ['Ember, an agent, opened', 'Ember (the release bot) opened']) {
      expect(rules(GOOD.replace(AUTHOR, AUTHOR.replace('Ember opened', aside)))).toEqual([]);
    }
  });

  test('an indented <details> line is a code example, not a fold', () => {
    expect(rules([AUTHOR, 'Two.', '', '    <details>', '', 'Three.'].join('\n'))).toEqual(['visible-lines']);
  });

  test('an Approvals heading with inline formatting still starts the section', () => {
    const body = GOOD.replace('## Approvals', '## **Approvals**').replace(
      'Plan: approved (2026-11-29 owner go-ahead for the tie-break fix).',
      'The owner approved it.',
    );
    expect(rules(body)).toEqual(['approval-form']);
  });

  test('a comment opener in an indented code block is code, so later lines are still checked', () => {
    expect(rules([AUTHOR, '', '    <!--', '', 'Two.', 'Three.', 'Four.'].join('\n'))).toEqual(['visible-lines']);
  });

  test('indented code is what marked lexes as a code block, not every line indented four spaces', () => {
    // A list item's continuation is text: its comment is hidden, and a date hidden in a comment does not count.
    expect(rules([AUTHOR, '', '- Notes', '', '    <!--', '    hidden note', '    -->'].join('\n'))).toEqual([]);
    expect(rules([AUTHOR, '', '- Notes', '', '    Approval: yes <!-- 2026-07-04 owner go-ahead -->'].join('\n'))).toEqual(['approval-form']);
    // A line holding only a no-break space does not end the paragraph, so the next line is not code.
    expect(rules(['Prose', '\u00a0', '    Approval: yes <!-- 2026-07-04 owner go-ahead -->', AUTHOR].join('\n'))).toEqual(['approval-form']);
    // Code right after a heading is code, so its `<!--` hides nothing.
    expect(rules([AUTHOR, '# Example', '    <!--', 'Approval: yes'].join('\n'))).toEqual(['visible-lines', 'approval-form']);
    // An approval example inside indented code is code, not an approval line.
    const example = GOOD.replace('reads `updated_at`.', 'reads `updated_at`.\n\n    <!--\n    Approval: example\n    -->');
    expect(rules(example)).toEqual([]);
  });

  test('an out-of-range numeric character reference does not stop the check', () => {
    for (const entity of ['&#x110000;', '&#9999999;']) {
      expect(rules(GOOD.replace('Nothing to do after upgrading.', `Odd text ${entity} here.`))).toEqual([]);
    }
  });

  test('--opener changes the name the author line must carry', () => {
    const body = GOOD.replace(AUTHOR, AUTHOR.replace('Ember', 'Nova'));
    expect(rules(body)).toEqual(['author-line']);
    expect(checkPrBody(body, { opener: 'Nova' })).toEqual([]);
  });

  test('extra words from a words file are checked; comments and blank lines in it are skipped', () => {
    const body = GOOD.replace('Nothing to do after upgrading.', 'Ask Acme Example first.');
    expect(rules(body, ['acme example'])).toEqual(['internal-word']);
  });

  test('main prints one line per finding and a summary, and exits 1 on findings', () => {
    const bad = tempFile('bad.md', GOOD.replace('Nothing to do after upgrading.', 'The lane is clear. Ask widget-co.'));
    const words = tempFile('words.txt', '# private words\n\nwidget-co\n');
    const out: string[] = [];
    const code = main(['--body-file', bad, '--words-file', words], { out: (l) => out.push(l), readStdin: () => '' });
    expect(code).toBe(1);
    expect(out).toEqual([
      `${bad}:2: internal-word: "lane" (visible)`,
      `${bad}:2: internal-word: "widget-co" (visible)`,
      'pr-body-check: 2 finding(s)',
    ]);
  });

  test('main exits 0 on a clean body, reads stdin for "-", and exits 2 on bad usage', () => {
    const out: string[] = [];
    expect(main(['--body-file', '-'], { out: (l) => out.push(l), readStdin: () => GOOD })).toBe(0);
    expect(out).toEqual(['pr-body-check: ok']);
    const err: string[] = [];
    expect(main([], { out: (l) => err.push(l), readStdin: () => '' })).toBe(2);
    expect(err[0]).toContain('usage:');
    expect(main(['--body-file', join(tmpdir(), 'gbrain-pr-body-check-missing.md')], { out: (l) => err.push(l), readStdin: () => '' })).toBe(2);
    expect(main(['--body-file', '-', '--words-file', ''], { out: (l) => err.push(l), readStdin: () => GOOD })).toBe(2);
  });
});
