/**
 * Shadow mode never wraps a brain whose Rust store is the authoritative one.
 *
 * Protects: on a brain configured for the Rust engine, `shadowStateFor` answers null even when a shadow state file under that
 * brain's key says enabled (so the engine factory never wraps the Rust brain in a shadow), and `gbrain engine shadow start`
 * (--plan, --yes, plain) and `gbrain engine shadow seed` (text and --json) refuse with a typed `authoritative_store` code, a
 * Fix: line and a non-zero exit, and write nothing under the shadow root.
 * Regression it catches: brainIdentity learning the `rust` engine (so a Rust brain has a shadow key) while the shadow callers
 * kept treating every keyed brain as a primary to copy, which attached a shadow to the one authoritative copy of the data.
 * Not covered elsewhere: test/shadow-reseed.test.ts covers the reseed's refusal of the same brain; start, seed and the factory check had none.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runEngineShadow, type EngineShadowDeps } from '../src/commands/engine-shadow.ts';
import { SHADOW_STATE_VERSION, shadowBrainKey, shadowDirFor, shadowRoot, shadowStateFor, writeShadowState } from '../src/shadow/state.ts';
import { withEnv } from './helpers/with-env.ts';

const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });

const state = (primary: string) => ({
  version: SHADOW_STATE_VERSION, enabled: true, started_at: '2026-11-01T00:06:00.000Z', stopped_at: null, sample_rate: 0.3, write_sample_rate: 0.02, queue_bound: 64,
  plan_hash: 'x', brain: 'b', primary_engine: primary,
}) as never;

async function inHome(fn: (home: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-shadow-rust-'));
  homes.push(home);
  await withEnv({ GBRAIN_HOME: home, GBRAIN_SHADOW_CHILD: undefined, GBRAIN_SHADOW_SEED_BUDGET_MINUTES: undefined }, () => fn(home));
}

function runner(home: string, engine: 'rust' | 'pglite') {
  const out: string[] = [];
  const err: string[] = [];
  const config = { engine, database_path: join(home, engine === 'rust' ? 'brain.rust' : 'brain.pglite') } as const;
  if (engine === 'rust') mkdirSync(config.database_path, { recursive: true });
  const deps: EngineShadowDeps = {
    config: () => config, brainId: () => 'host', out: l => out.push(l), err: l => err.push(l), now: () => new Date('2026-11-29T10:20:30.000Z'),
    loadAddon: async () => ({ ok: true as const, addon: {} as never }),
    openPrimary: async () => { throw new Error('the refusal must come before the brain is opened'); },
  };
  return { out, err, config, run: (args: string[]) => runEngineShadow(args, deps) };
}

describe('shadow mode and a Rust brain', () => {
  test('shadowStateFor returns null for a Rust brain even when its shadow state says enabled', async () => {
    await inHome(async home => {
      const { config } = runner(home, 'rust');
      const key = shadowBrainKey(config)!;
      expect(key.startsWith('rust-')).toBe(true);
      writeShadowState(shadowDirFor(key), state('rust'));
      expect(shadowStateFor(config)).toBeNull();
    });
  });

  test('shadowStateFor still answers for a PGLite brain with the same state (the control)', async () => {
    await inHome(async home => {
      const { config } = runner(home, 'pglite');
      writeShadowState(shadowDirFor(shadowBrainKey(config)!), state('pglite'));
      expect(shadowStateFor(config)?.state.enabled).toBe(true);
    });
  });

  for (const args of [['start', '--plan'], ['start'], ['start', '--yes', '--expect', 'abcdef0123456789']]) {
    test(`gbrain engine shadow ${args.join(' ')} refuses a Rust brain with a typed error and a fix, and writes nothing`, async () => {
      await inHome(async home => {
        const r = runner(home, 'rust');
        const code = await r.run(args);
        const text = r.err.join('\n');
        expect(code, text).toBe(1);
        expect(text).toContain('authoritative_store');
        expect(text).toMatch(/Rust store is the real brain/);
        expect(text).toMatch(/nothing was changed/i);
        expect(text).toMatch(/^Fix: /m);
        expect(r.out.join('\n')).not.toContain('plan_hash');
        expect(existsSync(shadowRoot())).toBe(false);
      });
    });
  }

  test('the same start --plan on a PGLite brain is not refused for that reason (the control)', async () => {
    await inHome(async home => {
      const r = runner(home, 'pglite');
      await r.run(['start', '--plan']).catch(() => 0);
      expect(r.err.join('\n')).not.toContain('authoritative_store');
    });
  });

  test('gbrain engine shadow seed refuses a Rust brain with a typed error and a fix, and writes nothing', async () => {
    await inHome(async home => {
      const r = runner(home, 'rust');
      const code = await r.run(['seed']);
      const text = r.err.join('\n');
      expect(code, text).toBe(1);
      expect(text).toContain('authoritative_store');
      expect(text).toMatch(/^Fix: /m);
      expect(existsSync(shadowRoot())).toBe(false);
    });
  });

  test('seed --json prints one seed_refused envelope with reason authoritative_store', async () => {
    await inHome(async home => {
      const r = runner(home, 'rust');
      const code = await r.run(['seed', '--json']);
      expect(code, r.err.join('\n')).toBe(1);
      const doc = JSON.parse(r.out.join('\n'));
      expect(doc.ok).toBe(false);
      expect(doc.error.code).toBe('seed_refused');
      expect(doc.error.reason).toBe('authoritative_store');
      expect(doc.error.suggestion).toBeTruthy();
      expect(existsSync(shadowRoot())).toBe(false);
    });
  });

  test('seed --reseed on a Rust brain is refused the same way', async () => {
    await inHome(async home => {
      const r = runner(home, 'rust');
      const code = await r.run(['seed', '--reseed']);
      expect(code, r.err.join('\n')).toBe(1);
      expect(r.err.join('\n')).toContain('authoritative_store');
      expect(existsSync(shadowRoot())).toBe(false);
    });
  });
});
