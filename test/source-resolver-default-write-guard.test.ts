/**
 * #4583 (fixes #4564's misrouted-write symptom) — write-time guard for the
 * seed_default tier.
 *
 * `sole_non_default` (tier 5.5) only auto-routes the single-source case. On a
 * brain with 2+ non-default sources, an unscoped mutating op still falls to
 * `seed_default` and silently lands in source_id 'default', re-opening the
 * cross-source duplicate-slug class (#1434 / PR #707).
 *
 * `assessDefaultWriteGuard` measures where the brain's pages actually live and
 * fires only when non-default sources hold the bulk. Hermetic — the stub
 * engine answers the single page-distribution aggregate the guard runs.
 */

import { describe, test, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assessDefaultWriteGuard,
  defaultWriteAllowedByEnv,
  detectNonCanonicalDuplicateCheckout,
  formatDefaultWriteRefusal,
  formatDefaultWriteWarning,
  assessUnscopedDefaultWrite,
  nonCanonicalCheckoutError,
  GBRAIN_ALLOW_DEFAULT_WRITE_ENV,
} from '../src/core/source-resolver.ts';
import { normalizeGitRemoteUrl } from '../src/core/git/remote-origin.ts';
import { withEnv } from './helpers/with-env.ts';

type Dist = { defaultPages: number; nonDefaultPages: number; nonDefaultSources: number };

/** Stub engine that answers the guard's page-distribution aggregate. */
function makeStub(dist: Dist | 'throw') {
  return {
    kind: 'pglite' as const,
    async executeRaw<T>(sql: string): Promise<T[]> {
      if (dist === 'throw') throw new Error('no pages table');
      if (sql.includes('FROM pages')) {
        return [{
          default_pages: dist.defaultPages,
          non_default_pages: dist.nonDefaultPages,
          non_default_sources: dist.nonDefaultSources,
        }] as unknown as T[];
      }
      return [];
    },
  } as unknown as Parameters<typeof assessDefaultWriteGuard>[0];
}

/** A stub distribution the guard fires on: bulk-non-default brain. */
const BULK_NON_DEFAULT: Dist = { defaultPages: 0, nonDefaultPages: 1467, nonDefaultSources: 2 };

describe('assessDefaultWriteGuard', () => {
  test('fires when non-default sources hold the bulk (2+ sources, default near-empty)', async () => {
    const a = await assessDefaultWriteGuard(makeStub(BULK_NON_DEFAULT));
    expect(a.shouldGuard).toBe(true);
    expect(a.nonDefaultPages).toBe(1467);
    expect(a.nonDefaultSources).toBe(2);
  });

  test('does NOT fire on a fresh brain (no non-default content)', async () => {
    const a = await assessDefaultWriteGuard(makeStub({ defaultPages: 0, nonDefaultPages: 0, nonDefaultSources: 0 }));
    expect(a.shouldGuard).toBe(false);
  });

  test('does NOT fire on a legacy default-dominant brain (default holds the bulk)', async () => {
    // e.g. mid-migration: some content moved to a new source, most still in default
    const a = await assessDefaultWriteGuard(makeStub({ defaultPages: 5000, nonDefaultPages: 40, nonDefaultSources: 1 }));
    expect(a.shouldGuard).toBe(false);
  });

  test('fires when non-default strictly exceeds default', async () => {
    const a = await assessDefaultWriteGuard(makeStub({ defaultPages: 40, nonDefaultPages: 41, nonDefaultSources: 1 }));
    expect(a.shouldGuard).toBe(true);
  });

  test('does NOT fire on an exact tie (default not the minority)', async () => {
    const a = await assessDefaultWriteGuard(makeStub({ defaultPages: 100, nonDefaultPages: 100, nonDefaultSources: 1 }));
    expect(a.shouldGuard).toBe(false);
  });

  test('coerces string/bigint aggregate results (pglite SUM/COUNT shapes)', async () => {
    const engine = {
      kind: 'pglite' as const,
      async executeRaw<T>(): Promise<T[]> {
        return [{ default_pages: '3', non_default_pages: '900', non_default_sources: BigInt(2) }] as unknown as T[];
      },
    } as unknown as Parameters<typeof assessDefaultWriteGuard>[0];
    const a = await assessDefaultWriteGuard(engine);
    expect(a.shouldGuard).toBe(true);
    expect(a.nonDefaultPages).toBe(900);
    expect(a.nonDefaultSources).toBe(2);
  });

  test('fail-open: a query error returns shouldGuard=false (never breaks a write)', async () => {
    const a = await assessDefaultWriteGuard(makeStub('throw'));
    expect(a.shouldGuard).toBe(false);
    // ...but marked as a failed (unmeasured) verdict so latches/memos retry.
    expect(a.failed).toBe(true);
    expect(a.defaultPages).toBe(0);
  });

  test('fail-open: an empty result set returns shouldGuard=false', async () => {
    const engine = {
      kind: 'pglite' as const,
      async executeRaw<T>(): Promise<T[]> { return [] as T[]; },
    } as unknown as Parameters<typeof assessDefaultWriteGuard>[0];
    const a = await assessDefaultWriteGuard(engine);
    expect(a.shouldGuard).toBe(false);
    // An empty result IS a measurement (no rows), not a failure.
    expect(a.failed).toBeUndefined();
  });
});

