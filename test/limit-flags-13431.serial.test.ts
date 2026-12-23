/**
 * #13431: a flag that limits a run (leave files out, cap the spend, only
 * check) was accepted and ignored, so the command did more than was asked.
 * Protects: a command that never reads such a flag refuses it before it runs,
 * the commands that do read it keep it, `import --exclude` leaves the files
 * out, and `features --auto-fix --max-usd` spends under its cap.
 * Serial: configures the AI gateway and process.stdout for the whole file.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unknownFlagError } from '../src/cli/cli-error.ts';
import { validateCommandFlags } from '../src/cli/flag-validation.ts';
import { splitFlagEquals } from '../src/cli/flag-equals.ts';
import { runDream } from '../src/commands/dream.ts';
import { runFeatures } from '../src/commands/features.ts';
import { ImportAbortError, runImport } from '../src/commands/import.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { CLI_FLAG_REGISTRY } from '../src/core/cli-flag-registry.generated.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

describe('limit flags a command never reads are refused', () => {
  const refused = [
    'sync --max-usd 1', 'sync --max-cost 1', 'sync --max-cost-usd 1', 'sync --check-only', 'autopilot --max-usd 1', 'autopilot --max-cost 1',
    'maintain --max-usd 1', 'maintain --check-only', 'upgrade --check-only', 'upgrade --cost-estimate', 'post-upgrade --check-only', 'post-upgrade --cost-estimate',
    'setup codex --max-usd 1', 'init --max-usd 1', 'decide enable rerank --yes --max-usd 1', 'embed --stale --max-runtime 5', 'enrich --max-runtime 5',
    'reindex --markdown --max-runtime 5', 'reindex --markdown --max-cost-usd 1', 'extract-conversation-facts --max-cost 1', 'reinit-pglite --exclude notes/**',
    'embed --stale --yes --max-cost-usd 1', 'embed --stale --yes --max-cost-usd=1', 'jobs submit enrich --yes --max-cost-usd 1',
  ];
  for (const line of refused) {
    test(line, () => {
      const [command, ...args] = line.split(' ');
      expect(validateCommandFlags(command!, args)).toBe(args.find(a => /^--(max|check-only|cost-estimate|exclude)/.test(a))!.split('=')[0]!);
    });
  }

  const accepted = [
    'sync --exclude drafts/**', 'import notes --exclude drafts/**', 'lint notes --exclude drafts', 'sources inspect repo --exclude drafts/**', 'repos connect repo --exclude drafts/**',
    'embed --stale --max-usd 1', 'embed --stale --max-cost 1', 'embed --stale --facts --yes --max-cost-usd 1', 'enrich --max-usd 1', 'enrich --max-cost-usd 1',
    'reindex --markdown --max-usd 1', 'reindex --markdown --max-cost 1', 'reindex --markdown --cost-estimate', 'reindex-code --max-cost 1', 'reindex-code --max-cost-usd 1',
    'features --auto-fix --max-usd 1', 'features --auto-fix --max-cost 1', 'book-mirror --max-usd 1', 'brainstorm topic --max-cost 1', 'lsd topic --max-usd 1', 'lsd topic --max-cost 1',
    'doctor --remediate --max-usd 1', 'doctor --remediate --max-cost 1', 'onboard --auto --max-usd 1', 'repair fences --max-usd 1', 'dream retriage --max-usd 1',
    'extract-conversation-facts --max-cost-usd 1', 'transcripts ingest file --max-cost-usd 1', 'skillopt skill --max-cost-usd 1', 'migrate embeddings --to openai:text-embedding-3-small --max-cost-usd 1',
    'jobs submit enrich --max-usd 1', 'jobs submit enrich --max-cost 1', 'self-upgrade --check-only', 'check-update --check-only', 'eval prune --older-than 30d --dry-run',
  ];
  for (const line of accepted) {
    test(`still accepted: ${line}`, () => {
      const [command, ...args] = line.split(' ');
      expect(validateCommandFlags(command!, args)).toBeNull();
    });
  }

  test('a refused cap points to another cap or to none', () => {
    const say = (command: string, flag: string) => unknownFlagError(command, flag, 'unknown flag', CLI_FLAG_REGISTRY[command]).message;
    expect(say('sync', '--max-usd')).toBe('unknown flag');
    expect(say('embed', '--max-cost-usd')).toBe('unknown flag (did you mean --max-usd?)');
  });

  test('the other eval commands still refuse --dry-run', () => {
    expect(validateCommandFlags('eval', ['export', '--dry-run'])).toBe('--dry-run');
  });

  test('dream refuses the limits only `dream retriage` reads', async () => {
    const error = console.error;
    const seen: string[] = [];
    console.error = (...a: unknown[]) => { seen.push(a.map(String).join(' ')); };
    try {
      for (const args of [['--max-usd', '1'], ['--limit', '1'], ['--since', '2026-01-01'], ['--threshold', '0.5'], ['--max-usd=1']]) {
        _resetCliExitVerdictForTests();
        seen.length = 0;
        expect(await runDream(null, args)).toBeUndefined();
        expect(currentExitCode()).toBe(2);
        expect(seen.join('\n')).toContain(`${args[0]!.split('=')[0]} belongs to the 'retriage' subcommand`);
      }
    } finally { console.error = error; _resetCliExitVerdictForTests(); }
  });
});

describe('on a brain', () => {
  let engine: PGLiteEngine;
  let root: string;
  let notes: string;
  let calls = 0;
  const err: string[] = [];
  const saved = { error: console.error, log: console.log, warn: console.warn };

  beforeAll(async () => {
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'sk-test-fake' } });
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
      calls++;
      return { embeddings: values.map(() => new Array(1536).fill(0.001)), usage: { tokens: 1_000_000 } };
    }) as never);
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);
  afterAll(async () => { __setEmbedTransportForTests(null); resetGateway(); await engine.disconnect(); });
  beforeEach(async () => {
    await resetPgliteState(engine);
    root = mkdtempSync(join(tmpdir(), 'gbrain-limit-flags-'));
    notes = join(root, 'notes');
    for (const path of ['keep.md', 'drafts/one.md', 'drafts/deep/two.md', 'private/three.md']) {
      mkdirSync(join(notes, path, '..'), { recursive: true });
      writeFileSync(join(notes, path), `---\ntype: note\ntitle: ${path}\n---\n\nSynthetic body of ${path}.\n`);
    }
    calls = 0;
    err.length = 0;
    console.error = console.warn = (...a: unknown[]) => { err.push(a.map(String).join(' ')); };
    console.log = () => {};
  });
  afterEach(() => { Object.assign(console, saved); rmSync(root, { recursive: true, force: true }); });

  const importNotes = (...args: string[]) => withEnv({ GBRAIN_HOME: root }, () => runImport(engine, [...args, '--no-embed']));
  const slugs = async () => (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages ORDER BY slug')).map(r => r.slug);

  test('import --exclude leaves the files out, repeated and in either position', async () => {
    await importNotes('--exclude', 'drafts/**', notes, '--exclude', 'private/**');
    expect(await slugs()).toEqual(['keep']);
  });

  test('import --exclude=<glob> works the same', async () => {
    const args = [notes, '--exclude=drafts/**'];
    const split = await splitFlagEquals('import', args);
    if ('refusal' in split) throw split.refusal;
    await importNotes(...split.args);
    expect(await slugs()).toEqual(['keep', 'private/three']);
    await resetPgliteState(engine);
    await importNotes(...args);
    expect(await slugs()).toEqual(['keep', 'private/three']);
  });

  test('a pattern that matches no file is named', async () => {
    await importNotes(notes, '--exclude', 'draft');
    expect(err.join('\n')).toContain('--exclude "draft" matched no file, so it left nothing out');
  });

  test('a single file can be left out by its name', async () => {
    await importNotes(join(notes, 'keep.md'), '--exclude', 'keep.md');
    expect(await slugs()).toEqual([]);
  });

  test('a missing value and --calls refuse with exit 2 and import nothing', async () => {
    for (const args of [[notes, '--exclude'], [notes, '--exclude', '--fresh'], [notes, '--exclude='], [notes, '--calls', '--exclude', 'drafts/**']]) {
      const e = await importNotes(...args).then(() => null, (x: unknown) => x);
      expect(e).toBeInstanceOf(ImportAbortError);
      expect((e as ImportAbortError).exitCode).toBe(2);
      expect(await slugs()).toEqual([]);
    }
  });

  test('an import with --exclude leaves the sync position alone, a full one moves it', async () => {
    const git = (...a: string[]) => execFileSync('git', ['-C', notes, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...a], { stdio: 'pipe' });
    git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'seed');
    await importNotes(notes, '--exclude', 'drafts/**');
    expect(await engine.getConfig('sync.last_commit')).toBeNull();
    expect(err.join('\n')).toContain('sync.last_commit NOT advanced: --exclude left files out');
    await importNotes(notes);
    expect(await engine.getConfig('sync.last_commit')).toBe(String(execFileSync('git', ['-C', notes, 'rev-parse', 'HEAD'])).trim());
    expect(await slugs()).toEqual(['drafts/deep/two', 'drafts/one', 'keep', 'private/three']);
  });

  test('features --auto-fix stops at the approved cap', async () => {
    for (let i = 0; i < 6; i++) await importFromContent(engine, `notes/n${i}`, `---\ntitle: n${i}\ntype: note\n---\n\nA short note number ${i} for the cap test.\n`, { noEmbed: true });
    for (let i = 0; i < 6; i++) {
      await engine.addTimelineEntry(`notes/n${i}`, { date: '2026-01-01', summary: `Synthetic event ${i}` });
      await engine.addLink(`notes/n${i}`, `notes/n${(i + 1) % 6}`);
    }
    await withEnv({ GBRAIN_HOME: root, HOME: root, GBRAIN_AUDIT_DIR: root, GBRAIN_EMBED_CONCURRENCY: '1' }, () => runFeatures(engine, ['--json', '--auto-fix', '--max-usd', '0.10']));
    const [row] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM content_chunks WHERE embedding IS NOT NULL');
    expect(calls).toBe(1);
    expect(Number(row!.n)).toBeLessThan(6);
  });
});
