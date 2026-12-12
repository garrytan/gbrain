/**
 * Two `gbrain init --rust` runs racing for one absent store path (src/commands/init-rust.ts).
 *
 * 1. Protects: Rust init requires a new store directory. An init that passed the existence check while the path was
 *    absent, and then opens a store another init created in the meantime, refuses with rust_store_exists and leaves that
 *    store's embedding identity as the other init recorded it.
 * 2. Fails when: init-rust.ts learns freshContentDatabase=false after connect and still calls recordInitEmbedding, which
 *    overwrites the other store's embedding_model and embedding_dimensions.
 * 3. Existing coverage: test/rust-init-embed-upgrade.test.ts covers an init that finds the store before it opens it;
 *    nothing covers a store that appears between the check and the open.
 * 4. Seam: the engineFactory test seam of initRust holds the first init after its existence check; both inits run on
 *    the real Rust engine in their own process and configuration home.
 */
import { test, expect } from 'bun:test';
import { mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';

const child = resolve(import.meta.dir, 'fixtures/init-rust-race-child.ts');
const TARGET = detectAddonTarget();
const addon = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = existsSync(addon);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`Required Rust test addon ${addon} is unavailable`);

const MODEL = 'openai:text-embedding-3-small';

function spawnChild(home: string, args: string[]) {
  const p = Bun.spawn(['bun', '--no-env-file', child, ...args], {
    cwd: home, env: { PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: '', TMPDIR: '/var/tmp', GBRAIN_RUST_ENGINE_ADDON: addon,
      GBRAIN_NO_ONBOARD_NUDGE: '1', GBRAIN_INIT_SKIP_FIRST_RUN: '1' },
    stdout: 'pipe', stderr: 'pipe',
  });
  return Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]).then(([out, err, code]) => ({ out, err, code }));
}

const resultOf = (out: string) => out.split('\n').find(l => l.startsWith('RESULT')) ?? null;
const errorOf = (out: string) => {
  const line = out.split('\n').find(l => l.startsWith('{'));
  if (!line) return null;
  const doc = JSON.parse(line) as { code?: string; error?: { code?: string }; reason?: string };
  return doc.code ?? doc.error?.code ?? null;
};

test.skipIf(!HAVE_ADDON)('an init that finds the store another init created after its existence check refuses and keeps that store\'s embedding identity', async () => {
  const root = mkdtempSync('/var/tmp/gbrain-init-rust-race-');
  try {
    const store = join(root, 'shared.rust');
    const [homeA, homeB, pause] = ['a', 'b', 'pause'].map((name) => { const d = join(root, name); Bun.spawnSync(['mkdir', '-p', d]); return d; });
    const first = spawnChild(homeA, ['init', store, MODEL, '512', pause]);
    const deadline = Date.now() + 60_000;
    while (!existsSync(join(pause, 'paused'))) {
      if (Date.now() > deadline) throw new Error('the first init never reached the engine constructor');
      await Bun.sleep(25);
    }
    expect(existsSync(store)).toBe(false);
    const second = await spawnChild(homeB, ['init', store, MODEL, '1536']);
    expect({ code: second.code, result: resultOf(second.out) }).toEqual({ code: 0, result: 'RESULT initialised' });
    writeFileSync(join(pause, 'go'), '');
    const firstDone = await first;
    const read = await spawnChild(homeB, ['read', store]);
    expect({
      first: { code: firstDone.code, error: errorOf(firstDone.out), result: resultOf(firstDone.out), configSaved: existsSync(join(homeA, '.gbrain/config.json')) },
      identity: resultOf(read.out),
    }).toEqual({
      first: { code: 1, error: 'config_error', result: null, configSaved: false },
      identity: `RESULT ${JSON.stringify({ embedding_model: MODEL, embedding_dimensions: '1536' })}`,
    });
    expect(firstDone.out).toContain('rust_store_exists');
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 180_000);