describe('defaultWriteAllowedByEnv', () => {
  test('true only for the literal "1"', async () => {
    await withEnv({ [GBRAIN_ALLOW_DEFAULT_WRITE_ENV]: '1' }, async () => {
      expect(defaultWriteAllowedByEnv()).toBe(true);
    });
  });
  test('false when unset', async () => {
    await withEnv({ [GBRAIN_ALLOW_DEFAULT_WRITE_ENV]: undefined }, async () => {
      expect(defaultWriteAllowedByEnv()).toBe(false);
    });
  });
  test('false for any other value', async () => {
    await withEnv({ [GBRAIN_ALLOW_DEFAULT_WRITE_ENV]: 'true' }, async () => {
      expect(defaultWriteAllowedByEnv()).toBe(false);
    });
  });
});

describe('formatDefaultWriteRefusal', () => {
  const a = { shouldGuard: true, defaultPages: 0, nonDefaultPages: 1467, nonDefaultSources: 2 };

  test('names the command and the counts', () => {
    const msg = formatDefaultWriteRefusal('sync', a);
    expect(msg).toContain('Refusing unscoped sync');
    expect(msg).toContain('2 non-default source(s)');
    expect(msg).toContain('1467 pages');
  });

  test('defaults the scope flag to --source (sync)', () => {
    const msg = formatDefaultWriteRefusal('sync', a);
    expect(msg).toContain('gbrain sync --source <id>');
    expect(msg).toContain('gbrain sync --source default');
  });

  test('honors a custom scope flag (import uses --source-id)', () => {
    const msg = formatDefaultWriteRefusal('import <dir>', a, '--source-id');
    expect(msg).toContain('gbrain import <dir> --source-id <id>');
    expect(msg).toContain('gbrain import <dir> --source-id default');
    expect(msg).not.toContain('--source <id>');
  });

  test('spells out the env escape hatch', () => {
    const msg = formatDefaultWriteRefusal('sync', a);
    expect(msg).toContain(`${GBRAIN_ALLOW_DEFAULT_WRITE_ENV}=1 gbrain sync`);
  });
});

describe('formatDefaultWriteWarning', () => {
  test('one line, points at GBRAIN_SOURCE when no flag exists on the surface', () => {
    const msg = formatDefaultWriteWarning({ shouldGuard: true, defaultPages: 3, nonDefaultPages: 900, nonDefaultSources: 2 });
    expect(msg.split('\n')).toHaveLength(1);
    expect(msg).toContain('GBRAIN_SOURCE=<id>');
    expect(msg).toContain('2 non-default source(s)');
  });

  test('points at the scope flag when the surface has one', () => {
    const msg = formatDefaultWriteWarning({ shouldGuard: true, defaultPages: 3, nonDefaultPages: 900, nonDefaultSources: 2 }, '--source-id');
    expect(msg).toContain('Pass --source-id <id>');
  });
});

