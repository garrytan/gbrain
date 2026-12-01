/**
 * scripts/pr-text-check.ts: report-only check of PR text (title + body, or a
 * commit message) against the writing rules. Fixtures use obviously fake
 * names and Slack ids (alice-example, C0FAKE).
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { checkPrText, main, type Finding } from '../../scripts/pr-text-check.ts';

const GOOD_APPROVAL = 'Owner go-ahead: "Also do it", 10:14 PM PST Mon Nov 30';
const show = (found: Finding[]) => found.map((f) => `${f.rule}:${f.part}:${f.line}:${f.word}`);
// Word and approval tests leave the fold rule off so short fixtures stay readable.
const rules = (body: string, title?: string) => show(checkPrText({ title, body, checkFold: false }));
const foldRules = (body: string) => show(checkPrText({ body }));

describe('internal words', () => {
  test('flags each word and its plural, any case, with line and word', () => {
    const body = 'Fixes a bug.\nThe Lane is slow.\nTwo crews and three Captains.\nAutobots, trains and a stamp.';
    expect(rules(body)).toEqual([
      'internal-word:body:2:Lane',
      'internal-word:body:3:crews',
      'internal-word:body:3:Captains',
      'internal-word:body:4:Autobots',
      'internal-word:body:4:trains',
      'internal-word:body:4:stamp',
    ]);
  });
  test('flags the title too', () => {
    expect(rules('Plain text.', 'fix(cache): key by engine [lane 3] [train B]')).toEqual([
      'internal-word:title:1:lane',
      'internal-word:title:1:train',
    ]);
  });
  test('does not flag a word inside another word (timestamp, constraint, training)', () => {
    expect(rules('A timestamp, a constraint, training data, a captaincy, laned.')).toEqual([]);
  });
  test('does not flag fenced code or inline code spans, but flags prose around them', () => {
    const body = 'Run `lane` now.\n```sh\ncrew --stamp\n```\n~~~\nautobot\n~~~\nThe train left.';
    expect(rules(body)).toEqual(['internal-word:body:8:train']);
  });
  test('a literal <!-- inside a fence does not hide the closing fence or later prose', () => {
    expect(rules('Intro.\n```\n<!-- not a comment\n```\nThe lane is slow.\n<!-- real comment -->\nThe crew.')).toEqual(['internal-word:body:5:lane', 'internal-word:body:7:crew']);
  });
  test('a blockquoted fence is code; a closing fence is only its own delimiter run', () => {
    expect(rules('> ~~~\n> lane\n> ~~~\nThe crew.')).toEqual(['internal-word:body:4:crew']);
    expect(rules('```\nlane\n```~~~\nstill lane\n```\nafter')).toEqual([]);
    expect(rules('~~~~\nlane\n~~~\nstill lane\n~~~~\nafter')).toEqual([]);
  });
  test('inline code spans match backtick runs of equal length, also across lines', () => {
    expect(rules('Use ``lane ` literal`` here.')).toEqual([]);
    expect(rules('Use `lane\ncrew` here.')).toEqual([]);
    expect(rules('A ` then lane.')).toEqual(['internal-word:body:1:lane']);
  });
  test('does not flag words in a hidden HTML comment', () => {
    expect(rules('Hi.\n<!-- the Captain\nmust delete this -->\nBye.')).toEqual([]);
  });
});

describe('fold', () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `Line ${i + 1}.`).join('\n');
  test('three non-blank lines before the first heading pass', () => {
    expect(foldRules(lines(3) + '\n\n## What changed\n\n' + lines(9))).toEqual([]);
  });
  test('four non-blank lines before the first heading are flagged on the line of the heading', () => {
    expect(foldRules(lines(4) + '\n\n## What changed\nmore')).toEqual(['fold:body:6:4 lines']);
  });
  test('blank lines do not count; a <details> tag also folds', () => {
    expect(foldRules('One.\n\n\nTwo.\n\nThree.\n<details><summary>Notes</summary>\n\nx\ny\nz\nw\n</details>')).toEqual([]);
    expect(foldRules(lines(5) + '\n<details>\nx\n</details>')).toEqual(['fold:body:6:5 lines']);
  });
  test('a heading or <details> inside a code fence or code span is not a fold', () => {
    expect(foldRules('One.\n```\n## not a heading\n```\nTwo.\nThree.\nFour `<details>` five.')).toEqual(['fold:body:7:7 lines']);
  });
  test('with no heading and no <details>, every line shows and counts', () => {
    expect(foldRules(lines(4))).toEqual(['fold:body:4:4 lines']);
    expect(foldRules(lines(3))).toEqual([]);
  });
  test('hidden HTML comment lines do not count', () => {
    expect(foldRules('One.\n<!--\nnote\nnote\nnote\n-->\nTwo.\n## Why')).toEqual([]);
  });
  test('checkFold: false skips the rule (commit messages)', () => {
    expect(checkPrText({ body: lines(8), checkFold: false })).toEqual([]);
  });
});

describe('approval lines', () => {
  test('the dated owner go-ahead form passes, also as a list item or with a trailing note', () => {
    expect(rules(GOOD_APPROVAL)).toEqual([]);
    expect(rules(`- ${GOOD_APPROVAL}, for the first fix`)).toEqual([]);
    expect(rules('Owner go-ahead: "Do it", 9:05 AM PST Tue Dec 1')).toEqual([]);
    expect(rules('Owner go-ahead: "Do it", 23:15 UTC 2026-11-30')).toEqual([]);
  });
  test('an approval line without a date is flagged', () => {
    const found = checkPrText({ body: 'Approved: "do it"' });
    expect(found.map((f) => f.rule)).toEqual(['approval']);
    expect(found[0]?.message).toContain('no date');
  });
  test('claims phrased other ways are checked too', () => {
    for (const line of ['Plan check: approved (record r-1)', 'The owner approved it.', 'Got the go-ahead.', 'Approved by the owner.', 'Approval: yes']) {
      expect(rules(line)).toEqual([`approval:body:1:${line.slice(0, 40)}`]);
    }
  });
  test('an approval line that is dated but not in the owner go-ahead form is flagged', () => {
    const found = checkPrText({ body: 'Approved on 2026-11-30.' });
    expect(found.map((f) => f.rule)).toEqual(['approval']);
    expect(found[0]?.message).toContain('form');
  });
  test('impossible hours, minutes and dates are flagged', () => {
    for (const when of ['99:99 PM PST 2026-13-99', '13:00 PM PST Mon Nov 30', '10:75 PM PST Mon Nov 30', '10:14 PM PST Mon Nov 31', '10:14 PM PST Feb 30', '0:30 AM PST Nov 30', '10:14 PM PST 2026-02-29']) {
      const found = checkPrText({ body: `Owner go-ahead: "Do it", ${when}`, checkFold: false });
      expect(found.map((f) => f.rule)).toEqual(['approval']);
      expect(found[0]?.message).toContain('impossible');
    }
    expect(rules('Owner go-ahead: "Do it", 12:00 AM PST Feb 29')).toEqual([]);
  });
  test('an approval word as a noun in feature prose or a heading is not a claim', () => {
    for (const text of ['Fix approval checks', 'Fix approval settings for new users', 'Require user approval before deleting pages.', '## Approvals', 'Approved status is shown in the list.']) {
      expect(show(checkPrText({ title: text, body: '', checkFold: false }))).toEqual([]);
      expect(rules(text)).toEqual([]);
    }
  });
  test('an approval word in code is not checked, and code spans stay out of the checks', () => {
    expect(rules('The `approved` flag.\n```\nApproved: yes\n```')).toEqual([]);
    expect(rules(`${GOOD_APPROVAL} and \`C0FAKE0001\` in code`)).toEqual([]);
  });
  test('the title is checked too', () => {
    expect(checkPrText({ title: 'Approved: do it', body: '' }).map((f) => `${f.part}:${f.rule}`)).toEqual(['title:approval']);
  });
});

describe('names and Slack places (any prose, not only approval lines)', () => {
  test('one sentence with a reviewer name, a channel and an id gives three findings in order', () => {
    expect(rules('Reviewed by Alice Example in #private-review (C0FAKE0001).')).toEqual([
      'privacy:body:1:Reviewed by Alice Example',
      'privacy:body:1:#private-review',
      'privacy:body:1:C0FAKE0001',
    ]);
  });
  test('an approval line that names a person is flagged', () => {
    expect(rules(`${GOOD_APPROVAL}, as Alice Example said`)).toEqual([]);
    expect(rules(`${GOOD_APPROVAL}, ok from Alice Example`)).toEqual(['privacy:body:1:from Alice Example']);
    expect(rules(`${GOOD_APPROVAL}, approved by Alice Example`)).toEqual(['privacy:body:1:approved by Alice Example']);
    expect(rules(`${GOOD_APPROVAL} @alice-example`)).toEqual(['privacy:body:1:@alice-example']);
  });
  test('a mention is found after punctuation and in Slack mention syntax', () => {
    expect(rules('Thanks (@alice-example)!')).toEqual(['privacy:body:1:@alice-example']);
    expect(rules('Ask (<@U123ABC456>) or <#C123ABC456|general>.')).toEqual(['privacy:body:1:<@U123ABC456>', 'privacy:body:1:<#C123ABC456|general>']);
  });
  test('Slack ids are found with or without a 0, a message timestamp, and an approval-line channel or the word Slack', () => {
    expect(rules('See U123ABC456 and C0FAKE.')).toEqual(['privacy:body:1:U123ABC456', 'privacy:body:1:C0FAKE']);
    expect(rules('Posted at 1700000000.123456.')).toEqual(['privacy:body:1:1700000000.123456']);
    expect(rules(`${GOOD_APPROVAL} in the Slack thread`)).toEqual(['privacy:body:1:Slack']);
    expect(rules(`${GOOD_APPROVAL} in #fake-channel`)).toEqual(['privacy:body:1:#fake-channel']);
    expect(rules(`${GOOD_APPROVAL} in #fake`)).toEqual(['privacy:body:1:#fake']);
    expect(rules(`${GOOD_APPROVAL} (U0FAKE0002)`)).toEqual(['privacy:body:1:U0FAKE0002']);
  });
  test('an email is reported once', () => {
    expect(rules('Mail alice-example@example.com today.')).toEqual(['privacy:body:1:alice-example@example.com']);
  });
  test('npm scopes, plain words and feature prose are not names or ids', () => {
    expect(rules('Bump @types/node and @openai/codex.')).toEqual([]);
    expect(rules('CONSTRAINTS and SHA256SUMS, see [Why](#blast-radius) and #123, #fff.')).toEqual([]);
    expect(rules('Add a Slack notification, moved from Postgres to PGLite.')).toEqual([]);
  });
  test('code spans, fences and the title are handled like other prose', () => {
    expect(rules('The `C0FAKE0001` id and `@alice-example` in code.\n```\nReviewed by Alice Example\n```')).toEqual([]);
    expect(show(checkPrText({ title: 'Thanks to Alice Example', body: '', checkFold: false }))).toEqual(['privacy:title:1:Thanks to Alice Example']);
  });
});

describe('review round 2', () => {
  test('a fence inside a blockquote ends when the blockquote ends', () => {
    expect(rules('> ```\n> sample\n\nThanks to Alice Example.')).toEqual(['privacy:body:4:Thanks to Alice Example']);
    expect(rules('> ```\n> lane\n> ```\nThe crew.')).toEqual(['internal-word:body:4:crew']);
    expect(rules('> ```\n> lane\nlazy line\nThe crew.')).toEqual(['internal-word:body:4:crew']);
    expect(rules('```\n> still code\nlane\n```\nafter')).toEqual([]);
  });
  test('code spans and HTML comments are resolved in source order across a paragraph', () => {
    expect(rules('Use ``` `literal\n<!-- marker` ``` here.\nThanks to Alice Example.')).toEqual(['privacy:body:3:Thanks to Alice Example']);
    expect(rules('Use ``a `literal\n<!-- marker`` here.\nThanks to Alice Example.')).toEqual(['privacy:body:3:Thanks to Alice Example']);
    expect(rules('A <!-- note `x --> lane `y` then crew.')).toEqual(['internal-word:body:1:lane', 'internal-word:body:1:crew']);
    expect(rules('Before <!-- a ` tick\nlane\n--> after `crew` and train.')).toEqual(['internal-word:body:3:train']);
    expect(rules('A lone ` tick\n<!-- hidden lane -->\nThe crew.')).toEqual(['internal-word:body:3:crew']);
  });
  test('quoted names are caught in ordinary attributions; only the owner go-ahead quote is exempt', () => {
    expect(rules('Thanks to "Alice Example".')).toEqual(['privacy:body:1:Thanks to "Alice Example']);
    expect(rules('Reviewed by \u201cAlice Example\u201d.')).toEqual(['privacy:body:1:Reviewed by \u201cAlice Example']);
    expect(rules('Approved: "do it", 10:14 PM PST Mon Nov 30, from "Alice Example"').map((r) => r.split(':')[0])).toContain('privacy');
    expect(rules('Owner go-ahead: "Thanks to Alice Example", 10:14 PM PST Mon Nov 30')).toEqual([]);
  });
  test('Slack user-group mentions are caught, with or without a label', () => {
    expect(rules('See <!subteam^S123ABC456>.')).toEqual(['privacy:body:1:<!subteam^S123ABC456>']);
    expect(rules('See <!subteam^S123ABC456|@fake-team>.')).toEqual(['privacy:body:1:<!subteam^S123ABC456|@fake-team>']);
  });
  test('a second --title is a usage error (exit 2)', () => {
    const out: string[] = [];
    expect(main(['--title', 'lane', '--title', 'Clean', '--strict'], { stdin: () => 'x', log: (l) => out.push(l) })).toBe(2);
    expect(out.join('\n')).toContain('usage');
  });
  test('go-ahead and approved as plain words, and a bare Approved', () => {
    expect(rules('Add a go-ahead button.')).toEqual([]);
    expect(rules('Status: approved items appear first.')).toEqual([]);
    expect(rules('Approved')).toEqual(['approval:body:1:Approved']);
    expect(rules('Owner go-ahead 2026-11-30: "Do it"')).toEqual(['approval:body:1:Owner go-ahead 2026-11-30: "Do it"']);
  });
  test('a weekday that does not match the date is flagged', () => {
    const found = checkPrText({ body: 'Owner go-ahead: "Do it", 10:14 PM PST Monday 2026-12-01', checkFold: false });
    expect(found.map((f) => f.message)).toEqual([expect.stringContaining('impossible')]);
    expect(rules('Owner go-ahead: "Do it", 10:14 PM PST Tuesday 2026-12-01')).toEqual([]);
  });
});

describe('command line', () => {
  const run = (args: string[], stdin: string) =>
    spawnSync('bun', ['scripts/pr-text-check.ts', ...args], { input: stdin, encoding: 'utf8' });
  const dirty = 'The lane is slow.';

  test('report-only by default: prints the finding and exits 0', () => {
    const r = run([], dirty);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('body:1');
    expect(r.stdout).toContain('"lane"');
  });
  test('--strict exits 1 on findings and 0 on clean text', () => {
    expect(run(['--strict'], dirty).status).toBe(1);
    expect(run(['--strict'], 'Clean text.').status).toBe(0);
  });
  test('--title is read and checked; --no-fold skips the fold rule', () => {
    expect(run(['--strict', '--title', '[train B] fix'], 'Clean.').status).toBe(1);
    expect(run(['--strict', '--no-fold'], 'a\nb\nc\nd\ne').status).toBe(0);
    expect(run(['--strict'], 'a\nb\nc\nd\ne').status).toBe(1);
  });
  test('a bare --title, --title eating a flag, and a second input operand are usage errors (exit 2)', () => {
    for (const args of [['--title'], ['--title', '--strict'], ['a.md', 'b.md'], ['a.md', '-'], ['-', '-']]) {
      const out: string[] = [];
      expect(main(args, { stdin: () => 'x', log: (l) => out.push(l) })).toBe(2);
      expect(out.join('\n')).toContain('usage');
    }
    expect(run(['--title'], 'x').status).toBe(2);
    expect(run(['--title', '--strict'], 'x').status).toBe(2);
  });
  test('main reads a file path and reports a missing file as a usage error (exit 2)', () => {
    const out: string[] = [];
    expect(main(['--strict', 'no/such/file.md'], { log: (l) => out.push(l) })).toBe(2);
    expect(out.join('\n')).toContain('cannot read');
  });
});
