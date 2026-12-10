/**
 * GST-6193 / #11393 & #11396:
 *  - #11393: engine shadow seed --skip-disk-check skips the temporary
 *    .seed-plan-* store open and opens the destination store first.
 *  - #11396: engine shadow status suggests gbrain engine shadow seed --reseed --yes
 *    for an interrupted retirement marker instead of an unusable plain seed.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { runEngineShadow } from '../src/commands/engine-shadow.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { writeSeedIncomplete, writeSeedProgress, SEED_PROGRESS_VERSION } from '../src/shadow/seed-progress.ts';
import { shadowBrainKey, shadowDirFor } from '../src/shadow/state.ts';
import { withEnv } from './helpers/with-env.ts';

describe('#11393 --skip-disk-check skips planning store open', () => {
  test.each([false, true])('first store open matches skipDiskCheck=%s', async (skip) => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-wave7-seed-skip-'));
    try {
      await withEnv({ GBRAIN_HOME: root }, async () => {
        const opened: string[] = [];
        await runEngineShadow(
          ['seed', ...(skip ? ['--skip-disk-check'] : []), '--json'],
          {
            config: () => ({ engine: 'pglite', database_path: join(root, 'corpus') }),
            openPrimary: async () =>
              ({ kind: 'pglite', capabilities: new Set(), disconnect: async () => {} }) as unknown as BrainEngine,
            loadAddon: async () => ({ ok: true, addon: {} as never }),
            openStore: async (_addon: unknown, path: string) => {
              opened.push(path);
              throw Object.assign(new Error('store busy'), { code: 'rust_store_locked' });
            },
            out: () => {},
            err: () => {},
          } as never,
        ).catch(() => undefined);

        expect(opened).toHaveLength(1);
        const parent = basename(dirname(opened[0]!));
        if (skip) {
          expect(parent.startsWith('.seed-plan-')).toBe(false);
          expect(basename(opened[0]!)).toBe('store');
        } else {
          expect(parent.startsWith('.seed-plan-')).toBe(true);
        }
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('#11396 shadow status next command after interrupted retirement', () => {
  test('advises confirmed --reseed --yes for interrupted retirement and matches seed refusal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-wave7-shadow-status-'));
    try {
      await withEnv({ GBRAIN_HOME: root }, async () => {
        const cfg = { engine: 'pglite' as const, database_path: join(root, 'corpus') };
        const dir = shadowDirFor(shadowBrainKey(cfg)!);
        mkdirSync(join(dir, 'store'), { recursive: true });
        writeSeedIncomplete(dir, {
          version: 1,
          seed_id: 'reseed',
          started_at: '2026-12-01T00:00:00.000Z',
          retiring: '2026-12-01T000000Z',
        });

        const statusLines: string[] = [];
        const statusCode = await runEngineShadow(['status'], {
          config: () => cfg,
          out: (l) => statusLines.push(l),
          err: () => {},
        });
        expect(statusCode).toBe(0);
        expect(statusLines.join('\n')).toContain('next: gbrain engine shadow seed --reseed --yes');

        // Confirm plain seed refuses with reseed_interrupted and gives the matching recovery command.
        const seedOut: string[] = [];
        const seedCode = await runEngineShadow(['seed', '--json'], {
          config: () => cfg,
          out: (l) => seedOut.push(l),
          err: () => {},
        });
        expect(seedCode).toBe(1);
        const refusal = JSON.parse(seedOut.join('\n')) as { ok: boolean; error: { code: string; reason: string; suggestion: string } };
        expect(refusal.ok).toBe(false);
        expect(refusal.error.code).toBe('seed_refused');
        expect(refusal.error.reason).toBe('reseed_interrupted');
        expect(refusal.error.suggestion).toContain('gbrain engine shadow seed --reseed --yes');
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('keeps plain seed suggestion for a resumable partial seed and non-retiring orphaned marker', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-wave7-shadow-partial-'));
    try {
      await withEnv({ GBRAIN_HOME: root }, async () => {
        const cfg1 = { engine: 'pglite' as const, database_path: join(root, 'corpus-orphaned') };
        const dir1 = shadowDirFor(shadowBrainKey(cfg1)!);
        mkdirSync(join(dir1, 'store'), { recursive: true });
        writeSeedIncomplete(dir1, {
          version: 1,
          seed_id: 'seed-regular',
          started_at: '2026-12-01T00:00:00.000Z',
        });

        const out1: string[] = [];
        expect(await runEngineShadow(['status'], { config: () => cfg1, out: (l) => out1.push(l), err: () => {} })).toBe(0);
        expect(out1.join('\n')).toContain('next: gbrain engine shadow seed');
        expect(out1.join('\n')).not.toContain('--reseed --yes');

        const cfg2 = { engine: 'pglite' as const, database_path: join(root, 'corpus-resumable') };
        const key2 = shadowBrainKey(cfg2)!;
        const dir2 = shadowDirFor(key2);
        mkdirSync(join(dir2, 'store'), { recursive: true });
        writeSeedProgress(dir2, {
          version: SEED_PROGRESS_VERSION,
          seed_id: 'seed-partial-1',
          started_at: '2026-12-01T00:00:00.000Z',
          primary_engine: 'pglite',
          fingerprint_context: 'native-v1',
          binding: {
            store: { dev: '1', ino: '2' },
            primary: { brain: key2, system_identifier: null, database_oid: null },
            compat: 'compat-1',
          },
          relations: {
            pages: { state: 'copying', upper: null, cursor: null, rows_read: 5, imported: 5, skipped: 0, dropped: 0, calls: 1, unmapped_columns: [] },
          },
          values: {},
          deferred: {},
          uncertain: [],
          intent: null,
          counts: {},
          copy: { pieces: 1, longest_piece_ms: 10, runs: [] },
          updated_at: '2026-12-01T00:01:00.000Z',
        });

        const out2: string[] = [];
        expect(await runEngineShadow(['status'], { config: () => cfg2, out: (l) => out2.push(l), err: () => {} })).toBe(0);
        expect(out2.join('\n')).toContain('next: gbrain engine shadow seed');
        expect(out2.join('\n')).not.toContain('--reseed');

        // Stale seed-progress.json left beside an interrupted retirement must still advise --reseed --yes.
        writeSeedIncomplete(dir2, {
          version: 1,
          seed_id: 'seed-retiring-2',
          started_at: '2026-12-01T00:05:00.000Z',
          retiring: 'retired-seed-2',
        });
        const out3: string[] = [];
        expect(await runEngineShadow(['status'], { config: () => cfg2, out: (l) => out3.push(l), err: () => {} })).toBe(0);
        expect(out3.join('\n')).toContain('next: gbrain engine shadow seed --reseed --yes');
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