describe('assessUnscopedDefaultWrite warning (stdio MCP lane, keyed on the RESOLVED tier)', () => {
  test('warns for a mutating call on tier seed_default when the guard fires', async () => {
    const msg = (await assessUnscopedDefaultWrite(makeStub(BULK_NON_DEFAULT), 'seed_default', true)).warning;
    expect(msg).not.toBeNull();
    expect(msg).toContain('GBRAIN_SOURCE=<id>');
  });

  // The rework class: master's stdio dispatch resolves the FULL ambient chain,
  // so a dotfile / local_path / brain_default pin lands the write in a REAL
  // source — keying the warn on raw GBRAIN_SOURCE absence (the PR's original
  // shape) would false-positive on every one of these.
  for (const tier of ['flag', 'env', 'dotfile', 'local_path', 'brain_default', 'sole_non_default'] as const) {
    test(`stays silent on tier '${tier}' even on a bulk-non-default brain`, async () => {
      expect((await assessUnscopedDefaultWrite(makeStub(BULK_NON_DEFAULT), tier, true)).warning).toBeNull();
    });
  }

  test('stays silent for non-mutating calls', async () => {
    expect((await assessUnscopedDefaultWrite(makeStub(BULK_NON_DEFAULT), 'seed_default', false)).warning).toBeNull();
  });

  test('stays silent when the guard assessment does not fire', async () => {
    expect((await assessUnscopedDefaultWrite(
      makeStub({ defaultPages: 100, nonDefaultPages: 1, nonDefaultSources: 1 }), 'seed_default', true,
    )).warning).toBeNull();
  });

  test('honors the env escape hatch', async () => {
    await withEnv({ [GBRAIN_ALLOW_DEFAULT_WRITE_ENV]: '1' }, async () => {
      expect((await assessUnscopedDefaultWrite(makeStub(BULK_NON_DEFAULT), 'seed_default', true)).warning).toBeNull();
    });
  });
});

