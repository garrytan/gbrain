/**
 * scripts/verify-documentation-refresh.py `product_pin_references`: bun.lock and the one sentence that names the
 * `gbrain` product pin, on docs/gbrain-under-test.md, must agree with package.json. Until 2026-10-31 the verifier
 * checked only the `gbrain-cues` pin, so hubs kept naming older pins through later re-pins (audit item D1); since
 * 2026-11-16 the hubs link to that page instead of naming the pin (test/eval/docs-pin-claims.test.ts).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '../..');
const PUBLICATION = 'docs/benchmarks/2026-10-06-scoreboard/publication.json';
const RENDER = 'docs/benchmarks/2026-10-06-scoreboard/scoreboard.md';
const ARCHIVE_HEADLINE = 'docs/benchmarks/2026-10-06-scoreboard/readme-headline-archive.txt';
const REPORT = 'docs/benchmarks/2026-10-06-scoreboard-report.md';
const JUDGE_ROBUSTNESS = 'docs/benchmarks/2026-11-05-gst-1365-judge-robustness.md';
const PIN_PAGE = 'docs/gbrain-under-test.md';
const tmp = mkdtempSync(join(tmpdir(), 'verify-docs-pin-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function references(root: string, check = 'product_pin_references'): Array<string[]> {
  const code = [
    'import importlib.util, json, sys',
    'from pathlib import Path',
    `spec = importlib.util.spec_from_file_location("verify_docs", ${JSON.stringify(join(ROOT, 'scripts/verify-documentation-refresh.py'))})`,
    'm = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(m)',
    `print(json.dumps(m.${check}(Path(sys.argv[1]))))`,
  ].join('\n');
  const r = Bun.spawnSync(['python3', '-c', code, root], { cwd: ROOT });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return JSON.parse(r.stdout.toString());
}

/** A copy of the files the check reads, with `edit` applied to one of them. */
function copyWith(name: string, file: string, edit: (text: string) => string): string {
  const root = join(tmp, name);
  for (const f of ['package.json', 'bun.lock', PUBLICATION, RENDER, ARCHIVE_HEADLINE, REPORT, JUDGE_ROBUSTNESS, 'README.md', PIN_PAGE]) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    cpSync(join(ROOT, f), join(root, f));
  }
  const before = readFileSync(join(root, file), 'utf8');
  const after = edit(before);
  if (after === before) throw new Error(`the edit to ${file} changed nothing`);
  writeFileSync(join(root, file), after);
  return root;
}

const sha = /#([a-f0-9]{40})"/.exec(readFileSync(join(ROOT, 'package.json'), 'utf8').match(/"gbrain": "[^"]+"/)![0])![1];

describe('verify-documentation-refresh: the product pin', () => {
  test('the repository passes', () => {
    expect(references(ROOT)).toEqual([]);
  });

  test('a pin page that still names an older commit fails, naming the file', () => {
    const root = copyWith('stale-pin', PIN_PAGE, t => t.replace(`[\`${sha.slice(0, 9)}\`]`, '[`77cf8e111`]'));
    const errors = references(root);
    expect(errors).toHaveLength(1);
    expect(errors[0][0]).toBe(PIN_PAGE);
    expect(errors[0][2]).toBe('Product pin reference differs from package.json pin');
  });

  test('a pin sentence reworded out of recognition fails as missing, not as passing', () => {
    const root = copyWith('missing-sentence', PIN_PAGE, t => t.replace('This repository installs gbrain v', 'This repository uses gbrain v'));
    expect(references(root).map(e => [e[0], e[1].split(':')[0]])).toEqual([[PIN_PAGE, 'Product pin sentence missing']]);
  });

  test('a link to another commit fails even when the short id matches', () => {
    const root = copyWith('wrong-link', PIN_PAGE, t => t.replace(`gbrain/tree/${sha}`, `gbrain/tree/${sha.slice(0, 9)}${'0'.repeat(31)}`));
    expect(references(root).map(e => e[0])).toEqual([PIN_PAGE]);
  });

  test('a pin sentence that names a release the installed gbrain is not fails', () => {
    const root = copyWith('installed-release', 'bun.lock', t => `${t}\n`);
    mkdirSync(join(root, 'node_modules/gbrain'), { recursive: true });
    writeFileSync(join(root, 'node_modules/gbrain/package.json'), JSON.stringify({ name: 'gbrain', version: '0.60.1.0' }));
    const errors = references(root);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toEqual([PIN_PAGE, 'Product pin sentences name a release other than the installed gbrain v0.60.1.0 (run bun install if package.json moved)']);
  });

  test('a product pin that is not an exact commit fails before the pin page is read', () => {
    const root = copyWith('branch-pin', 'package.json', t => t.replace(`gbrain#${sha}`, 'gbrain#master'));
    expect(references(root)).toEqual([['package.json', 'Product pin must have an exact 40-character Git pin']]);
  });

  test('a lockfile that resolves another commit fails', () => {
    const root = copyWith('stale-lock', 'bun.lock', t => t.replace(`"gbrain": "github:garrytan/gbrain#${sha}"`, `"gbrain": "github:garrytan/gbrain#${'0'.repeat(40)}"`));
    expect(references(root)).toEqual([['bun.lock', 'Declared product pin differs from package.json pin']]);
  });
});

