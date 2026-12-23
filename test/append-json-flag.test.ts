import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAppendArgs } from '../src/cli/commands/append.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { keylessBrainEnv } from './helpers/provider-env.ts';

describe('parseAppendArgs --json flag forms (#12078)', () => {
  test('accepts --json=true identically to --json', () => {
    expect(parseAppendArgs(['notes/log', '--json=true'])).toEqual(parseAppendArgs(['notes/log', '--json']));
    expect(parseAppendArgs(['notes/log', '--json=true'])).toEqual({
      slug: 'notes/log',
      json: true,
      help: false,
    });
    expect(
      parseAppendArgs(['--json=true', 'notes/log', '--file=entry.md', '--region=timeline', '--separator=none']),
    ).toEqual({
      slug: 'notes/log',
      file: 'entry.md',
      region: 'timeline',
      separator: 'none',
      json: true,
      help: false,
    });
  });

  test('defaults json to false and preserves -- sentinel for literal slugs', () => {
    expect(parseAppendArgs(['notes/log'])).toEqual({ slug: 'notes/log', json: false, help: false });
    expect(parseAppendArgs(['--', '--json=true'])).toEqual({ slug: '--json=true', json: false, help: false });
  });

  test('rejects --json=false and malformed --json=<value> forms without echoing values', () => {
    for (const value of ['false', 'foo', '', '1', '0', 'yes', 'TRUE', 'true\n', 'secret-value-example']) {
      let thrown: unknown;
      try {
        parseAppendArgs(['notes/log', `--json=${value}`]);
      } catch (err) {
        thrown = err;
      }
      expect(thrown, `--json=${value}`).toBeInstanceOf(OperationError);
      const opErr = thrown as OperationError;
      expect(opErr.code, `--json=${value}`).toBe('invalid_params');
      expect(opErr.message, `--json=${value}`).toContain('--json is a switch and takes no value.');
      expect(opErr.suggestion ?? '', `--json=${value}`).toContain('Write --json on its own');
      if (value.length > 0 && value !== 'true\n') {
        expect(opErr.message, `--json=${value}`).not.toContain(value);
        expect(opErr.suggestion ?? '', `--json=${value}`).not.toContain(value);
      }
    }
    expect(() => parseAppendArgs(['notes/log', '--json=true', '--json=false'])).toThrow(OperationError);
    expect(() => parseAppendArgs(['notes/log', '--refuse-lowering=true'])).toThrow(OperationError);
    expect(() => parseAppendArgs(['notes/log', '--refuse-lowering=false'])).toThrow(OperationError);
  });
});

describe('gbrain append CLI --json=true end-to-end (#12078)', () => {
  let home: string;
  let env: Record<string, string>;

  function cli(args: string[], input = '', timeout = 60_000) {
    return spawnSync(process.execPath, ['--no-env-file', 'run', 'src/cli.ts', ...args], {
      cwd: process.cwd(),
      env,
      encoding: 'utf8',
      input,
      timeout,
    });
  }

  function diag(res: ReturnType<typeof cli>): string {
    return [res.stderr, res.error?.message].filter(Boolean).join('\n');
  }

  function readPage(slug: string): { compiled_truth: string } {
    const res = cli(['get', slug, '--json']);
    expect(res.status, diag(res)).toBe(0);
    return JSON.parse(res.stdout);
  }

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-append-json-flag-'));
    env = keylessBrainEnv(process.env, home, {
      DATABASE_URL: undefined,
      GBRAIN_DATABASE_URL: undefined,
      GBRAIN_REMOTE_CLIENT_SECRET: undefined,
    });
    delete env.GBRAIN_SOURCE;
    delete env.GBRAIN_SURFACE;
    const init = cli(['init', '--pglite', '--no-embedding', '--non-interactive'], '', 90_000);
    expect(init.status, diag(init)).toBe(0);
    const seedFile = join(home, 'seed.md');
    writeFileSync(seedFile, '# Log\n\n- initial line\n');
    const put = cli(['put', 'notes/log', '--file', seedFile]);
    expect(put.status, diag(put)).toBe(0);
  }, 120_000);

  afterAll(() => {
    if (home) rmSync(home, { recursive: true, force: true });
  });

  test('appends once from stdin and file with --json=true and returns a JSON receipt', () => {
    const fromStdin = cli(['append', 'notes/log', '--json=true'], '- appended from stdin\n');
    expect(fromStdin.status, fromStdin.stderr).toBe(0);
    const stdinReceipt = JSON.parse(fromStdin.stdout);
    expect(stdinReceipt).toMatchObject({ slug: 'notes/log' });
    expect(stdinReceipt.appended_bytes).toBeGreaterThan(0);

    const entryFile = join(home, 'entry.md');
    writeFileSync(entryFile, '- appended from file\n');
    const fromFile = cli(['append', 'notes/log', `--file=${entryFile}`, '--json=true']);
    expect(fromFile.status, fromFile.stderr).toBe(0);
    const fileReceipt = JSON.parse(fromFile.stdout);
    expect(fileReceipt).toMatchObject({ slug: 'notes/log' });
    expect(fileReceipt.appended_bytes).toBeGreaterThan(0);

    expect(readPage('notes/log').compiled_truth).toBe(
      '# Log\n\n- initial line\n- appended from stdin\n- appended from file',
    );
  }, 60_000);

  test('rejects --json=false and malformed values with exit 2 without modifying the page', () => {
    const before = readPage('notes/log').compiled_truth;
    for (const flag of ['--json=false', '--json=foo', '--json=', '--json=secret-value-example']) {
      const res = cli(['append', 'notes/log', flag], '- must not be written\n');
      expect(res.status, `${flag}: ${diag(res)}`).toBe(2);
      expect(res.stderr, flag).toContain('--json is a switch and takes no value.');
      expect(res.stderr + res.stdout, flag).not.toContain('secret-value-example');
    }
    expect(readPage('notes/log').compiled_truth).toBe(before);
  }, 60_000);

  test('accepts --help with --json=true without failing flag parsing', () => {
    const res = cli(['append', '--help', '--json=true']);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('Usage: gbrain append');
  }, 30_000);
});