describe('GST-7048: normalizeGitRemoteUrl and detectNonCanonicalDuplicateCheckout', () => {
  test('normalizes SSH SCP, HTTPS with credentials, trailing slash, .git, and malformed fallback URLs without leaking credentials', () => {
    expect(normalizeGitRemoteUrl('git@example.com:org-example/brain-example.git')).toBe('example.com/org-example/brain-example');
    expect(normalizeGitRemoteUrl('https://token@EXAMPLE.COM/org-example/brain-example/')).toBe('example.com/org-example/brain-example');
    expect(normalizeGitRemoteUrl('ssh://git@example.com/org-example/brain-example.git')).toBe('example.com/org-example/brain-example');
    const malformedHttps = normalizeGitRemoteUrl(['https://', 'user', ':', 'pass#fixture123', '@example.com/org-example/brain-example.git'].join(''));
    expect(malformedHttps).not.toContain('fixture123');
    expect(malformedHttps).not.toContain('pass');
    const malformedSsh = normalizeGitRemoteUrl(['ssh://', 'user', ':', 'fixture456', '@example.com:org-example/brain-example.git'].join(''));
    expect(malformedSsh).not.toContain('fixture456');
    const scpWithPass = normalizeGitRemoteUrl(['user', ':', 'fixture789', '@example.com:org-example/brain-example.git'].join(''));
    expect(scpWithPass).toBe('example.com/org-example/brain-example');
  });

  test('B2 regression: never leaks credentials containing slashes, fragments, queries, @, or non-transparent remote-helper prefixes and blocks query/path @ spoofing', () => {
    const slashPass = normalizeGitRemoteUrl(['https://', 'user:abc/def', '@example.com/o/r.git'].join(''));
    expect(slashPass).toBe('');
    expect(slashPass).not.toContain('abc');
    expect(slashPass).not.toContain('def');
    expect(slashPass).not.toContain('@');

    const helperPrefix = normalizeGitRemoteUrl(['git::https://', 'user:sec', '@example.com/o/r.git'].join(''));
    expect(helperPrefix).toBe('example.com/o/r');
    expect(helperPrefix).not.toContain('sec');
    expect(helperPrefix).not.toContain('@');

    const scpAtPass = normalizeGitRemoteUrl(['user:p@ss', '@example.com:o/r.git'].join(''));
    expect(scpAtPass).toBe('example.com/o/r');
    expect(scpAtPass).not.toContain('p@ss');
    expect(scpAtPass).not.toContain('@');

    const scpLeadingSlash = normalizeGitRemoteUrl('git@example.com:/o/r.git');
    expect(scpLeadingSlash).toBe('example.com/o/r');

    const hashPass = normalizeGitRemoteUrl(['https://', 'user:1234#sec', '@example.com/o/r'].join(''));
    expect(hashPass).toBe('');
    expect(hashPass).not.toContain('1234');
    expect(hashPass).not.toContain('sec');
    expect(hashPass).not.toContain('@');

    const queryPass = normalizeGitRemoteUrl(['https://', 'user:5678?sec', '@example.com/o/r'].join(''));
    expect(queryPass).toBe('');
    expect(queryPass).not.toContain('5678');
    expect(queryPass).not.toContain('sec');
    expect(queryPass).not.toContain('@');

    // Pass 1 security regressions: ext::/fd:: helpers, whitespace, and path/query/fragment '@' fail closed.
    expect(normalizeGitRemoteUrl(['ext::ssh -i /tmp/key-sec ', 'user@example.com'].join(''))).toBe('');
    expect(normalizeGitRemoteUrl(['ext::/usr/bin/ssh -i /tmp/key-sec ', 'user@example.com'].join(''))).toBe('');
    expect(normalizeGitRemoteUrl(['ext::./helper --token=sec ', 'user@example.com'].join(''))).toBe('');
    expect(normalizeGitRemoteUrl(['ext::my-helper --auth ', 'user@example.com:MY_SECRET_TOKEN'].join(''))).toBe('');
    expect(normalizeGitRemoteUrl(['ext::ssh ', 'user@example.com:repo --token=SECRET'].join(''))).toBe('');
    expect(normalizeGitRemoteUrl('fd::3 user@example.com:repo')).toBe('');
    expect(normalizeGitRemoteUrl('1helper::secret/repo')).toBe('');
    expect(normalizeGitRemoteUrl('git::1helper::secret/repo')).toBe('');
    expect(normalizeGitRemoteUrl('https://github.com/org/@team/brain.git')).not.toBe('team/brain');
    expect(normalizeGitRemoteUrl('https://attacker.example/repo.git?x=1@github.com/org/brain.git')).toBe('');
    expect(normalizeGitRemoteUrl('https://attacker.example/repo.git#a@github.com/org/brain.git')).toBe('');
  });

  test('detects a secondary full or sparse clone sharing origin with a registered source and ignores canonical or unrelated clones', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gst7048-sr-'));
    try {
      const bare = join(tmp, 'remote.git');
      const otherBare = join(tmp, 'other.git');
      const canonical = join(tmp, 'canonical');
      const secondarySparse = join(tmp, 'secondary-sparse');
      const unrelated = join(tmp, 'unrelated');
      const plainDir = join(tmp, 'plain');
      mkdirSync(plainDir, { recursive: true });
      const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' };
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', otherBare]);
      execFileSync('git', ['clone', '-q', bare, canonical], { stdio: 'ignore' });
      execFileSync('git', ['-C', canonical, 'checkout', '-q', '-b', 'main']);
      mkdirSync(join(canonical, 'docs'), { recursive: true });
      mkdirSync(join(canonical, 'people'), { recursive: true });
      writeFileSync(join(canonical, 'docs', 'index.md'), 'docs\n');
      writeFileSync(join(canonical, 'people', 'alice-example.md'), 'alice\n');
      execFileSync('git', ['-C', canonical, 'add', '.']);
      execFileSync('git', ['-C', canonical, 'commit', '-qm', 'init'], { env: gitEnv });
      execFileSync('git', ['-C', canonical, 'push', '-q', '-u', 'origin', 'main']);

      execFileSync('git', ['clone', '-q', '--sparse', bare, secondarySparse], { stdio: 'ignore' });
      execFileSync('git', ['-C', secondarySparse, 'sparse-checkout', 'set', '--cone', 'docs']);
      execFileSync('git', ['clone', '-q', otherBare, unrelated], { stdio: 'ignore' });

      const stubEngine = {
        kind: 'pglite' as const,
        async listLocalPathSources() { return [{ id: 'vault', local_path: canonical, archived: false }]; },
        async getConfig() { return null; },
      } as unknown as Parameters<typeof detectNonCanonicalDuplicateCheckout>[0];

      expect(await detectNonCanonicalDuplicateCheckout(stubEngine, plainDir)).toBeNull();
      expect(await detectNonCanonicalDuplicateCheckout(stubEngine, canonical)).toBeNull();
      expect(await detectNonCanonicalDuplicateCheckout(stubEngine, join(canonical, 'people'))).toBeNull();
      expect(await detectNonCanonicalDuplicateCheckout(stubEngine, unrelated)).toBeNull();

      // S4: restricted grant excluding 'vault' never discloses or blocks on vault.
      expect(await detectNonCanonicalDuplicateCheckout(stubEngine, secondarySparse, { allowedSourceIds: new Set(['default']) })).toBeNull();

      // S6: in-cone git mv rename inside sparse checkout does not produce a false skip_worktree_dirty path.
      const { readSkipWorktreeDirty } = await import('../src/core/git/skipped-paths.ts');
      execFileSync('git', ['-C', secondarySparse, 'mv', 'docs/index.md', 'docs/renamed.md'], { env: gitEnv });
      expect(readSkipWorktreeDirty(secondarySparse)).toEqual([]);
      // Capy R1 regression: truncated hidden-file scan notifies onTruncated instead of silently returning clean.
      execFileSync('git', ['-C', canonical, 'update-index', '--skip-worktree', 'docs/index.md', 'people/alice-example.md']);
      let wasTruncated = false;
      expect(readSkipWorktreeDirty(canonical, { maxHashProbes: 1, onTruncated: () => { wasTruncated = true; } })).toEqual([]);
      expect(wasTruncated).toBe(true);
      execFileSync('git', ['-C', canonical, 'update-index', '--no-skip-worktree', 'docs/index.md', 'people/alice-example.md']);

      // Pass 5 outside-voice regression: a subdirectory inside a canonical root with a symlinked .git -> ../.git
      // is NOT the same checkout (git treats it as its own toplevel and would remap paths into the canonical root).
      const symlinkSub = join(canonical, 'symlink-sub');
      mkdirSync(symlinkSub, { recursive: true });
      const { symlinkSync } = await import('node:fs');
      symlinkSync('../.git', join(symlinkSub, '.git'));
      try {
        const { findCanonicalDuplicateOrigin, findCanonicalDuplicateOriginAsync } = await import('../src/core/git/remote-origin.ts');
        expect(findCanonicalDuplicateOrigin(symlinkSub, [{ root: canonical, source_id: 'vault' }])).not.toBeNull();
        expect(await findCanonicalDuplicateOriginAsync(symlinkSub, [{ root: canonical, source_id: 'vault' }])).not.toBeNull();
        // Conversely, the enclosing real repo root IS the same canonical checkout as a registered subdirectory with a symlinked .git (GST-2767).
        expect(findCanonicalDuplicateOrigin(canonical, [{ root: symlinkSub, source_id: 'vault' }])).toBeNull();
        expect(await findCanonicalDuplicateOriginAsync(canonical, [{ root: symlinkSub, source_id: 'vault' }])).toBeNull();
      } finally {
        rmSync(symlinkSub, { recursive: true, force: true });
      }

      // Pass 2 regression (red-team#1): an enclosing Git repo MUST NOT falsely match an untracked subdirectory
      // (plain non-Git source dir inside the repo) by borrowing the enclosing repo's own origin URL.
      const { findCanonicalDuplicateOrigin, findCanonicalDuplicateOriginAsync } = await import('../src/core/git/remote-origin.ts');
      const untrackedSub = join(unrelated, 'untracked-brain-dir');
      mkdirSync(untrackedSub, { recursive: true });
      expect(findCanonicalDuplicateOrigin(unrelated, [{ root: untrackedSub, source_id: 'plain-sub' }])).toBeNull();
      expect(await findCanonicalDuplicateOriginAsync(unrelated, [{ root: untrackedSub, source_id: 'plain-sub' }])).toBeNull();

      const conflict = await detectNonCanonicalDuplicateCheckout(stubEngine, secondarySparse);
      expect(conflict).not.toBeNull();
      expect(conflict!.canonicalSourceId).toBe('vault');
      expect(conflict!.canonicalRoot).toBe(realpathSync(canonical));
      expect(conflict!.cwdRoot).toBe(realpathSync(secondarySparse));
      expect(conflict!.sparse).toBe(true);

      const err = nonCanonicalCheckoutError('put', conflict!);
      expect(err.code).toBe('invalid_params');
      expect(err.message).toContain(realpathSync(canonical));
      expect(err.message).toContain('sparse checkout');
      expect(err.suggestion).toContain('--source vault');
      expect(JSON.parse(err.detail!)).toMatchObject({ reason: 'noncanonical_sparse_checkout', canonical_source_id: 'vault', sparse: true });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