describe('verify-documentation-refresh: the scoreboard explanation', () => {
  const published = JSON.parse(readFileSync(join(ROOT, PUBLICATION), 'utf8')).published.commit as string;

  const embeddedReadme = (extra = '') => [
    '# gbrain-evals',
    '',
    '## How gbrain compares',
    '',
    `Checked with \`bun eval/runner/scoreboard.ts check --commit ${published}\` (13.6 points).${extra}`,
    '',
    '<!-- scoreboard:headline:begin -->',
    'On BEAM-10M, it detects only differences of about 13.6 points.',
    '<!-- scoreboard:headline:end -->',
    '',
  ].join('\n');

  test('the repository passes', () => {
    expect(references(ROOT, 'scoreboard_publication_reference')).toEqual([]);
  });

  test('archived mode: a new publication commit fails until README and the provenance report match it', () => {
    const root = copyWith('new-publication', PUBLICATION, t => t.replace(published, '0'.repeat(40)));
    const errors = references(root, 'scoreboard_publication_reference');
    expect(errors.map(e => e.slice(0, 2))).toEqual([
      ['README.md', published],
      [REPORT, published],
    ]);
  });

  test('archived mode: dropping the link to the archived scoreboard above Changelog fails', () => {
    const root = copyWith('missing-archive-link', 'README.md', t => t.replaceAll(RENDER, 'docs/benchmarks/other.md'));
    expect(references(root, 'scoreboard_publication_reference')).toEqual([
      ['README.md', `README.md must link the archived October scoreboard (${RENDER}) above Changelog`],
    ]);
  });

  test('archived mode: a stale, malformed or missing commit reference in the archived paragraph fails, while an unrelated results commit elsewhere passes', () => {
    const longer = copyWith('archived-commit-overlong', 'README.md', t => t.replace(published, `${published}ab`));
    expect(references(longer, 'scoreboard_publication_reference').map(e => e.slice(0, 2))).toEqual([['README.md', `${published}ab`]]);
    const short = copyWith('archived-commit-short', 'README.md', t => t.replace(published, 'abc1234'));
    expect(references(short, 'scoreboard_publication_reference').map(e => e.slice(0, 2))).toEqual([['README.md', 'abc1234']]);
    const missing = copyWith('archived-no-commit', 'README.md', t => t.replace(`check --commit ${published}`, 'check'));
    expect(references(missing, 'scoreboard_publication_reference')).toEqual([['README.md', 'The archived scoreboard paragraph names no publication commit']]);
    const unrelated = copyWith('archived-unrelated-commit', 'README.md', t => t.replace('## Changelog', `See results commit ${'a'.repeat(40)} for another experiment.\n\n## Changelog`));
    expect(references(unrelated, 'scoreboard_publication_reference')).toEqual([]);
  });

  test('archived mode: a stale figure in the archived scoreboard section fails even across a paragraph break or when another sentence links a doc with that number', () => {
    const staleFig = copyWith('archived-stale-figure', 'README.md', t => t.replace('about 13.6 points;', 'about 13.85 points;'));
    expect(references(staleFig, 'scoreboard_publication_reference')).toEqual([
      ['README.md', '13.85', 'The archived scoreboard paragraph quotes a figure that neither ' + RENDER + ' nor its linked sources show; update it with the new render'],
    ]);
    const splitPara = copyWith('archived-split-para', 'README.md', t => t.replace('\nIn that October run, BEAM-10M\'s preregistered power check detected only differences of about 13.6 points;', '\n\nIn that October run, BEAM-10M\'s preregistered power check detected only differences of about 13.85 points;'));
    expect(references(splitPara, 'scoreboard_publication_reference')).toEqual([
      ['README.md', '13.85', 'The archived scoreboard paragraph quotes a figure that neither ' + RENDER + ' nor its linked sources show; update it with the new render'],
    ]);
    expect(readFileSync(join(ROOT, JUDGE_ROBUSTNESS), 'utf8')).toContain('113.31');
    const wrongSentenceDoc = copyWith('archived-wrong-sentence-doc', 'README.md', t => t.replace('about 13.6 points;', 'about 113.31 points;'));
    expect(references(wrongSentenceDoc, 'scoreboard_publication_reference')).toEqual([
      ['README.md', '113.31', 'The archived scoreboard paragraph quotes a figure that neither ' + RENDER + ' nor its linked sources show; update it with the new render'],
    ]);
    const missingArchive = copyWith('archived-missing-file', ARCHIVE_HEADLINE, () => 'no markers here\n');
    expect(references(missingArchive, 'scoreboard_publication_reference')).toEqual([
      [ARCHIVE_HEADLINE, 'Archived render target for README.md is missing its scoreboard markers'],
    ]);
  });

  test('archived mode: missing archived_render_targets entry for README.md or path escape fails', () => {
    const noTarget = copyWith('archived-no-target', PUBLICATION, t => t.replace(/"archived_render_targets": \{[^}]*\}/, '"archived_render_targets": {}'));
    expect(references(noTarget, 'scoreboard_publication_reference')).toEqual([
      [PUBLICATION, 'README.md has no scoreboard markers and ' + PUBLICATION + ' declares no archived_render_targets entry for README.md'],
    ]);
    const escape = copyWith('archived-escape-target', PUBLICATION, t => t.replace(ARCHIVE_HEADLINE, '../escape.txt'));
    expect(references(escape, 'scoreboard_publication_reference')).toEqual([
      ['../escape.txt', 'Archived render target for README.md escapes repository root'],
    ]);
  });

  test('archived mode: a provenance report missing or disagreeing with publication.json fails', () => {
    const stale = copyWith('report-stale-commit', REPORT, t => t.replace(published, '0'.repeat(40)));
    expect(references(stale, 'scoreboard_publication_reference').map(e => e.slice(0, 2))).toEqual([[REPORT, '0'.repeat(40)]]);
    const missing = copyWith('report-no-commit', REPORT, t => t.replace(`| Commit | \`${published}\``, '| Other | value'));
    expect(references(missing, 'scoreboard_publication_reference')).toEqual([
      [REPORT, 'Archived scoreboard report names no publication commit in its provenance table'],
    ]);
  });

  test('a publication that records no commit yet has nothing to compare', () => {
    const root = copyWith('pending-publication', PUBLICATION, t => t.replace(`"${published}"`, 'null'));
    expect(references(root, 'scoreboard_publication_reference')).toEqual([]);
  });

  test('a publication.json whose published value is not an object fails instead of crashing the verifier', () => {
    for (const [name, value] of [['published-string', JSON.stringify(published)], ['published-list', `[${JSON.stringify(published)}]`]]) {
      const root = copyWith(name, PUBLICATION, t => t.replace(/"published": \{[^}]*\}/, `"published": ${value}`));
      expect(references(root, 'scoreboard_publication_reference')).toEqual([[PUBLICATION, 'published is not an object, so the publication commit cannot be read']]);
    }
  });

  test('a publication commit that is missing or not text fails instead of passing or crashing the verifier', () => {
    const number = copyWith('commit-number', PUBLICATION, t => t.replace(`"commit": "${published}"`, '"commit": 123'));
    expect(references(number, 'scoreboard_publication_reference')).toEqual([[PUBLICATION, 'published.commit is 123, not a commit or null']]);
    const missing = copyWith('commit-missing', PUBLICATION, t => t.replace(`"commit": "${published}",`, ''));
    expect(references(missing, 'scoreboard_publication_reference')).toEqual([[PUBLICATION, 'published has no commit; a publication pending its commit records null']]);
  });

  test('embedded block mode: passes when commit and figures match', () => {
    const ok = copyWith('embedded-ok', 'README.md', () => embeddedReadme());
    expect(references(ok, 'scoreboard_publication_reference')).toEqual([]);
  });

  test('embedded block mode: a README paragraph that names no publication commit fails', () => {
    const noCommit = copyWith('embedded-no-commit', 'README.md', () => embeddedReadme().replace(`check --commit ${published}`, 'check'));
    expect(references(noCommit, 'scoreboard_publication_reference')).toEqual([['README.md', 'The paragraph above the scoreboard block names no publication commit']]);
  });

  test('embedded block mode: every commit the paragraph names must match publication.json, including overlong or short hashes', () => {
    const stale = '0'.repeat(40);
    const secondCommit = copyWith('embedded-second-commit', 'README.md', () => embeddedReadme(` (replaced \`check --commit ${stale}\`)`));
    const secondErrors = references(secondCommit, 'scoreboard_publication_reference');
    expect(secondErrors).toHaveLength(1);
    expect(secondErrors[0].slice(0, 2)).toEqual(['README.md', stale]);
    expect(secondErrors[0][2]).toContain(`records (${published})`);
    const longer = copyWith('embedded-commit-overlong', 'README.md', () => embeddedReadme().replace(published, `${published}ab`));
    expect(references(longer, 'scoreboard_publication_reference').map(e => e.slice(0, 2))).toEqual([['README.md', `${published}ab`]]);
    const short = copyWith('embedded-commit-short', 'README.md', () => embeddedReadme(` (replaced \`check --commit abc1234\`)`));
    expect(references(short, 'scoreboard_publication_reference').map(e => e.slice(0, 2))).toEqual([['README.md', 'abc1234']]);
  });

  test('embedded block mode: a stale figure in the explanation, at sentence end, or in a second paragraph fails', () => {
    const staleFig = copyWith('embedded-stale-figure', 'README.md', () => embeddedReadme().replace('(13.6 points)', '(13.85 points)'));
    expect(references(staleFig, 'scoreboard_publication_reference')).toEqual([
      ['README.md', '13.85', 'The paragraph above the scoreboard block quotes a figure that neither the block nor ' + RENDER + ' shows; update it with the new render'],
    ]);
    const atEnd = copyWith('embedded-stale-figure-end', 'README.md', () => embeddedReadme().replace('(13.6 points).', 'detects 13.85.'));
    expect(references(atEnd, 'scoreboard_publication_reference')).toEqual([
      ['README.md', '13.85', 'The paragraph above the scoreboard block quotes a figure that neither the block nor ' + RENDER + ' shows; update it with the new render'],
    ]);
    const nextPara = copyWith('embedded-next-para', 'README.md', () => embeddedReadme('\n\nThe power check detects 13.85.'));
    expect(references(nextPara, 'scoreboard_publication_reference')).toEqual([
      ['README.md', '13.85', 'The paragraph above the scoreboard block quotes a figure that neither the block nor ' + RENDER + ' shows; update it with the new render'],
    ]);
  });

  test('embedded block mode: unbalanced begin or end markers fail', () => {
    const noEnd = copyWith('embedded-no-end', 'README.md', () => embeddedReadme().replace('<!-- scoreboard:headline:end -->\n', ''));
    expect(references(noEnd, 'scoreboard_publication_reference')).toEqual([['README.md', 'README.md has no <!-- scoreboard:headline:end --> line, so the scoreboard block cannot be told from the rest of README']]);
    const noBegin = copyWith('embedded-no-begin', 'README.md', () => embeddedReadme().replace('<!-- scoreboard:headline:begin -->\n', ''));
    expect(references(noBegin, 'scoreboard_publication_reference')).toEqual([['README.md', 'README.md has no <!-- scoreboard:headline:begin --> line, so the paragraph above the scoreboard block cannot be found']]);
  });
});
