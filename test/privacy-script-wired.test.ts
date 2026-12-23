/**
 * scripts/check-privacy.sh behavior: name/path violations, allowlists, staged
 * mode and batching.
 *
 * CLAUDE.md bans the private OpenClaw fork name from public artifacts, and this
 * script is the enforcement mechanism. Its verify wiring is owned generically:
 * test/scripts/run-verify-parallel.test.ts requires every manifest guard to be
 * executed by verify, and test/scripts/ci-gates.test.ts requires the CI verify
 * job to run `bun run verify`.
 */

import { describe, it, expect } from 'bun:test';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import { spawnSync } from 'child_process';

const REPO_ROOT = resolve(import.meta.dir, '..');
const PRIVACY_SCRIPT = resolve(REPO_ROOT, 'scripts/check-privacy.sh');
const guardSource = readFileSync(PRIVACY_SCRIPT, 'utf8');
const bannedName = guardSource.match(/^BANNED_NAME='([^']+)'/m)![1]!;
const bannedPath = guardSource.match(/BANNED_PATHS=\(\s*'([^']+)'/)![1]!;

function privacyFixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'privacy-guard-'));
  for (const [file, contents] of Object.entries(files)) {
    const target = join(root, file);
    mkdirSync(resolve(target, '..'), { recursive: true });
    writeFileSync(target, contents);
  }
  const init = spawnSync('git', ['init', '-q', root]);
  expect(init.status).toBe(0);
  const add = spawnSync('git', ['add', '.'], { cwd: root });
  expect(add.status).toBe(0);
  return root;
}

function runPrivacy(root: string, args: string[] = [], env: Record<string, string> = {}) {
  return spawnSync('bash', [PRIVACY_SCRIPT, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, ...env } });
}

