/**
 * #13431: a `--dry-run` a command never read was accepted, and the real thing
 * ran. The flag registry holds one list per command, so a flag one subcommand
 * reads was legal for all of them.
 *
 * 1. Table: every CLI-only command that accepts `--dry-run` is decided in
 *    DRY_RUN_PREVIEWS, and a path it does not list refuses.
 * 2. State: the reported commands, run through the real CLI against a
 *    throwaway brain, change no token, config value, file or folder.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DRY_RUN_PREVIEWS, SCANNED_VALUE_FLAGS, dryRunRefusal, previewArgs, previewsDryRun, refuseIgnoredDryRun, repeatDryRun } from '../src/cli/dry-run-policy.ts';
import { routeCommand } from '../src/cli/command-route.ts';
import { validateCommandFlags } from '../src/cli/flag-validation.ts';
import { resolveAutopilotPositionals } from '../src/commands/autopilot.ts';
import { runSources } from '../src/commands/sources.ts';
import { parseSourceLifecycleArgs } from '../src/commands/sources-lifecycle-args.ts';
import { CLI_FLAG_REGISTRY } from '../src/core/cli-flag-registry.generated.ts';
import { credentialPath } from '../src/core/connectors/credentials.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';

const words = (line: string) => { const [command, ...args] = line.split(' '); return { command: command!, args }; };
const refused = (line: string) => { const { command, args } = words(line); return dryRunRefusal(command, args); };

describe('the preview table', () => {
  const accepting = Object.keys(CLI_FLAG_REGISTRY).filter(c => CLI_FLAG_REGISTRY[c]!.includes('--dry-run'));

  test('every command that accepts --dry-run is decided, and no entry is stale', () => {
    expect(Object.keys(DRY_RUN_PREVIEWS).sort()).toEqual(accepting.sort());
  });

  test('a subcommand nobody listed refuses', () => {
    const anyArguments = accepting.filter(c => previewsDryRun(c, ['made-up-subcommand', '--dry-run']));
    expect(anyArguments.sort()).toEqual(['apply-migrations', 'backfill', 'book-mirror', 'check-resolvable', 'db-repair', 'dream', 'embed', 'enrich', 'extract',
      'extract-conversation-facts', 'lint', 'maintain', 'migrate', 'pglite-repair', 'reconcile-links', 'reindex', 'reindex-code', 'reindex-frontmatter',
      'reindex-search-vector', 'repair', 'repair-jsonb', 'retrieval-upgrade', 'setup', 'skillopt', 'sync', 'upgrade']);
  });

  test.each([
    'bootstrap uninstall --delete-brain --yes --dry-run', 'bootstrap hooks --dry-run', 'bootstrap render --dry-run', 'bootstrap contract --dry-run', 'bootstrap repo --dry-run',
    'bootstrap attach --dry-run', 'bootstrap harness --dry-run', 'auth revoke ci-example --dry-run', 'auth create ci-example --dry-run', 'auth revoke-client x --dry-run',
    'auth set-min-trust x own --dry-run', 'auth permissions x set-takes-holders world --dry-run', 'auth register-client x --dry-run', 'auth local-writer list --dry-run',
    'config unset together_api_key --dry-run', 'config set k v --dry-run', 'frontmatter install-hook --dry-run', 'db-repair --yes --dry-run', 'db-repair -y --dry-run',
    'autopilot --uninstall --dry-run', 'autopilot uninstall --install --dry-run', 'autopilot resume --install --dry-run', 'autopilot --repo install --dry-run', 'autopilot --repo --reason resume --install --dry-run', 'autopilot install --dry-run -- pause', 'autopilot install --dry-run -- uninstall', 'git -m --path guard commit-push --dry-run', 'calibration --undo-wave --dry-run --regenerate', 'autopilot pause --dry-run', 'reindex --synopsis --yes --dry-run', 'reindex --segmented --apply --dry-run', 'autopilot resume --dry-run', 'autopilot --dry-run', 'maintain --unschedule --dry-run',
    'maintain --purge --yes --expect H --dry-run', 'connectors auth chatgpt --dry-run', 'connectors logout chatgpt --dry-run', 'jobs supervisor --dry-run', 'jobs cancel 7 --dry-run',
    'jobs work --dry-run', 'git guard --install --dry-run', 'git --path /tmp/x guard --dry-run', 'git --path commit-push guard --install --dry-run', 'git redact-unpushed --apply --dry-run', 'skillpack pin x --dry-run',
    'skillpack unpin x --dry-run', 'skillpack restore x --dry-run', 'skillpack registry x --dry-run', 'sources default notes --dry-run', 'sources rename a b --dry-run',
    'sources push notes --dry-run', 'sources rebind notes --dry-run', 'sources writer lock --dry-run', 'sources reconcile notes x --apply --dry-run', 'repos federate a --dry-run',
    'sync --skip-failed --dry-run', 'sync --break-lock --dry-run', 'sync trigger --dry-run', 'sync unblock --source a --apply --dry-run', 'transcripts recover --apply --dry-run',
    'transcripts archive off --dry-run', 'transcripts archive adopt-legacy --dir x --apply --dry-run', 'access owner set x --dry-run', 'trust backfill --label-lowerings --dry-run',
    'dream reset-key x --dry-run', 'storage adopt x --dry-run', 'files verify --dry-run', 'doctor --dry-run', 'search modes --reset --dry-run', 'search tune --apply --dry-run',
    'forget 42 --dry-run', 'waiting done 3 --dry-run', 'upgrade --check-downgrade --dry-run',
  ])('refuses: gbrain %s', (line) => {
    const e = refused(line);
    expect(e?.code).toBe('invalid_params');
    expect(e!.message).toContain('nothing was run or changed');
    expect(e!.suggestion).toContain('leave out --dry-run');
  });

  test.each([
    'auth rescope --client x --dry-run', 'auth local-writer register cli --dry-run', 'bootstrap harness --remove --dry-run', 'autopilot --install --dry-run', 'autopilot install --dry-run', 'reindex --synopsis --dry-run', 'reindex --segmented --dry-run', 'reindex --aliases --dry-run', 'migrate --to pglite --dry-run', 'calibration --undo-wave w1 --dry-run', 'config set k v',
    'db-repair --dry-run', 'dream --dry-run', 'dream retriage --dry-run', 'embed notes/a --dry-run', 'embed --stale --dry-run', 'extract links --source db --dry-run',
    'extract --stale --dry-run', 'doctor --fix --dry-run', 'doctor --remediate --dry-run', 'forget 42 --purge --dry-run', 'git commit-push --dry-run', 'git --path /tmp/x commit-push --dry-run', 'git --path scan commit-push --dry-run',
    'jobs prune --dry-run', 'jobs cancel --select stale --dry-run', 'maintain --dry-run', 'maintain --schedule --dry-run', 'mcp expose --dry-run', 'migrate --to postgres --dry-run',
    'pages purge-deleted --dry-run', 'repos purge x --dry-run', 'skillpack reference --all --dry-run', 'sources remove notes --dry-run', 'sources restore notes --dry-run',
    'sources set-private private-notes --to owner --dry-run', 'sources set-private private-notes --off --dry-run',
    'forget --purge --status --request-id 0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f --continue --dry-run',
    'sources writer activate --confirm-quiesced --dry-run', 'sources writer transfer prepare notes --dry-run', 'sync --source notes --dry-run', 'takes extract --from-pages --dry-run',
    'transcripts archive run --dry-run', 'trust claim-sources --relower --dry-run', 'upgrade --restart-only --dry-run', 'search modes --reset', 'search dry --dry-run',
  ])('leaves alone: gbrain %s', (line) => {
    expect(refused(line)).toBeNull();
  });

  test('a value or a -- does not switch the refusal off, and text after -- stays text', () => {
    expect(refused('auth revoke x --dry-run=false')).not.toBeNull();
    expect(refused('auth revoke x --dry-run false')).not.toBeNull();
    expect(refused('auth revoke x -- --dry-run')).not.toBeNull();
    expect(refused('agent run -- explain --dry-run')).toBeNull();
    expect(refused('google exec --account a@example.com -- gwscli drive --dry-run')).toBeNull();
  });

  test('a flag that stands only after -- refuses, because handlers disagree on whether they read it there', () => {
    for (const line of ['files clean notes --yes -- --dry-run', 'bootstrap uninstall --delete-brain --yes -- --dry_run', 'post-upgrade -- --dry-run', 'creds remove example -- --dry-run', 'google disconnect a@example.com -- --dry-run',
      'relay token revoke example -- --dry-run', 'agent register x -- --dry-run', 'git commit-push -m x -- notes.md --dry-run']) {
      expect(refused(line)?.suggestion).toBe('Move --dry-run before the --.');
    }
    expect(refused('files clean notes --dry-run -- x')).toBeNull();
    expect(refused('files clean notes --yes -- --dry-run=sk-example-secret')?.message).toContain('may not read a --dry-run=… after --');
  });

  test('--dry-run never becomes the value of the flag before it', () => {
    const written = (line: string) => { const { command, args } = words(line); return repeatDryRun(command, args).join(' '); };
    expect(written('git commit-push -m --dry-run -- notes.md')).toBe('commit-push -m --dry-run --dry-run -- notes.md');
    expect(written('skillopt my-skill --held-out --dry-run --bootstrap-from-skill')).toBe('my-skill --held-out --dry-run --dry-run --bootstrap-from-skill');
    expect(written('git -m --dry-run --path guard commit-push --install')).toBe('-m --dry-run --dry-run --path guard commit-push --install');
    expect(written('takes extract --from-pages --dry-run')).toBe('extract --from-pages --dry-run --dry-run');
    for (const line of ['git commit-push -m x --dry-run -- a.md', 'embed --dry-run --stale', 'agent run -- --x --dry-run', 'embed people/alice-example --dry-run', 'embed --source=a --dry-run',
      // Their parsers refuse a repeated flag, and a flag where a value belongs.
      'sources writer claim --json --dry-run', 'auth local-writer register cli --json --dry-run',
      'mcp grant --json --dry-run', 'retrieval-upgrade --yes --dry-run', 'migrate embeddings --yes --dry-run', 'extract links --repair-attendance --dry-run']) {
      expect(written(line)).toBe(line.slice(line.indexOf(' ') + 1));
    }
  });

  test('an autopilot line the table lets through is an install preview once its own parser has read it', () => {
    const vocabulary = ['--repo', '--reason', '--dry-run', '--install', 'install', 'resume', 'uninstall', '--'];
    const other = ['--uninstall', '--resume', '--pause', '--status', '--retry-global'];
    const lines = (n: number): string[][] => n === 0 ? [[]] : lines(n - 1).flatMap(line => [line, ...vocabulary.filter(w => !line.includes(w)).map(w => [...line, w])]);
    let approved = 0;
    for (const args of lines(5)) {
      if (!args.includes('--dry-run') || dryRunRefusal('autopilot', args)) continue;
      approved++;
      const read = resolveAutopilotPositionals(repeatDryRun('autopilot', args));
      expect({ args, install: read.includes('--install'), other: read.some(f => other.includes(f)) }).toEqual({ args, install: true, other: false });
      expect(read.some((f, i) => f === '--dry-run' && !['--repo', '--reason'].includes(read[i - 1]!) || f === '--dry-run' && read[i - 1] === '--dry-run')).toBe(true);
    }
    expect(approved).toBeGreaterThan(100);
  });

  test('--dry-run with a value refuses where the command previews, because git reads it as something else', () => {
    for (const line of ['git commit-push -m --dry-run=true -- notes.md', 'git commit-push --dry-run=true -m x', 'embed --stale --dry-run=false', 'sync --dry-run=']) {
      expect(refused(line)?.suggestion).toBe('Write --dry-run on its own.');
    }
    expect(refused('skillpack reference ask-user --apply-clean-hunks --dry-run=false')?.message).toContain('(--dry-run=false)');
    expect(refused('embed --stale --dry-run=sk-example-secret')?.message).toContain('(--dry-run=…)');
  });

  test('a managed source command still previews with --dry-run after another flag, and not with it as a value', () => {
    const { args } = words('sources ' + repeatDryRun('sources', ['archive', 'notes', '--json', '--dry-run']).join(' '));
    expect(parseSourceLifecycleArgs(args).params.dry_run).toBe(true);
    expect(() => parseSourceLifecycleArgs(['archive', 'notes', '--json', '--json'])).toThrow('Duplicate option --json');
    expect(repeatDryRun('sources', ['add', 'x', '--name', '--dry-run'])).toEqual(['add', 'x', '--name', '--dry-run', '--dry-run']);
  });

  test('the value flags of git and autopilot are the ones their parsers take', () => {
    // test-reads-source-ok[structural]: git.ts exports no parser, and a value flag missing from the list would let a dry run through.
    const git = readFileSync(join(import.meta.dir, '../src/commands/git.ts'), 'utf8');
    const taken = [...git.matchAll(/^    else if \((.*)\) .*take\(/gm)].flatMap(m => [...m[1]!.matchAll(/a === '([^']+)'/g)].map(f => f[1]!));
    expect([...SCANNED_VALUE_FLAGS.git!].sort()).toEqual(taken.sort());
    const autopilot = CLI_FLAG_REGISTRY.autopilot!.filter(f => resolveAutopilotPositionals([f, 'install'])[1] === 'install');
    expect([...SCANNED_VALUE_FLAGS.autopilot!].sort()).toEqual(autopilot.sort());
  });

  describe('zsh hands the comment of a pasted line over as arguments', () => {
    const run = (line: string) => { const argv = line.split(' '); refuseIgnoredDryRun(argv); return argv.join(' '); };

    test('what follows a lone # refuses nothing', () => {
      for (const line of ['auth create ci-example # there is no --dry-run', 'config set k v # --dry-run is refused here', 'bootstrap hooks # a --dry_run typo', 'files clean notes --yes # not -- --dry-run',
        'embed --stale # not --dry-run=true', 'init --pglite --no-embedding # keyless; no server', 'post-upgrade -- x # --dry-run', 'db-repair --yes # without --dry-run it repairs']) {
        expect({ line, refused: refused(line) }).toEqual({ line, refused: null });
        expect(run(line)).toBe(line);
      }
    });

    test('a preview is judged and run without its comment, so a flag named there does not undo it', () => {
      for (const [line, runs] of [['db-repair --dry-run # add --yes to repair', 'db-repair --dry-run'], ['reindex --synopsis --dry-run # then --yes', 'reindex --synopsis --dry-run --dry-run'],
        ['autopilot install --dry-run # pause or --uninstall later', 'autopilot install --dry-run'], ['repair prune-noisy-mentions --dry-run # not with --apply', 'repair prune-noisy-mentions --dry-run'],
        ['git commit-push -m x --dry-run -- a.md # preview', 'git commit-push -m x --dry-run -- a.md']] as const) {
        expect({ line, refused: refused(line) }).toEqual({ line, refused: null });
        expect(run(line)).toBe(runs);
      }
    });

    test('a --dry-run before the # still refuses, and a # that is a flag value is no comment', () => {
      for (const line of ['auth revoke x --dry-run # preview', 'bootstrap uninstall --delete-brain --yes --dry-run # --help', 'db-repair --yes --dry-run # safe', 'auth --dry-run # rescope']) expect(refused(line)?.code).toBe('invalid_params');
      expect(refused('git guard -m # --dry-run')?.code).toBe('invalid_params');
      expect(previewArgs('git', ['commit-push', '--dry-run', '-m', '#', '--', 'a.md'])).toEqual(['commit-push', '--dry-run', '-m', '#', '--', 'a.md']);
    });
  });

  test('--dry-run before the subcommand refuses and says where it goes', () => {
    expect(refused('pages --dry-run purge-deleted')?.suggestion).toBe('Move --dry-run after the subcommand.');
    expect(refused('sources --dry-run remove notes')?.suggestion).toBe('Move --dry-run after the subcommand.');
    expect(refused('auth --dry-run revoke x')?.suggestion).toContain('leave out --dry-run');
    expect(refused('embed --dry-run --stale')).toBeNull();
  });

  /** Every `gbrain … --dry-run` the repository prints or documents still previews, so the table cannot switch off a real preview. */
  test('no documented or printed preview is refused', () => {
    // Commands that do not exist: two plan documents under internal/ name them.
    const planned = ['skillpack install', 'skillpack uninstall', 'facts fence'];
    const root = join(import.meta.dir, '..');
    const listed = spawnSync('git', ['grep', '-hI', '-e', '--dry-run', '--', 'docs', 'skills', 'src', 'scripts', 'plugins', 'recipes', 'internal', '*.md', ':!CHANGELOG*', ':!changelog.d', ':!behavior-changes.d', ':!*.generated.ts', ':!test'],
      { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    expect(listed.status).toBe(0);
    const commands = new Set<string>();
    for (const line of listed.stdout.split('\n')) {
      for (const m of line.matchAll(/gbrain (?:(?!gbrain )[^`|\n])*?--dry-run/g)) commands.add(m[0].slice('gbrain '.length));
      for (const m of line.matchAll(/\['gbrain',([^\]]*'--dry-run')/g)) commands.add(m[1]!.split(',').map(x => x.trim().replace(/^'|'$/g, '')).filter(Boolean).join(' '));
    }
    const wrong: string[] = [];
    let checked = 0;
    for (const text of commands) {
      const tokens = text.replace(/[[\]()]/g, ' ').trim().split(/\s+/);
      if (!/^[a-z][a-z-]*$/.test(tokens[0] ?? '') || tokens.slice(0, 3).some(t => /[$,:.]|^input/.test(t)) || planned.some(p => text.startsWith(p))) continue;
      const routed = routeCommand(tokens[0]!, tokens.slice(1));
      checked++;
      if (dryRunRefusal(routed.command, routed.subArgs) || dryRunRefusal(routed.command, repeatDryRun(routed.command, routed.subArgs))) wrong.push(text);
    }
    expect(wrong).toEqual(['doctor --dry-run']); // docs/contracts/public-surface.json lists flags, not commands
    expect(checked).toBeGreaterThan(300);
  });

  test('a misspelled flag refuses on every CLI-only command, previews and commands without the flag included', () => {
    for (const line of ['sync --dry_run', 'init --migrate-only --dry_run', 'jobs submit embed --dry_run', 'config unset k --dryrun', 'embed --stale --DRY-RUN', 'auth revoke x -dry-run', 'auth revoke x \u2014dry-run']) {
      const e = refused(line);
      expect(e?.message).toContain('nothing was run');
      expect(e?.suggestion).toContain('--dry-run');
    }
  });

  test('a help word lets no command through, whether or not it knows the flag', () => {
    const open: string[] = [];
    for (const command of Object.keys(CLI_FLAG_REGISTRY).filter(c => c !== 'call')) { // call refuses the flag itself
      for (const tail of [['--help'], ['-h'], ['help'], ['#', '-h']]) {
        const args = ['made-up-subcommand', '--dry-run', ...tail];
        if (!previewsDryRun(command, args) && !dryRunRefusal(command, args)) open.push(`${command} ${args.join(' ')}`);
      }
    }
    expect(open).toEqual([]);
    expect(refused('secrets key export 0000000000000000 --out notes.txt --dry-run -h')?.message).toContain('nothing was run or changed');
    expect(refused('secrets key export -h')).toBeNull();
  });

  test('the shared validator agrees, and the refusal repeats no argument', () => {
    expect(validateCommandFlags('auth', ['revoke', 'ci-example', '--dry-run'])).toBe('--dry-run');
    expect(validateCommandFlags('auth', ['rescope', '--client', 'x', '--dry-run'])).toBeNull();
    const e = dryRunRefusal('config', ['set', 'openai_api_key', 'sk-example-secret', '--dry-run'])!;
    expect(`${e.message} ${e.suggestion}`).not.toContain('sk-example-secret');
  });
});

describe('the reported commands change nothing', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-dry-run-policy-')));
  const brain = join(home, '.gbrain');
  const repo = join(home, 'repo');
  const cli = (...args: string[]) => runCli(args, { home, cwd: home, timeoutMs: 120_000 });
  const tokens = async () => (await cli('auth', 'list')).stdout;
  const refuses = async (...args: string[]) => {
    const r = await cli(...args);
    expect({ args, exit: r.exitCode, said: /, so nothing was run or changed/.test(r.stderr) }).toEqual({ args, exit: 2, said: true });
  };

  beforeAll(async () => {
    expect((await cli('init', '--pglite', '--non-interactive', '--no-embedding')).exitCode).toBe(0);
    expect((await cli('auth', 'create', 'ci-example')).exitCode).toBe(0);
    expect((await cli('config', 'set', 'together_api_key', 'made-up-value')).exitCode).toBe(0);
    mkdirSync(repo);
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect((await cli('sources', 'add', 'notes', '--path', repo, '--force')).exitCode).toBe(0);
  }, 180_000);
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  test('auth revoke and auth create leave the tokens as they were', async () => {
    const before = await tokens();
    expect(before).toContain('ci-example');
    expect(before).not.toContain('REVOKED');
    await refuses('auth', 'revoke', 'ci-example', '--dry-run');
    await refuses('auth', 'create', 'second-example', '--dry-run');
    expect(await tokens()).toBe(before);
  }, 180_000);

  test('auth run directly refuses too', async () => {
    const before = await tokens();
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined };
    const r = spawnSync(process.execPath, ['--no-env-file', join(import.meta.dir, '..', 'src', 'commands', 'auth.ts'), 'revoke', 'ci-example', '--dry-run'], { env, encoding: 'utf8', timeout: 120_000 });
    expect({ status: r.status, said: r.stderr.includes('nothing was run or changed') }).toEqual({ status: 2, said: true });
    expect(await tokens()).toBe(before);
  }, 180_000);

  test('config, hooks, the autopilot pause and the brain folder are untouched', async () => {
    const config = readFileSync(join(brain, 'config.json'), 'utf8');
    expect(config).toContain('together_api_key');
    const files = readdirSync(brain).sort();
    await refuses('config', 'unset', 'together_api_key', '--dry-run');
    await refuses('frontmatter', 'install-hook', '--source', 'notes', '--dry-run');
    await refuses('autopilot', 'pause', '--dry-run');
    await refuses('bootstrap', 'uninstall', '--home', brain, '--delete-brain', '--yes', '--dry-run');
    expect(readFileSync(join(brain, 'config.json'), 'utf8')).toBe(config);
    expect(readdirSync(brain).sort()).toEqual(files);
    expect(existsSync(join(repo, '.githooks'))).toBe(false);
  }, 180_000);

  test('--dry-run after a -- deletes nothing, and as a missing commit message commits nothing', async () => {
    const pointer = join(repo, 'example.redirect');
    writeFileSync(pointer, 'moved_to: example\n');
    await refuses('files', 'clean', repo, '--yes', '--', '--dry-run');
    expect(existsSync(pointer)).toBe(true);
    const r = await cli('git', 'commit-push', '--path', repo, '-m', '--dry-run', '--', 'example.redirect');
    expect({ exit: r.exitCode, preview: /dry.run/i.test(r.stdout + r.stderr) }).toEqual({ exit: 0, preview: true });
    expect(spawnSync('git', ['-C', repo, 'rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' }).status).not.toBe(0);
    for (const tail of [['-m', '--help'], ['#', '-m', '--help']]) { // --help is a commit message here, so help prints nothing and git runs
      const helped = await cli('git', 'commit-push', '--path', repo, 'example.redirect', '-m', '--dry-run', ...tail);
      expect({ tail, exit: helped.exitCode, preview: /dry.run/i.test(helped.stdout + helped.stderr) }).toEqual({ tail, exit: 0, preview: true });
      expect(spawnSync('git', ['-C', repo, 'rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' }).status).not.toBe(0);
    }
    const guard = await cli('git', '-m', '--dry-run', '--path', 'guard', 'commit-push', '--install');
    expect({ exit: guard.exitCode, said: guard.stderr.includes('belong to gbrain git guard') }).toEqual({ exit: 1, said: true });
    const takes = await cli('takes', 'extract', '--from-pages', '--dry-run');
    expect(takes.stderr).toContain('takes-bootstrap is opt-in'); // past the usage check, which reads the second word by position
    rmSync(pointer);
  }, 180_000);

  test('a --help in the line lets no command without a preview run', async () => {
    const vault = credentialPath('chatgpt', home);
    mkdirSync(dirname(vault), { recursive: true });
    writeFileSync(vault, '{}');
    for (const tail of [['--dry-run', '--help'], ['--dry-run', '#', '--help'], ['--help', '--dry-run']]) await refuses('connectors', 'logout', 'chatgpt', ...tail);
    const out = join(home, 'notes.txt');
    writeFileSync(out, 'kept');
    await refuses('secrets', 'key', 'export', '0000000000000000', '--out', out, '--passphrase-stdin', '--dry-run', '-h');
    expect(readFileSync(out, 'utf8')).toBe('kept');
    rmSync(out);
    await refuses('connectors', 'auth', 'chatgpt', '--token', '--help', '--force', '--dry-run');
    await refuses('auth', 'revoke', 'ci-example', '--dry-run', '--help');
    expect(await tokens()).not.toContain('REVOKED');
    expect((await cli('embed', '--stale', '--dry-run', '--help')).stdout).toMatch(/usage/i);
    expect(readFileSync(vault, 'utf8')).toBe('{}');
    rmSync(vault);
  }, 180_000);

  test('a comment after # stops no real command and turns no preview into one', async () => {
    const created = await cli('auth', 'create', 'comment-example', '#', 'this', 'has', 'no', '--dry-run');
    expect({ exit: created.exitCode, listed: (await tokens()).includes('comment-example') }).toEqual({ exit: 0, listed: true });
    await refuses('auth', 'revoke', 'comment-example', '--dry-run', '#', 'see', '--help', 'first');
    const pointer = join(repo, 'comment.redirect');
    writeFileSync(pointer, 'moved_to: example\n');
    expect((await cli('files', 'clean', repo, '--dry-run', '#', 'then', '--yes')).exitCode).toBe(0);
    expect(existsSync(pointer)).toBe(true);
    rmSync(pointer);
    expect(await tokens()).not.toContain('REVOKED');
  }, 180_000);

  test('the refusal comes before any database is opened, and is one JSON document under --json', async () => {
    const r = await runCli(['auth', 'revoke', 'ci-example', '--dry-run', '--json'], { home: join(home, 'empty'), cwd: home, env: { GBRAIN_DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/none' } });
    expect(r.exitCode).toBe(2);
    expect(JSON.parse(r.stdout).code).toBe('invalid_params');
    expect(existsSync(join(home, 'empty', '.gbrain'))).toBe(false);
  }, 60_000);
});

describe('sources restore on a brain without managed writes', () => {
  let home: string;
  let engine: PGLiteEngine;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-dry-run-restore-'));
    engine = new PGLiteEngine();
    await withEnv({ GBRAIN_HOME: home, GBRAIN_PGLITE_SNAPSHOT: undefined }, async () => {
      await engine.connect({});
      await engine.initSchema();
    });
  }, 180_000);
  afterAll(async () => {
    await engine.disconnect();
    rmSync(home, { recursive: true, force: true });
  });

  test('refuses --dry-run and the source stays archived', async () => {
    await engine.executeRaw("INSERT INTO sources (id, name, config, archived, archived_at, archive_expires_at) VALUES ('old', 'old', '{}'::jsonb, true, now(), now() + interval '71 hours')");
    await withEnv({ GBRAIN_HOME: home }, async () => {
      await expect(runSources(engine, ['restore', 'old', '--dry-run'])).rejects.toThrow('nothing was restored');
    });
    expect(await engine.executeRaw<{ archived: boolean }>("SELECT archived FROM sources WHERE id = 'old'")).toEqual([{ archived: true }]);
  }, 60_000);
});
