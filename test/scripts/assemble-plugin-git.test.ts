/**
 * GBRA-2357: Codex updates its gbrain plugin from a git repository served as plain files.
 *
 * 1. Protects: what scripts/assemble-plugin-git.sh commits to `codex-plugin-git` is a repository real git can list and
 *    clone from a server that only hands out files, small, with the plugin tree and its executable bits, and it still
 *    serves the previous release to a client that read the old commit id from a cache.
 * 2. Fails when: a clone, an update of an existing clone, or a clone of the old commit id fails; or the script moves the
 *    dist's own branch or index, which the release pushes as `codex-plugin`.
 * 3. Real seams: the script, real git, and an HTTP server without any git support.
 */
import { afterAll, expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve(import.meta.dir, '..', '..', 'scripts', 'assemble-plugin-git.sh');
const root = mkdtempSync(join(tmpdir(), 'gbrain-plugin-git-'));
const site = join(root, 'site');
let oldRefs: string | null = null;
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch: async (req) => {
    const path = new URL(req.url).pathname;
    if (oldRefs !== null && path === '/gbrain.git/info/refs') return new Response(oldRefs);
    const file = Bun.file(join(site, path));
    return (await file.exists()) ? new Response(file) : new Response('404: Not Found', { status: 404 });
  },
});
const url = `http://127.0.0.1:${server.port}/gbrain.git`;
afterAll(() => { server.stop(true); rmSync(root, { recursive: true, force: true }); });

async function run(cmd: string[]): Promise<string> {
  const p = Bun.spawn(cmd, { cwd: root, stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect(code, `${cmd.join(' ')}\n${err}`).toBe(0);
  return out.trim();
}

/** Assemble one release, then serve the branch the way raw.githubusercontent.com does. */
async function release(version: string, published?: string): Promise<string> {
  const dist = join(root, `dist-${version}`);
  mkdirSync(join(dist, '.agents'), { recursive: true });
  writeFileSync(join(dist, 'plugin.json'), JSON.stringify({ version }));
  writeFileSync(join(dist, '.agents', 'gbrain-launcher'), '#!/bin/sh\n');
  chmodSync(join(dist, '.agents', 'gbrain-launcher'), 0o755);
  await run(['bash', SCRIPT, dist, `gbrain v${version}`, ...(published ? [published] : [])]);
  const branches = await run(['git', '-C', dist, 'for-each-ref', '--format=%(refname)', 'refs/heads']);
  expect(branches).toBe('refs/heads/codex-plugin-git');
  expect(existsSync(join(dist, '.git', 'index'))).toBe(false);
  const next = join(root, `site-${version}`);
  await run(['git', 'clone', '-q', '-b', 'codex-plugin-git', dist, next]);
  rmSync(site, { recursive: true, force: true });
  cpSync(next, site, { recursive: true });
  return dist;
}
const versionIn = (dir: string) => JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8')).version;

test('real git clones and updates the plugin from plain files, across a release', async () => {
  const dist = await release('1.0.0', 'http://127.0.0.1:1/absent.git');
  const v1 = readFileSync(join(site, 'gbrain.git', 'info', 'refs'), 'utf8');
  expect(await run(['git', 'ls-remote', url, 'codex-plugin'])).toBe(v1.trim());
  await run(['git', 'clone', '-q', url, 'v1']);
  expect(versionIn(join(root, 'v1'))).toBe('1.0.0');
  expect(statSync(join(root, 'v1', '.agents', 'gbrain-launcher')).mode & 0o111).not.toBe(0);
  expect(await run(['git', '-C', 'v1', 'rev-parse', '--abbrev-ref', 'HEAD'])).toBe('codex-plugin');

  await run(['git', '-C', dist, 'add', '-A']);
  await run(['git', '-C', dist, 'commit', '-q', '-m', 'the release step commits codex-plugin itself']);
  expect(await run(['git', '-C', dist, 'ls-tree', '-r', '--name-only', 'codex-plugin'])).toBe('.agents/gbrain-launcher\nplugin.json');

  await release('1.1.0', url);
  expect(readFileSync(join(site, 'gbrain.git', 'info', 'refs'), 'utf8')).not.toBe(v1);
  await run(['git', 'clone', '-q', '--reference', 'v1', '--dissociate', url, 'v2']);
  expect(versionIn(join(root, 'v2'))).toBe('1.1.0');

  oldRefs = v1;
  await run(['git', 'clone', '-q', url, 'cached']);
  expect(versionIn(join(root, 'cached'))).toBe('1.0.0');
}, 60_000);
