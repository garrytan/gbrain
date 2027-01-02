#!/usr/bin/env bun
/**
 * Uses the packed program of the Rust engine as a person would, on the platform it was built for: `bun scripts/release-engine-smoke.ts --file <gbrain-engine-….zst>`.
 * A new brain gets a note, moves over, gets another one, and goes back with both. Nothing here reaches a network, a model or a brain of this machine.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { engineAssetName } from '../src/core/rust-next/program.ts';
import { spawnSync } from '../src/core/spawn.ts';

const root = resolve(import.meta.dir, '..');
const file = process.argv[process.argv.indexOf('--file') + 1]!;
assert.equal(basename(file), engineAssetName(), 'This isn\'t the program for this platform.');
const release = readFileSync(join(root, 'VERSION'), 'utf8').trim();
// macOS gives /var, which is a link, and gbrain refuses links.
const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-engine-smoke-')));
const brain = join(home, 'rust');
// Where gbrain keeps what it fetched, so it fetches nothing.
const program = join(home, '.gbrain/engines', release, 'gbrain-engine');
mkdirSync(join(program, '..'), { recursive: true, mode: 0o700 });
writeFileSync(program, Bun.zstdDecompressSync(readFileSync(file)), { mode: 0o700 });
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, GBRAIN_HOME: home, TMPDIR: home, LANG: 'C.UTF-8', GBRAIN_NO_BANNER: '1', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0' };

function gbrain(args: string[], input?: string): string {
  console.log(`gbrain ${args.join(' ')}`);
  const done = spawnSync(process.execPath, [join(root, 'src/cli.ts'), ...args], { cwd: home, env, input, encoding: 'utf8', timeout: 180_000, killSignal: 'SIGKILL' });
  assert.equal(done.status, 0, `gbrain ${args[0]} ended with ${done.status ?? done.signal}:\n${done.stdout}\n${done.stderr}`);
  return done.stdout;
}
const note = (title: string, text: string) => `---\ntitle: ${title}\ntype: note\n---\n\n${text}\n`;
const finds = (words: string, slug: string) => assert.ok(gbrain(['search', words]).includes(slug), `A search for "${words}" doesn't find ${slug}.`);
const isOn = (engine: string) => assert.ok(gbrain(['doctor']).includes(`Engine: ${engine}`), `gbrain doctor doesn't say that the brain is on ${engine}.`);

try {
  gbrain(['init', '--pglite', '--no-embedding', '--non-interactive']);
  gbrain(['put', 'notes/before'], note('Before', 'The lighthouse at Alder Point has a green lamp.'));
  isOn('pglite');
  gbrain(['engine', 'move', '--to', brain]);
  isOn('rust-next');
  finds('lighthouse lamp', 'notes/before');
  gbrain(['put', 'notes/after'], note('After', 'The ferry to Alder Point leaves at seven.'));
  finds('ferry seven', 'notes/after');
  assert.match(gbrain(['get', 'notes/after']), /leaves at seven/);
  const status = gbrain(['engine', 'status', '--probe']);
  assert.ok(status.includes(program) && status.includes(release), `The engine that answers isn't the one from this release:\n${status}`);
  gbrain(['engine', 'back']);
  isOn('pglite');
  finds('ferry seven', 'notes/after');
  finds('lighthouse lamp', 'notes/before');
  console.log(`${basename(file)} works: made, saved, found, moved over and back.`);
} finally {
  spawnSync(program, ['stop', brain], { stdio: 'ignore' });
  rmSync(home, { recursive: true, force: true });
}
