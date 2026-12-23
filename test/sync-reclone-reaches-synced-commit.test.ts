/**
 * `gbrain sources add --url` keeps a --depth=1 clone. When that folder is lost, the next sync (or `sources restore`)
 * re-clones it. The re-clone must reach the commit the brain last synced, or the sync has nothing to diff from and keeps the
 * page of every note deleted or renamed upstream since then.
 *
 * The upstream is a local repository; a git wrapper on PATH maps the source's https URL to it, so nothing uses the network.
 * PGLite, and Postgres when DATABASE_URL is set.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addSource, recloneIfMissing } from '../src/core/sources-ops.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const REMOTE = 'https://git.example.invalid/acme-example/notes.git';
const REAL_GIT = Bun.which('git')!;
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const git = (cwd: string, ...a: string[]) => execFileSync(REAL_GIT, ['-C', cwd, ...a], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const note = (i: number) => `---\ntitle: Note ${i}\ntype: note\n---\nNote ${i} of acme-example. ${'Some text. '.repeat(30)}\n`;
function commitAll(repo: string, message: string) {
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', message);
}

/** A `git` that reaches REMOTE at the local upstream. While `offline` exists, it refuses to fetch history. */
function gitWrapper(dir: string, upstream: string): string {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/usr/bin/env bash
args=(); clone=0; pre=()
for a in "$@"; do
  case "$a" in
    '${REMOTE}') args+=('file://${upstream}') ;;
    protocol.file.allow=never) args+=(protocol.file.allow=always) ;;
    clone) clone=1; args+=("$a") ;;
    fetch) pre=(-c 'url.file://${upstream}.insteadOf=${REMOTE}'); args+=("$a") ;;
    --unshallow) [ -e '${dir}/offline' ] && { echo 'fatal: the remote end hung up unexpectedly' >&2; exit 128; }; args+=("$a") ;;
    *) args+=("$a") ;;
  esac
done
'${REAL_GIT}' "\${pre[@]}" "\${args[@]}" || exit $?
if [ "$clone" = 1 ]; then exec '${REAL_GIT}' -C "\${@: -1}" remote set-url origin '${REMOTE}'; fi
`);
  chmodSync(join(bin, 'git'), 0o755);
  return bin;
}

interface Lab { engine: BrainEngine; clone: string; dir: string; upstream: string; sync: () => Promise<{ status: string }>; live: () => Promise<Map<string, number>> }
/** Six notes synced from the clone; then `upstream` runs, the clone folder is lost, and `body` runs. */
async function lostClone(backend: string, change: (upstream: string) => void, body: (lab: Lab, before: Map<string, number>) => Promise<void>) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-reclone-')));
  dirs.push(dir);
  const upstream = join(dir, 'upstream'), home = join(dir, 'home');
  mkdirSync(join(upstream, 'notes'), { recursive: true });
  mkdirSync(home);
  git(upstream, 'init', '-q', '-b', 'main');
  for (let i = 0; i < 6; i++) { writeFileSync(join(upstream, 'notes', `n${i}.md`), note(i)); commitAll(upstream, `note ${i}`); }
  await withEnv({ GBRAIN_HOME: home, PATH: `${gitWrapper(dir, upstream)}:${process.env.PATH ?? ''}` }, async () => {
    let engine: BrainEngine, close: () => Promise<unknown>;
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({}); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    try {
      const source = await addSource(engine, { id: 'acme-example', remoteUrl: REMOTE });
      const lab: Lab = {
        engine, dir, upstream, clone: source.local_path!,
        sync: () => performSync(engine, { sourceId: 'acme-example', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 }) as never,
        live: async () => new Map((await engine.executeRaw<{ slug: string; id: number }>(
          `SELECT slug, id FROM pages WHERE source_id = 'acme-example' AND deleted_at IS NULL ORDER BY slug`)).map(r => [r.slug, Number(r.id)])),
      };
      await lab.sync();
      const before = await lab.live();
      expect(before.size).toBe(6);
      change(upstream);
      renameSync(lab.clone, `${lab.clone}.lost`);
      await body(lab, before);
    } finally { await close(); }
  });
}
/** Upstream deletes n1 and renames n2 with a one-line edit. */
function deleteAndRename(upstream: string) {
  const at = (n: string) => join(upstream, 'notes', n);
  rmSync(at('n1.md'));
  renameSync(at('n2.md'), at('n2-renamed.md'));
  writeFileSync(at('n2-renamed.md'), readFileSync(at('n2-renamed.md'), 'utf8') + 'One more line.\n');
  commitAll(upstream, 'delete n1, rename n2');
}
const AFTER = ['notes/n0', 'notes/n2-renamed', 'notes/n3', 'notes/n4', 'notes/n5'];

describe.each(['pglite', ...(process.env.DATABASE_URL ? ['postgres'] : [])])('%s: a lost clone of a --url source', backend => {
  test('re-cloned by the next sync: upstream deletions and renames apply', async () => {
    await lostClone(backend, deleteAndRename, async ({ sync, live }, before) => {
      await sync();
      const after = await live();
      expect([...after.keys()]).toEqual(AFTER);
      expect(after.get('notes/n2-renamed')).toBe(before.get('notes/n2')!); // the same page: its links and takes stay with it
    });
  }, 120_000);

  test('re-cloned by `sources restore`, then synced: the same', async () => {
    await lostClone(backend, deleteAndRename, async ({ engine, sync, live }, before) => {
      expect(await recloneIfMissing(engine, 'acme-example')).toBe(true);
      await sync();
      const after = await live();
      expect([...after.keys()]).toEqual(AFTER);
      expect(after.get('notes/n2-renamed')).toBe(before.get('notes/n2')!);
    });
  }, 120_000);

  test('control: with nothing new upstream the re-clone stays at one commit', async () => {
    await lostClone(backend, () => {}, async ({ clone, sync, live }, before) => {
      expect((await sync()).status).toBe('up_to_date');
      expect(git(clone, 'rev-list', '--count', 'HEAD')).toBe('1');
      expect([...await live()]).toEqual([...before]);
    });
  }, 120_000);

  test('control: when the history cannot be fetched, the sync still brings the new text', async () => {
    await lostClone(backend, deleteAndRename, async ({ dir, sync, live }) => {
      writeFileSync(join(dir, 'offline'), '');
      await sync();
      expect([...(await live()).keys()]).toContain('notes/n2-renamed');
    });
  }, 120_000);
});
