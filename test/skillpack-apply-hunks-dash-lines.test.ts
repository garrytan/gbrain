/**
 * `reference --apply-clean-hunks` (workspace and harness lanes) on an update
 * that removes a line starting with `--` or adds one starting with `++`.
 *
 * In a unified diff such lines read `---...` and `+++...`, the same prefix
 * as a file header. parseUnifiedDiff used to end the hunk there, so the rest
 * of the hunk was dropped while the apply still counted the hunk as applied.
 * Markdown skills remove `---` rules and front-matter fences, and hard-wrapped
 * prose can start a line with a flag such as `--json`.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

import { unifiedDiff } from '../src/core/skillpack/diff-text.ts';
import { applyHunks, parseUnifiedDiff } from '../src/core/skillpack/apply-hunks.ts';
import { runReference, runReferenceApply } from '../src/core/skillpack/reference.ts';
import { runScaffold } from '../src/core/skillpack/scaffold.ts';
import {
  applyHarnessBridge,
  planHarnessBridge,
  runHarnessReference,
  runHarnessReferenceApply,
} from '../src/core/skillpack/harness-bridge.ts';

const cleanups: string[] = [];
afterEach(() => {
  for (const d of cleanups.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(dir);
  return dir;
}

// The installed copy: sections separated by `---` rules, a hard-wrapped line
// that starts with a flag.
const OLD_SKILL = [
  '---',
  'name: demo',
  'description: fixture skill',
  '---',
  '# demo',
  '',
  '## Phase 1',
  '',
  'Run the import with',
  '--json so the output can be parsed.',
  '',
  '---',
  '',
  '## Phase 2',
  '',
  'Check the result.',
  '',
  '---',
  '',
  '## Phase 3',
  '',
  '```js',
  'let pages = 0;',
  '```',
  '',
  'Done.',
  '',
].join('\n');

// gbrain's update: the rules go, the paragraph is re-wrapped, Phase 2 and
// Phase 3 change, and a code line starting with `++` is added.
const NEW_SKILL = [
  '---',
  'name: demo',
  'description: fixture skill',
  '---',
  '# demo',
  '',
  '## Phase 1',
  '',
  'Run the import with --json so the output can be parsed.',
  '',
  '## Phase 2',
  '',
  'Check the result twice.',
  '',
  '## Phase 3',
  '',
  '```js',
  'let pages = 0;',
  '++pages;',
  '```',
  '',
  'Done when every page is counted.',
  '',
].join('\n');

describe('parseUnifiedDiff: body lines that start with --- or +++', () => {
  test('a removed `---` rule and an added `++` line stay in their hunk', () => {
    const diff = [
      '--- a/SKILL.md',
      '+++ b/SKILL.md',
      '@@ -1,4 +1,3 @@',
      ' intro',
      '----',
      '-old tail',
      '+++pages;',
      ' end',
      '--- a/other.md',
      '+++ b/other.md',
      '@@ -1,1 +1,1 @@',
      '-x',
      '+y',
      '',
    ].join('\n');
    const parsed = parseUnifiedDiff(diff);
    expect(parsed.hunks.map(h => h.lines)).toEqual([
      [' intro', '----', '-old tail', '+++pages;', ' end'],
      ['-x', '+y'],
    ]);
  });
});

describe('unifiedDiff + applyHunks round trip', () => {
  test('an update that removes `---` and `--json` lines applies whole, or not at all', () => {
    const parsed = parseUnifiedDiff(unifiedDiff(OLD_SKILL, NEW_SKILL));
    const result = applyHunks(OLD_SKILL, parsed);
    expect(result.conflicted).toBe(0);
    expect(result.applied).toBe(parsed.hunks.length);
    expect(result.text).toBe(NEW_SKILL);
  });
});

function scratchGbrain(skillMd: string): string {
  const root = tmp('sp-dash-gbrain-');
  mkdirSync(join(root, 'src', 'commands'), { recursive: true });
  writeFileSync(join(root, 'src', 'cli.ts'), '// stub');
  mkdirSync(join(root, 'skills', 'demo'), { recursive: true });
  writeFileSync(join(root, 'skills', 'demo', 'SKILL.md'), skillMd);
  writeFileSync(
    join(root, 'openclaw.plugin.json'),
    JSON.stringify({ name: 'gbrain-test', version: '0.0.0-test', skills: ['skills/demo'], shared_deps: [] }, null, 2),
  );
  writeFileSync(
    join(root, 'skills', 'manifest.json'),
    JSON.stringify({ skills: [{ name: 'demo', path: 'demo/SKILL.md', description: 'fixture' }] }),
  );
  writeFileSync(
    join(root, 'skills', 'plugin-lanes.json'),
    JSON.stringify({ starter_policy: 'fixture', additions: {}, base_exclusions: {}, not_added: {}, starter_gaps: {} }),
  );
  return root;
}

describe('reference --apply-clean-hunks, workspace lane', () => {
  test('an untouched install takes the whole update and then reads identical', () => {
    const gbrainRoot = scratchGbrain(OLD_SKILL);
    const ws = tmp('sp-dash-ws-');
    runScaffold({ gbrainRoot, targetWorkspace: ws, skillSlug: 'demo' });
    writeFileSync(join(gbrainRoot, 'skills', 'demo', 'SKILL.md'), NEW_SKILL);

    const result = runReferenceApply({ gbrainRoot, targetWorkspace: ws, skillSlug: 'demo' });
    expect(result.summary.totalHunksConflicted).toBe(0);
    expect(result.files.find(f => f.target.endsWith('SKILL.md'))!.status).toBe('applied_clean');
    expect(readFileSync(join(ws, 'skills', 'demo', 'SKILL.md'), 'utf-8')).toBe(NEW_SKILL);
    expect(runReference({ gbrainRoot, targetWorkspace: ws, skillSlug: 'demo' }).summary.differs).toBe(0);
  });
});

describe('reference --harness --apply-clean-hunks', () => {
  test('upstream drift is applied whole, so the next reference reads identical', () => {
    const root = scratchGbrain(OLD_SKILL);
    const dest = tmp('sp-dash-dest-');
    const statePath = join(tmp('sp-dash-st-'), 's.json');
    applyHarnessBridge(planHarnessBridge({ gbrainRoot: root, destDir: dest, slugs: ['demo'], mode: 'full' }), {
      harness: 'claude-code', persona: null, gbrainVersion: '0.0.0-test', statePath, nowIso: '2026-12-17T00:00:00Z',
    });
    writeFileSync(join(root, 'skills', 'demo', 'SKILL.md'), NEW_SKILL);
    const before = runHarnessReference({ gbrainRoot: root, destDir: dest, slugs: ['demo'], harness: 'claude-code', statePath });
    expect(before.files.find(f => f.status === 'differs')!.differsKind).toBe('upstream_drift');

    const applied = runHarnessReferenceApply({ gbrainRoot: root, destDir: dest, slugs: ['demo'], harness: 'claude-code', statePath });
    expect(applied.summary.totalHunksConflicted).toBe(0);
    expect(readFileSync(join(dest, 'demo', 'SKILL.md'), 'utf-8')).toBe(NEW_SKILL);
    const after = runHarnessReference({ gbrainRoot: root, destDir: dest, slugs: ['demo'], harness: 'claude-code', statePath });
    expect(after.summary.differs).toBe(0);
  });
});
