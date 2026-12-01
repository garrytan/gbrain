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
  });
  test('an approval line without a date is flagged', () => {
    const found = checkPrText({ body: 'Approved: "do it"' });
    expect(found.map((f) => f.rule)).toEqual(['approval']);
    expect(found[0]?.message).toContain('no date');
  });
  test('an approval line that is dated but not in the owner go-ahead form is flagged', () => {
    const found = checkPrText({ body: 'Approved on 2026-11-30.' });
    expect(found.map((f) => f.rule)).toEqual(['approval']);
    expect(found[0]?.message).toContain('form');
  });
  test('an approval line that names a person is flagged', () => {
    expect(rules(`${GOOD_APPROVAL}, approved by Alice Example`)).toEqual(['approval:body:1:by Alice Example']);
    expect(rules(`${GOOD_APPROVAL} @alice-example`)).toEqual(['approval:body:1:@alice-example']);
  });
  test('an approval line that names a Slack channel, thread, message or user is flagged', () => {
    expect(rules(`${GOOD_APPROVAL} in C0FAKE0001`)).toEqual(['approval:body:1:C0FAKE0001']);
    expect(rules(`${GOOD_APPROVAL} (U0FAKE0002)`)).toEqual(['approval:body:1:U0FAKE0002']);
    expect(rules(`${GOOD_APPROVAL} 1700000000.123456`)).toEqual(['approval:body:1:1700000000.123456']);
    expect(rules(`${GOOD_APPROVAL} in the Slack thread`)).toEqual(['approval:body:1:Slack']);
    expect(rules(`${GOOD_APPROVAL} in #fake-channel`)).toEqual(['approval:body:1:#fake-channel']);
  });
  test('a line without an approval word, or an approval word in code, is not checked', () => {
    expect(rules('Mentions C0FAKE0001 and @alice-example.')).toEqual([]);
    expect(rules('The `approved` flag.\n```\nApproved: yes\n```')).toEqual([]);
  });
  test('the title is checked too', () => {
    expect(checkPrText({ title: 'Approved: do it', body: '' }).map((f) => `${f.part}:${f.rule}`)).toEqual(['title:approval']);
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
  test('main reads a file path and reports a missing file as a usage error (exit 2)', () => {
    const out: string[] = [];
    expect(main(['--strict', 'no/such/file.md'], { log: (l) => out.push(l) })).toBe(2);
    expect(out.join('\n')).toContain('cannot read');
  });
});
