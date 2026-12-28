/**
 * Regression suite for trailing --json compatibility after -- <positional...>
 * (GST-7109 / RADAR-290999), canonical --help / skill docs ordering, POSIX
 * literal-positional preservation after --, and JSON error envelopes.
 *
 * Synthetic placeholders only (00000000-0000-4000-8000-000000000001,
 * example-brain, alice@acme-example.com, notes/alpha-example).
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseOpArgs, printOpHelp } from '../src/cli/main.ts';
import { parseFlags as parseRecallFlags } from '../src/commands/recall.ts';
import { jsonRequested } from '../src/core/cli-force-exit.ts';
import { maybeEmitChannelNotice } from '../src/core/release-channel-notice.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withEnv } from './helpers/with-env.ts';

setDefaultTimeout(60_000);

const ROOT = resolve(import.meta.dir, '..');
const HOST_UUID = '00000000-0000-4000-8000-000000000001';
const MOUNT_UUID = '00000000-0000-4000-8000-000000000002';
const MISSING_UUID = '00000000-0000-4000-8000-000000000099';

function captureOpError(fn: () => unknown): OperationError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(OperationError);
    return err as OperationError;
  }
  throw new Error('Expected OperationError to be thrown');
}

function runCli(home: string, args: string[], extraEnv: Record<string, string> = {}) {
  const proc = Bun.spawnSync([process.execPath, 'src/cli.ts', ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      GBRAIN_HOME: home,
      GBRAIN_NO_BANNER: '1',
      GBRAIN_BACKUP_CHECK: '0',
      ...extraEnv,
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

function expectV1ErrorEnvelope(stdout: string, code: string): Record<string, unknown> {
  const trimmed = stdout.trim();
  expect(trimmed.length).toBeGreaterThan(0);
  const env = JSON.parse(trimmed) as Record<string, unknown>;
  expect(env.contract_version).toBe(1);
  expect(env.code).toBe(code);
  expect(env.error).toBe(code);
  expect(typeof env.message).toBe('string');
  return env;
}

describe('parseOpArgs trailing --json compatibility and POSIX -- safety', () => {
  test('write-request accepts trailing --json after -- <uuid> alongside canonical forms', () => {
    const op = operationsByName.get_write_request!;
    expect(parseOpArgs(op, ['--', HOST_UUID, '--json'])).toEqual({ request_id: HOST_UUID, json: true });
    expect(parseOpArgs(op, ['--json', '--', HOST_UUID])).toEqual({ json: true, request_id: HOST_UUID });
    expect(parseOpArgs(op, [HOST_UUID, '--json'])).toEqual({ request_id: HOST_UUID, json: true });
    expect(parseOpArgs(op, ['--', HOST_UUID, '--json=true'])).toEqual({ request_id: HOST_UUID, json: true });
    expect(parseOpArgs(op, ['--', HOST_UUID, '--json=false'])).toEqual({ request_id: HOST_UUID, json: false });
    expect(parseOpArgs(op, ['--', HOST_UUID, '--json', 'true'])).toEqual({ request_id: HOST_UUID, json: true });
    expect(parseOpArgs(op, ['--', HOST_UUID, '--json', 'false'])).toEqual({ request_id: HOST_UUID, json: false });
    expect(parseOpArgs(op, ['--applied', '--', HOST_UUID, '--json'])).toEqual({ applied: true, request_id: HOST_UUID, json: true });
  });

  test('write-request rejects genuinely unexpected extra positionals and non-json flags after --', () => {
    const op = operationsByName.get_write_request!;
    const stray = captureOpError(() => parseOpArgs(op, ['--', HOST_UUID, 'unexpected-extra']));
    expect(stray.code).toBe('invalid_params');
    expect(stray.message).toContain('unexpected-extra');

    const strayBeforeJson = captureOpError(() => parseOpArgs(op, ['--', HOST_UUID, 'stray-arg', '--json']));
    expect(strayBeforeJson.code).toBe('invalid_params');
    expect(strayBeforeJson.message).toContain('stray-arg');

    const strayAfterJson = captureOpError(() => parseOpArgs(op, ['--', HOST_UUID, '--json', 'stray-arg']));
    expect(strayAfterJson.code).toBe('invalid_params');
    expect(strayAfterJson.message).toContain('stray-arg');

    const otherFlag = captureOpError(() => parseOpArgs(op, ['--', HOST_UUID, '--applied']));
    expect(otherFlag.code).toBe('invalid_params');
    expect(otherFlag.message).toContain('--applied');

    const badInline = captureOpError(() => parseOpArgs(op, ['--', HOST_UUID, '--json=0']));
    expect(badInline.code).toBe('invalid_params');
    expect(badInline.message).toContain('--json');
  });

  test('POSIX guardrail: --json is NEVER consumed as a flag while a declared positional slot is open', () => {
    expect(parseOpArgs(operationsByName.search!, ['--', '--json'])).toEqual({ query: '--json' });
    expect(parseOpArgs(operationsByName.search!, ['--', '--json', '--json'])).toEqual({ query: '--json', json: true });
    expect(parseOpArgs(operationsByName.get_write_request!, ['--', '--json'])).toEqual({ request_id: '--json' });
    expect(parseOpArgs(operationsByName.get_write_request!, ['--', '--json', '--json'])).toEqual({ request_id: '--json', json: true });
    expect(parseOpArgs(operationsByName.get_page!, ['--', '--json'])).toEqual({ slug: '--json' });
    expect(parseOpArgs(operationsByName.get_page!, ['--', 'notes/alpha-example', '--json'])).toEqual({ slug: 'notes/alpha-example', json: true });
    expect(parseOpArgs(operationsByName.whois!, ['--', 'alice@acme-example.com', '--json'])).toEqual({ query: 'alice@acme-example.com', json: true });

    // 2-positional op: 2nd slot open -> --json binds to to; both filled -> trailing --json sets json: true.
    expect(parseOpArgs(operationsByName.add_link!, ['--', 'notes/a', '--json'])).toEqual({ from: 'notes/a', to: '--json' });
    expect(parseOpArgs(operationsByName.add_link!, ['--', 'notes/a', 'notes/b', '--json'])).toEqual({ from: 'notes/a', to: 'notes/b', json: true });
    expect(parseOpArgs(operationsByName.add_link!, ['--to', 'notes/b', '--', 'notes/a', '--json'])).toEqual({ to: 'notes/b', from: 'notes/a', json: true });

    // 0-positional ops and already-filled positional slots still reject -- --json.
    expect(captureOpError(() => parseOpArgs(operationsByName.list_pages!, ['--', '--json'])).code).toBe('invalid_params');
    expect(captureOpError(() => parseOpArgs(operationsByName.remember!, ['--fact', 'hello', '--', '--json'])).code).toBe('invalid_params');
  });

  test('recall parseFlags matches trailing --json compat while preserving -- --json literal entity', () => {
    expect(parseRecallFlags(['--', '--json'])).toMatchObject({ entity: '--json', json: false });
    expect(parseRecallFlags(['--', '--json', '--json'])).toMatchObject({ entity: '--json', json: true });
    expect(parseRecallFlags(['--', 'Alice Example', '--json'])).toMatchObject({ entity: 'Alice Example', json: true });
    expect(captureOpError(() => parseRecallFlags(['--', 'Alice', 'Example', '--json'])).code).toBe('invalid_params');
    expect(captureOpError(() => parseRecallFlags(['--', 'Alice Example', '--json', 'extra'])).code).toBe('invalid_params');
    expect(captureOpError(() => parseRecallFlags(['Alice Example', '--', '--json'])).code).toBe('invalid_params');
  });
});

describe('jsonRequested recognizes trailing --json after filled positional slots without breaking POSIX --', () => {
  test('trailing --json after declared positionals returns true, including with stray args', () => {
    expect(jsonRequested(['write-request', '--', HOST_UUID, '--json'])).toBe(true);
    expect(jsonRequested(['write-request', '--brain', 'example-brain', '--', HOST_UUID, '--json'])).toBe(true);
    expect(jsonRequested(['write-request', '--', HOST_UUID, 'stray-arg', '--json'])).toBe(true);
    expect(jsonRequested(['write-request', '--', HOST_UUID, '--json', 'stray-arg'])).toBe(true);
    expect(jsonRequested(['write-request', '--', HOST_UUID, '--json=true'])).toBe(true);
    expect(jsonRequested(['write-request', '--', HOST_UUID, '--json=false'])).toBe(false);
    expect(jsonRequested(['write-request', '--', HOST_UUID, '--json', 'false'])).toBe(false);
    expect(jsonRequested(['write-request', '--', HOST_UUID, '--json', '--json=false'])).toBe(false);
    expect(jsonRequested(['migrate', 'embeddings', '--json', '--json=false'])).toBe(true);
    expect(jsonRequested(['write-request', '--', '--json', '--json'])).toBe(true);
    expect(jsonRequested(['whois', '--', 'alice@acme-example.com', '--json'])).toBe(true);
    expect(jsonRequested(['get', '--source', 'default', '--', 'notes/alpha-example', '--json'])).toBe(true);
    expect(jsonRequested(['search', '--', '--json', '--json'])).toBe(true);
    expect(jsonRequested(['link', '--', 'notes/a', 'notes/b', '--json'])).toBe(true);
    expect(jsonRequested(['link', '--to', 'notes/b', '--', 'notes/a', '--json'])).toBe(true);
    expect(jsonRequested(['timeline-add', '--', 'notes/a', '2026-12-21', 'shipped', '--json'])).toBe(true);
    expect(jsonRequested(['recall', '--', 'Alice Example', '--json'])).toBe(true);
    expect(jsonRequested(['recall', '--', 'Alice', 'Example', '--json'])).toBe(true);
    expect(jsonRequested(['recall', '--json', 'false'])).toBe(true);
    expect(jsonRequested(['put', '--file', '/missing.md', '--', 'notes/a', '--json'])).toBe(true);
    expect(jsonRequested(['search', '--exact', '--slug-prefix', 'notes/', '--', 'foo', '--json'])).toBe(true);
    expect(jsonRequested(['search', '--exact', '--slug-prefix', 'notes/', '--', '--json'])).toBe(false);
    expect(jsonRequested(['write-request', '--brain', 'INVALID!', '--', HOST_UUID, '--json'])).toBe(true);
    expect(jsonRequested(['--brain', 'INVALID!', 'write-request', '--', HOST_UUID, '--json'])).toBe(true);
    expect(jsonRequested(['write-request', '--wait', '30s', '--', HOST_UUID, '--json'])).toBe(true);
    expect(jsonRequested(['write-request', '--brain', 'INVALID!', '--', '--json'])).toBe(false);

    const noticeHome = mkdtempSync(join(tmpdir(), 'gbrain-wr-notice-'));
    try {
      withEnv({ GBRAIN_HOME: noticeHome, GBRAIN_RELEASE_CHANNEL: undefined }, () => {
        expect(maybeEmitChannelNotice({
          command: 'write-request',
          args: ['write-request', '--', HOST_UUID, '--json'],
          cfg: null,
          write: () => { throw new Error('must stay silent under trailing --json'); },
        })).toBe(false);
        const emitted: string[] = [];
        expect(maybeEmitChannelNotice({
          command: 'write-request',
          args: ['write-request', '--', HOST_UUID],
          cfg: null,
          write: (line) => { emitted.push(line); },
        })).toBe(true);
        expect(emitted.length).toBe(1);
      });
    } finally {
      rmSync(noticeHome, { recursive: true, force: true });
    }
  });

  test('open positional slots, 0-positional ops, and variadic commands keep --json literal (false)', () => {
    expect(jsonRequested(['write-request', '--', '--json'])).toBe(false);
    expect(jsonRequested(['write-request', '--', '--json', 'stray-arg'])).toBe(false);
    expect(jsonRequested(['search', '--', '--json'])).toBe(false);
    expect(jsonRequested(['get', '--', '--json'])).toBe(false);
    expect(jsonRequested(['recall', '--', '--json'])).toBe(false);
    expect(jsonRequested(['recall', 'Alice Example', '--', '--json'])).toBe(false);
    expect(jsonRequested(['put', '--slug', 'notes/a', '--file', '/missing.md', '--', '--json'])).toBe(false);
    expect(jsonRequested(['link', '--', 'notes/a', '--json'])).toBe(false);
    expect(jsonRequested(['timeline-add', '--', 'notes/a', '2026-12-21', '--json'])).toBe(false);
    expect(jsonRequested(['list', '--', '--json'])).toBe(false);
    expect(jsonRequested(['list', '--', 'stray', '--json'])).toBe(false);
    expect(jsonRequested(['agent', 'run', '--', 'say', '--json'])).toBe(false);
    expect(jsonRequested(['git', 'commit-push', '-m', 'msg', '--', 'notes/a.md', '--json'])).toBe(false);
    expect(jsonRequested(['frontmatter', 'validate', '--', 'notes/a.md', '--json'])).toBe(false);
  });
});

describe('help and skill docs advertise canonical [--json] -- <arg> syntax', () => {
  test('write-request --help places [--json] before -- <request_id>', () => {
    const lines: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.join(' ')); };
    try { printOpHelp(operationsByName.get_write_request!, 'write-request'); } finally { console.log = log; }
    const help = lines.join('\n');
    expect(help).toContain('gbrain write-request --brain host [--json] -- <request_id>');
    expect(help).not.toMatch(/--\s+<request_id>[^\n]*--json/);
  });

  test('skills/cold-start/hardening.md places --json before -- for gbrain whois', () => {
    const text = readFileSync(join(ROOT, 'skills/cold-start/hardening.md'), 'utf8');
    expect(text).toContain('gbrain whois --json -- "<email-or-name>"');
    expect(text).not.toMatch(/gbrain whois -- [^\n]*--json/);
  });
});

describe('end-to-end CLI on real PGLite brains (host + mounted example-brain)', () => {
  let home: string;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-wr-trailing-json-'));
    async function seedBrainWithReceipt(
      dbPath: string,
      worktreeDir: string,
      requestId: string,
      slug: string,
      title: string,
      body: string,
      afterSeed?: (engine: PGLiteEngine) => Promise<void>,
    ) {
      mkdirSync(worktreeDir, { recursive: true });
      const engine = new PGLiteEngine();
      await engine.connect({ database_path: dbPath });
      await engine.initSchema();
      const logger = { info() {}, warn() {}, error() {} };
      await withEnv({ GBRAIN_HOME: home }, async () => {
        await claimWorktree(engine, 'default', worktreeDir);
        await submitPageMutation(
          { engine, sourceId: 'default', remote: false, config: { engine: 'pglite', embedding_disabled: true }, dryRun: false, logger } as never,
          {
            operation: 'put_page',
            params: {
              slug,
              content: '---\ntype: note\ntitle: ' + title + '\n---\n' + body + '\n',
              request_id: requestId,
            },
          },
        );
      });
      if (afterSeed) await afterSeed(engine);
      await disposePersistenceConsumer(engine);
      await engine.disconnect();
    }
    const hostDb = join(home, '.gbrain', 'pglite');
    const mountDb = join(home, 'example-brain.pglite');
    const mountDir = join(home, 'example-brain-checkout');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(
      join(home, '.gbrain', 'config.json'),
      JSON.stringify({ engine: 'pglite', database_path: hostDb, embedding_model: 'none' }) + '\n',
    );
    writeFileSync(
      join(home, '.gbrain', 'mounts.json'),
      JSON.stringify({
        version: 1,
        mounts: [
          {
            id: 'example-brain',
            path: mountDir,
            engine: 'pglite',
            database_path: mountDb,
            enabled: true,
          },
        ],
      }) + '\n',
    );

    await seedBrainWithReceipt(
      hostDb,
      join(home, 'host-checkout'),
      HOST_UUID,
      'notes/alpha-example',
      'Alpha Example',
      'Contains literal token --json for POSIX search check.',
      async (engine) => {
        await engine.putPage('people/alice-example', {
          title: 'Alice Example',
          type: 'person',
          compiled_truth: 'Email: alice@acme-example.com',
          frontmatter: { type: 'person', title: 'Alice Example', email: 'alice@acme-example.com' },
        } as never);
      },
    );

    await seedBrainWithReceipt(
      mountDb,
      mountDir,
      MOUNT_UUID,
      'notes/mount-example',
      'Mount Example',
      'Stored in mounted example-brain.',
    );
  }, 120_000);

  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test('write-request succeeds with trailing --json, --brain host, --brain example-brain, and canonical forms', () => {
    const cases: Array<[string[], string]> = [
      [['write-request', '--', HOST_UUID, '--json'], HOST_UUID],
      [['write-request', '--brain', 'host', '--', HOST_UUID, '--json'], HOST_UUID],
      [['write-request', '--brain', 'example-brain', '--', MOUNT_UUID, '--json'], MOUNT_UUID],
      [['write-request', '--json', '--', HOST_UUID], HOST_UUID],
      [['write-request', HOST_UUID, '--json'], HOST_UUID],
    ];
    for (const [argv, expectedId] of cases) {
      const res = runCli(home, argv);
      expect(res.exitCode, argv.join(' ') + ' stderr: ' + res.stderr).toBe(0);
      const doc = JSON.parse(res.stdout) as { request_id: string; state: string };
      expect(doc.request_id).toBe(expectedId);
      expect(doc.state).toBe('committed');
    }
  });

  test('write-request emits valid JSON error envelopes on nonexistent UUID and stray positional with trailing --json', () => {
    const missing = runCli(home, ['write-request', '--', MISSING_UUID, '--json']);
    expect(missing.exitCode).toBe(1);
    const missingEnv = expectV1ErrorEnvelope(missing.stdout, 'not_found');
    expect(String(missingEnv.message).length).toBeGreaterThan(0);

    const strayJson = runCli(home, ['write-request', '--', HOST_UUID, 'stray-arg', '--json']);
    expect(strayJson.exitCode).toBe(2);
    const strayEnv = expectV1ErrorEnvelope(strayJson.stdout, 'invalid_params');
    expect(String(strayEnv.message)).toContain('stray-arg');

    const strayPlain = runCli(home, ['write-request', '--', HOST_UUID, 'unexpected-extra']);
    expect(strayPlain.exitCode).toBe(2);
    expect(strayPlain.stdout.trim()).toBe('');
    expect(strayPlain.stderr).toContain('Error [invalid_params]');
    expect(strayPlain.stderr).toContain('unexpected-extra');

    const badBrain = runCli(home, ['write-request', '--brain', 'INVALID!', '--', HOST_UUID, '--json']);
    expect(badBrain.exitCode).toBe(1);
    const badBrainEnv = expectV1ErrorEnvelope(badBrain.stdout, 'internal_error');
    expect(String(badBrainEnv.message)).toContain('INVALID!');

    const badWait = runCli(home, ['write-request', '--wait', '30s', '--', HOST_UUID, '--json']);
    expect(badWait.exitCode).toBe(2);
    expectV1ErrorEnvelope(badWait.stdout, 'invalid_params');

    const exactStray = runCli(home, ['search', '--exact', '--slug-prefix', 'notes/', '--', 'foo', 'stray', '--json']);
    expect(exactStray.exitCode).toBe(2);
    expectV1ErrorEnvelope(exactStray.stdout, 'invalid_params');
  });

  test('POSIX literal preservation end-to-end: search -- --json and write-request -- --json do not enable JSON mode', () => {
    const searchLiteral = runCli(home, ['search', '--', '--json']);
    expect(searchLiteral.exitCode, searchLiteral.stderr).toBe(0);
    expect(() => JSON.parse(searchLiteral.stdout)).toThrow();
    expect(searchLiteral.stdout).toContain('notes/alpha-example');

    const wrLiteral = runCli(home, ['write-request', '--', '--json']);
    expect(wrLiteral.exitCode).toBe(1);
    expect(wrLiteral.stdout.trim()).toBe('');
    expect(wrLiteral.stderr).toContain('Error [not_found]');

    const wrLiteralJson = runCli(home, ['write-request', '--', '--json', '--json']);
    expect(wrLiteralJson.exitCode).toBe(1);
    expectV1ErrorEnvelope(wrLiteralJson.stdout, 'not_found');
  });

  test('sibling ops (whois, get) succeed with trailing --json after -- and write-request --help matches canonical syntax', () => {
    const whoisRes = runCli(home, ['whois', '--', 'alice@acme-example.com', '--json']);
    expect(whoisRes.exitCode, whoisRes.stderr).toBe(0);
    const whoisDoc = JSON.parse(whoisRes.stdout) as { matches: Array<{ slug: string }> };
    expect(whoisDoc.matches.map(m => m.slug)).toEqual(['people/alice-example']);

    const getRes = runCli(home, ['get', '--', 'notes/alpha-example', '--json']);
    expect(getRes.exitCode, getRes.stderr).toBe(0);
    const getDoc = JSON.parse(getRes.stdout) as { slug: string; title: string };
    expect(getDoc.slug).toBe('notes/alpha-example');
    expect(getDoc.title).toBe('Alpha Example');

    const helpRes = runCli(home, ['write-request', '--help']);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain('gbrain write-request --brain host [--json] -- <request_id>');
    expect(helpRes.stdout).not.toMatch(/--\s+<request_id>[^\n]*--json/);
  });
});