describe('check-privacy.sh', () => {

  it('scans every text type this repository publishes, not only docs and TypeScript', () => {
    for (const ext of ['rs', 'toml', 'html', 'tsv', 'jsonl', 'ndjson', 'template', 'sql', 'swift', 'cfg']) {
      for (const text of [bannedName, bannedPath]) {
        const root = privacyFixture({ [`src/sample.${ext}`]: `first line\n${text}\n` });
        try {
          const r = runPrivacy(root);
          expect(r.status, ext).toBe(1);
          expect(r.stderr).toContain(`src/sample.${ext}`);
          expect(r.stderr).toContain('2:');
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    }
  });

  it('stops when git cannot list the files, instead of passing with nothing scanned', () => {
    const root = privacyFixture({ 'src/a.rs': `${bannedName}\n` });
    try {
      writeFileSync(join(root, '.git/index'), 'broken');
      for (const args of [[], ['--staged']]) {
        const r = runPrivacy(root, args);
        expect(r.status, r.stderr).toBe(2);
        expect(r.stderr).toContain('nothing was scanned');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports every name and path violation with its original line number', () => {
    const root = privacyFixture({
      'docs/a file.md': `safe\n${bannedName.toUpperCase()}\n${bannedPath}\n`,
      'src/b.ts': `${bannedName}\n`,
      'ignored.bin': bannedName,
    });
    try {
      const r = runPrivacy(root);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('BANNED NAME in docs/a file.md');
      expect(r.stderr).toContain(`2:${bannedName.toUpperCase()}`);
      expect(r.stderr).toContain(`BANNED PATH '${bannedPath}' in docs/a file.md`);
      expect(r.stderr).toContain('BANNED NAME in src/b.ts');
      expect(r.stderr).not.toContain('ignored.bin');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves exact allowlist paths, case-sensitive path rules, and the changelog name check', () => {
    const root = privacyFixture({
      'CLAUDE.md': `${bannedName}\n${bannedPath}\n`,
      'CHANGELOG.md': `${bannedPath}\n`,
      'docs/case.md': `${bannedPath.toUpperCase()}\n`,
    });
    try {
      expect(runPrivacy(root).status).toBe(0);
      writeFileSync(join(root, 'CHANGELOG.md'), `${bannedName}\n`);
      const r = runPrivacy(root);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('BANNED NAME in CHANGELOG.md');
      expect(r.stderr).not.toContain('BANNED PATH');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('staged mode keeps its selected-file scope and scans their current working contents', () => {
    const root = privacyFixture({ 'selected.md': 'safe\n' });
    try {
      writeFileSync(join(root, 'intent.md'), `${bannedName}\n`);
      expect(spawnSync('git', ['add', '-N', 'intent.md'], { cwd: root }).status).toBe(0);
      expect(runPrivacy(root, ['--staged']).status).toBe(0);
      expect(runPrivacy(root).status).toBe(1);
      writeFileSync(join(root, 'selected.md'), `${bannedName}\n`);
      const r = runPrivacy(root, ['--staged']);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('BANNED NAME in selected.md');
      expect(r.stderr).not.toContain('intent.md');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('batches clean files while still checking matches beyond the first batch', () => {
    const root = privacyFixture(Object.fromEntries(Array.from({ length: 260 }, (_, i) => [`docs/clean ${i}.md`, 'safe\n'])));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const log = join(root, 'grep-calls');
    writeFileSync(join(bin, 'grep'), `#!/usr/bin/env bash\nprintf 'grep\\n' >> "$GREP_CALL_LOG"\nexec "$REAL_GREP" "$@"\n`, { mode: 0o755 });
    const env = { PATH: `${bin}:${process.env.PATH}`, GREP_CALL_LOG: log, REAL_GREP: Bun.which('grep')! };
    try {
      expect(runPrivacy(root, [], env).status).toBe(0);
      expect(readFileSync(log, 'utf8').trim().split('\n').length).toBeLessThan(10);
      writeFileSync(join(root, 'docs', 'clean 99.md'), `${bannedName}\n`);
      const r = runPrivacy(root, [], env);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('BANNED NAME in docs/clean 99.md');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed when a later candidate batch cannot be scanned', () => {
    const root = privacyFixture(Object.fromEntries(Array.from({ length: 260 }, (_, i) => [`docs/file ${i}.md`, `${bannedName}\n`])));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const marker = join(root, 'first-batch');
    writeFileSync(join(bin, 'grep'), `#!/usr/bin/env bash\nif [ -f "$BATCH_MARKER" ]; then\n  echo 'candidate scan failed' >&2\n  exit 2\nfi\nprintf done > "$BATCH_MARKER"\nexec "$REAL_GREP" "$@"\n`, { mode: 0o755 });
    try {
      const r = runPrivacy(root, [], { PATH: `${bin}:${process.env.PATH}`, BATCH_MARKER: marker, REAL_GREP: Bun.which('grep')! });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('candidate scan failed');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('blocks hardcoded non-555-01xx US phone numbers in test/ and recipes/ while allowing synthetic placeholders', () => {
    const compact11 = ['1', '200', '234', '0000'].join('');
    const e164Prefix = ['+1', '200', '234'].join('');
    const formatted = ['(', '200', ') ', '234', '-', '0000'].join('');
    const nonDrama555 = ['415', '-', '555', '-', '0200'].join('');
    const root = privacyFixture({
      'test/ok.test.ts': [
        'const a = "415-555-0199";',
        'const b = "+1-415-555-0100";',
        'const c = "14155550142";',
        'const d = "+1 555-555-0201";',
        'const e = "(555) 201-3344";',
        'const f = "cpu 4705 356 584 3699 23";',
      ].join('\n') + '\n',
      'test/fixtures/guards/example-guard/bad/sample.ts': `const fixture = "${nonDrama555}";\n`,
      'recipes/clean.md': 'Example: 415-555-0199 and -1001234567890\n',
    });
    try {
      expect(runPrivacy(root).status).toBe(0);

      writeFileSync(
        join(root, 'test/bad.test.ts'),
        `const rx = /${compact11}|\\${e164Prefix}/;\nconst p = "${formatted}";\nconst q = "${nonDrama555}";\n`,
      );
      expect(spawnSync('git', ['add', 'test/bad.test.ts'], { cwd: root }).status).toBe(0);
      const r = runPrivacy(root, ['--staged']);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('HARDCODED US PHONE NUMBER in test/bad.test.ts (line(s): 1,2,3)');
      expect(r.stderr).not.toContain(compact11);
      expect(r.stderr).not.toContain(formatted);

      // Overwriting the working tree without re-staging must NOT hide a staged phone number.
      writeFileSync(join(root, 'test/bad.test.ts'), 'const redacted = "415-555-0199";\n');
      const rStagedStillFails = runPrivacy(root, ['--staged']);
      expect(rStagedStillFails.status).toBe(1);
      expect(rStagedStillFails.stderr).toContain('HARDCODED US PHONE NUMBER in test/bad.test.ts (line(s): 1,2,3)');
      expect(spawnSync('git', ['add', 'test/bad.test.ts'], { cwd: root }).status).toBe(0);
      expect(runPrivacy(root, ['--staged']).status).toBe(0);

      // JSONL and NDJSON fixtures under test/ and recipes/ are also scanned.
      writeFileSync(join(root, 'test/fixtures/chat.jsonl'), `{"phone":"${formatted}"}\n`);
      writeFileSync(join(root, 'recipes/stream.ndjson'), `{"phone":"${compact11}"}\n`);
      expect(spawnSync('git', ['add', 'test/fixtures/chat.jsonl', 'recipes/stream.ndjson'], { cwd: root }).status).toBe(0);
      const r2 = runPrivacy(root);
      expect(r2.status).toBe(1);
      expect(r2.stderr).toContain('HARDCODED US PHONE NUMBER in test/fixtures/chat.jsonl (line(s): 1)');
      expect(r2.stderr).toContain('HARDCODED US PHONE NUMBER in recipes/stream.ndjson (line(s): 1)');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
