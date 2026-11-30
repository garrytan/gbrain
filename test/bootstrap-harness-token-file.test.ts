/**
 * GST-3989: `gbrain bootstrap harness --token-file PATH` reads the bearer from a file, so setup's team lane never puts the
 * owner's key on a command line; it refuses alongside --token and names an unreadable file.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseHarnessArgs } from '../src/core/bootstrap/harness.ts';

const dir = mkdtempSync(join(tmpdir(), 'gbrain-token-file-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('bootstrap harness --token-file', () => {
  test('reads the key from the file, trimmed', () => {
    const path = join(dir, 'owner.key');
    writeFileSync(path, 'gbrain_example_key\n');
    const flags = parseHarnessArgs(['--token-file', path]);
    expect(flags.error).toBeUndefined();
    expect(flags.token).toBe('gbrain_example_key');
  });

  test('refuses --token beside it and names a file it cannot read', () => {
    expect(parseHarnessArgs(['--token', 't', '--token-file', join(dir, 'owner.key')]).error).toContain('not both');
    expect(parseHarnessArgs(['--token-file', join(dir, 'missing.key')]).error).toContain('cannot be read');
  });
});
