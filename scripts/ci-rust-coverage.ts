#!/usr/bin/env bun
/** Fail closed when a tracked Rust test definition lacks real execution evidence. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CiManifest } from './ci-manifest.ts';

export interface Classification { file: string; kind: 'helper' | 'parent' | 'fixture'; reason: string }
// Strip comments, normal/raw strings and character literals before recognizing attributes.
// Preserve newlines and character positions. Nested block comments are legal Rust.
export function rustCode(source: string): string {
  let out = '', i = 0;
  const blank = (s: string) => s.replace(/[^\n]/g, ' ');
  while (i < source.length) {
    const start = i;
    if (source.startsWith('//', i)) {
      const end = source.indexOf('\n', i); i = end < 0 ? source.length : end;
    } else if (source.startsWith('/*', i)) {
      i += 2; let depth = 1;
      while (i < source.length && depth) {
        if (source.startsWith('/*', i)) { depth++; i += 2; }
        else if (source.startsWith('*/', i)) { depth--; i += 2; }
        else i++;
      }
    } else {
      const raw = /^(?:br|r)(#*)"/.exec(source.slice(i));
      if (raw) {
        const end = source.indexOf('"' + raw[1], i + raw[0].length);
        i = end < 0 ? source.length : end + raw[1].length + 1;
      } else if (source[i] === '"') {
        i++;
        while (i < source.length) {
          if (source[i] === '\\') i += 2;
          else if (source[i++] === '"') break;
        }
      } else {
        const character = /^'(?:\\(?:u\{[0-9a-fA-F_]+\}|x[0-9a-fA-F]{2}|.)|[^'\\\n])'/.exec(source.slice(i));
        if (character) i += character[0].length;
        else { out += source[i++]; continue; }
      }
    }
    out += blank(source.slice(start, i));
  }
  return out;
}

export const holdsTests = (source: string) => {
  const code = rustCode(source);
  return /#\s*\[\s*(?:[A-Za-z_]\w*\s*::\s*)*test\s*[\](]/.test(code)
    || /#\s*\[\s*cfg_attr\s*\([^\]]*,\s*(?:[A-Za-z_]\w*\s*::\s*)*test\s*[,)(]/.test(code);
};
export const testPath = (file: string) => /(?:^|\/)(?:tests?|fixtures?)(?:\/|\.)|(?:_tests?|tests)\.rs$/.test(file);

export function inventory(files: string[], read: (file: string) => string, classified: Classification[]) {
  const errors: string[] = [];
  const classes = new Map<string, Classification>();
  const tracked = new Set(files);
  for (const entry of classified) {
    if (classes.has(entry.file)) errors.push(`duplicate classification: ${entry.file}`);
    if (!tracked.has(entry.file)) errors.push(`stale classification: ${entry.file}`);
    if (!['helper', 'parent', 'fixture'].includes(entry.kind) || !entry.reason.trim()) errors.push(`invalid classification: ${entry.file}`);
    classes.set(entry.file, entry);
  }
  const definitions: string[] = [];
  for (const file of files.filter(f => f.startsWith('rust/') && f.endsWith('.rs'))) {
    const source = read(file), entry = classes.get(file), tests = holdsTests(source);
    // Scanner input fixtures contain sample test syntax, not Cargo targets.
    if (entry?.kind === 'fixture') {
      const scannerInput = /^rust\/scripts\/store-boundaries\/fixtures\/[^/]+\/rust\/crates\/gbrain-store\/src\/[^/]+\.rs$/.test(file);
      const historicalGenerator = file === 'rust/crates/gbrain-store/tests/fixtures/shadow_seed_v0_60_766/generate.rs';
      if (!scannerInput && !historicalGenerator) errors.push(`fixture classification is not a non-Cargo input: ${file}`);
      continue;
    }
    if (tests) {
      if (entry) errors.push(`test definition cannot be classified away: ${file}`);
      definitions.push(file);
    } else if ((testPath(file) || /#\s*\[\s*cfg\s*\([^\]]*\btest\b/.test(rustCode(source))) && !entry) {
      errors.push(`unclassified test support source: ${file}`);
    }
  }
  return { definitions: definitions.sort(), classified, errors };
}

export function checkExecution(definitions: string[], manifest: CiManifest) {
  const errors: string[] = [];
  if (!manifest.complete || manifest.failures.length) errors.push('manifest is incomplete or has failures');
  const executed = new Set(manifest.files.filter(f => f.executed > 0 && f.failed === 0 && f.lane === 'rust-cargo').map(f => f.file));
  for (const file of definitions) if (!executed.has(file)) errors.push(`no Cargo execution evidence: ${file}`);
  return { executed: definitions.filter(f => executed.has(f)).length, errors };
}

if (import.meta.main) {
  const root = process.cwd();
  const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  const classes = JSON.parse(readFileSync(join(root, 'scripts/ci-rust-source-classes.json'), 'utf8')) as Classification[];
  const result = inventory(files, file => readFileSync(join(root, file), 'utf8'), classes);
  const index = process.argv.indexOf('--manifest');
  const errors = [...result.errors];
  let executed: number | undefined;
  if (index >= 0) {
    const manifest = JSON.parse(readFileSync(process.argv[index + 1]!, 'utf8')) as CiManifest;
    for (const [field, expected] of [['sha', process.env.GITHUB_SHA], ['run_id', process.env.GITHUB_RUN_ID], ['run_attempt', process.env.GITHUB_RUN_ATTEMPT]] as const) {
      if (!expected || String(manifest[field]) !== expected) errors.push(`manifest ${field} is not bound to this run`);
    }
    const checked = checkExecution(result.definitions, manifest);
    executed = checked.executed; errors.push(...checked.errors);
  }
  const counts = Object.fromEntries(['helper', 'parent', 'fixture'].map(kind => [kind, classes.filter(c => c.kind === kind).length]));
  console.log(JSON.stringify({ definitions: result.definitions.length, classes: counts, executed, errors }, null, 2));
  process.exitCode = errors.length ? 1 : 0;
}
