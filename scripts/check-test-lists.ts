#!/usr/bin/env bun
/**
 * Lists that tests compare with the tree, checked before a full CI run: every
 * *.serial.test.ts has its row in scripts/serial-files.tsv, and the
 * --tools-json golden (test/cli-goldens.test.ts) matches what the CLI prints.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCliBatch } from '../test/helpers/cli-spawn.ts';
import { checkRepoSerialManifest } from './lib/serial-manifest.ts';

const root = resolve(import.meta.dir, '..');
const errors = checkRepoSerialManifest(root);

const golden = 'test/fixtures/goldens/cli/tools-json.json';
const home = mkdtempSync(join(tmpdir(), 'gbrain-check-test-lists-'));
try {
  const [printed] = await runCliBatch([['--tools-json']], { home });
  const expected = (JSON.parse(readFileSync(join(root, golden), 'utf-8')) as { golden: { stdoutSha256: string } }).golden.stdoutSha256;
  if (printed!.exitCode !== 0) errors.push(`gbrain --tools-json exited ${printed!.exitCode}:\n${printed!.stderr}`);
  else if (createHash('sha256').update(printed!.stdout).digest('hex') !== expected) {
    errors.push(`${golden} is out of date: gbrain --tools-json prints a different tool list.\n`
      + 'Fix: GBRAIN_TEST_UPDATE_GOLDENS=1 bun test --timeout=60000 test/cli-goldens.test.ts, then review and commit the diff.');
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}

if (errors.length) {
  console.error(errors.join('\n\n'));
  process.exit(1);
}
console.log('check:test-lists OK');
