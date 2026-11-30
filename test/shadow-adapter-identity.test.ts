/**
 * The shadow adapter version is computed from one SHA-256 per adapter file (src/shadow/adapter-digests.generated.ts,
 * written by scripts/build-adapter-digests.ts) and the shadow rule tags (src/shadow/adapter-identity.ts), not typed by hand.
 *
 * Authoring gate:
 * 1. Contract: any change to an adapter file or a rule tag opens a new evidence epoch; two branches that change different
 *    adapter files or rule areas merge with no conflict; an epoch file from a build with a hand-numbered or broken adapter
 *    field loads and re-epochs through the normal path; a shadow on the last hand-numbered build keeps its epoch.
 * 2. Regressions caught: a new store-members file left out of the digest list (its changes would not move the epoch), a
 *    stale digest file, a rule tag that does not reach the epoch, a shared line that makes parallel branches conflict, a
 *    reader that throws on an old manifest.
 * 3. Existing coverage: test/shadow-evidence.test.ts pinned a hand-typed number to a digest; that pin is what this replaces.
 * 4. Seams: computeAdapterVersion takes file digests, tags and the legacy pin as arguments; collectAdapterDigests takes a
 *    repository root. No production caller needs more.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { policyHash, READINESS_POLICY } from '../src/core/engine-swap/policy.ts';
import { ADAPTER_DIGESTS_PATH, collectAdapterDigests, renderAdapterDigests } from '../scripts/build-adapter-digests.ts';
import { ADAPTER_FILE_DIGESTS } from '../src/shadow/adapter-digests.generated.ts';
import { adapterFilePaths, adapterSourcesOnDisk, collectAdapterDigests as collectDigestsIn, RUST_ENGINE_DIR } from '../src/shadow/adapter-files.ts';
import { adapterSourceDigest, computeAdapterVersion, LEGACY_ADAPTER_VERSION, ruleTagsDigest, runtimeAdapterDigests, shadowAdapterVersion } from '../src/shadow/adapter-identity.ts';
import { adapterIdentity, capabilitySetHash, ensureEpoch, epochPath, readEpoch, readEpochState, type EpochInputs } from '../src/shadow/evidence-epoch.ts';
import { runShadowChild } from '../src/shadow/child.ts';
import { SHADOW_RULE_TAGS } from '../src/shadow/rule-tags.ts';
import { writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'gbrain-shadow-adapter-identity-')); dirs.push(d); return d; };

const REPO = join(import.meta.dir, '..');
const ADAPTER_ROOT = join(REPO, 'src', 'core', 'rust-engine');
const STARTED = Date.parse('2026-11-24T00:00:00.000Z');
const inputs = (adapter: string): EpochInputs => ({
  seed_id: 'seed-1', rust_addon_sha256: 'a'.repeat(64), comparator_version: 1, adapter_version: adapter,
  capability_set_hash: capabilitySetHash(['pages', 'search']), readiness_policy_hash: policyHash(READINESS_POLICY),
});
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const FAKE_SOURCES: ReadonlyArray<readonly [string, string]> = [['members.ts', sha('export const a = 1;\n')], ['store-members/pages.ts', sha('export const b = 2;\n')]];
// The six areas the last hand-numbered build had, spelled out: a later area must not change what the legacy check compares against.
const BASE_TAGS = Object.fromEntries(['reads', 'search', 'write_compare', 'follower', 'seed_reconcile', 'privacy'].map((k) => [k, 'base']));

describe('the generated adapter digests', () => {
  test('list every adapter file on disk, with the SHA-256 of its exact bytes, and nothing else', () => {
    const onDisk = [...readdirSync(join(ADAPTER_ROOT, 'store-members')).filter((n) => n.endsWith('.ts') && !n.startsWith('.')).map((n) => `store-members/${n}`), 'store-codec.ts', 'members.ts', 'chunk-input.ts', 'store-errors.ts', 'store.ts', ...readdirSync(join(ADAPTER_ROOT, 'members')).filter((n) => n.endsWith('.ts') && !n.startsWith('.')).map((n) => `members/${n}`)].sort();
    expect(ADAPTER_FILE_DIGESTS.map(([path]) => path)).toEqual(onDisk);
    // test-reads-source-ok[raw-bytes]: the adapter's source bytes are the identity under test; each digest must be that file's
    for (const [path, digest] of ADAPTER_FILE_DIGESTS) expect(digest).toBe(createHash('sha256').update(readFileSync(join(ADAPTER_ROOT, path), 'utf8').replace(/\r\n/g, '\n')).digest('hex'));
    expect(ADAPTER_FILE_DIGESTS).toEqual(collectAdapterDigests());
  });

  test('the committed file is exactly what the generator writes (run bun scripts/build-adapter-digests.ts if not)', () => {
    // test-reads-source-ok[generated-artifact]: freshness check of a generated file against its generator
    expect(readFileSync(ADAPTER_DIGESTS_PATH, 'utf8').replace(/\r\n/g, '\n')).toBe(renderAdapterDigests(collectAdapterDigests()));
  });

  test('the chunk-input, store-error and member capability mappings are part of the adapter', () => {
    const paths = ADAPTER_FILE_DIGESTS.map(([path]) => path);
    expect(paths.includes('chunk-input.ts') && paths.includes('store-errors.ts') && paths.includes('members/access.ts')).toBe(true);
  });

  test('store.ts (the follower and reconcile calls into the addon) is part of the adapter', () => {
    expect(ADAPTER_FILE_DIGESTS.some(([path]) => path === 'store.ts')).toBe(true);
  });

  test('a file name with a quote or a backslash still renders a table that loads', async () => {
    const odd: Array<[string, string]> = [["store-members/it's \"odd\"\\x.ts", 'a'.repeat(64)], ['members.ts', 'b'.repeat(64)]];
    const dir = tmp();
    const file = join(dir, 'digests.generated.ts');
    writeFileSync(file, renderAdapterDigests(odd));
    const loaded = (await import(file)) as { ADAPTER_FILE_DIGESTS: ReadonlyArray<readonly [string, string]> };
    expect(loaded.ADAPTER_FILE_DIGESTS).toEqual(odd);
  });

  test('a store-members file missing from the digest list changes the adapter digest', () => {
    const dropped = ADAPTER_FILE_DIGESTS.filter(([path]) => path !== 'store-members/pages.ts');
    expect(dropped.length).toBe(ADAPTER_FILE_DIGESTS.length - 1);
    expect(adapterSourceDigest(dropped)).not.toBe(adapterSourceDigest());
  });
});

describe('the computed adapter version', () => {
  test('one changed byte in an adapter file gives a new version and opens a new epoch', () => {
    const before = computeAdapterVersion(FAKE_SOURCES, BASE_TAGS);
    const after = computeAdapterVersion([FAKE_SOURCES[0], ['store-members/pages.ts', sha('export const b = 3;\n')]], BASE_TAGS);
    expect(before).toMatch(/^-[0-9a-f]{16}\.rules-[0-9a-f]{8}$/);
    expect(after).not.toBe(before);
    const dir = tmp();
    const first = ensureEpoch(dir, inputs(adapterIdentity(1, '3', before)), STARTED);
    expect(ensureEpoch(dir, inputs(adapterIdentity(1, '3', before)), STARTED + 1).epoch_id).toBe(first.epoch_id);
    const second = ensureEpoch(dir, inputs(adapterIdentity(1, '3', after)), STARTED + 2);
    expect(second.epoch_id).not.toBe(first.epoch_id);
    expect(second.inputs.adapter_version).toBe(`adapter${after}.abi1.catalog3`);
  });

  test('a changed rule tag, with the same adapter source, gives a new version and opens a new epoch', () => {
    const before = computeAdapterVersion(FAKE_SOURCES, BASE_TAGS);
    const after = computeAdapterVersion(FAKE_SOURCES, { ...BASE_TAGS, write_compare: 'write-order-check' });
    expect(after.slice(0, 17)).toBe(before.slice(0, 17)); // same source digest
    expect(after).not.toBe(before);
    const dir = tmp();
    const first = ensureEpoch(dir, inputs(adapterIdentity(1, '3', before)), STARTED);
    expect(ensureEpoch(dir, inputs(adapterIdentity(1, '3', after)), STARTED + 1).epoch_id).not.toBe(first.epoch_id);
  });

  test('the version does not depend on the order the sources are listed in', () => {
    expect(computeAdapterVersion([...FAKE_SOURCES].reverse(), BASE_TAGS)).toBe(computeAdapterVersion(FAKE_SOURCES, BASE_TAGS));
  });

  test('this build computes its version from the generated file digests and the rule tags', () => {
    expect(shadowAdapterVersion()).toBe(computeAdapterVersion(ADAPTER_FILE_DIGESTS, SHADOW_RULE_TAGS));
    expect(adapterIdentity(1, '3')).toBe(`adapter${shadowAdapterVersion()}.abi1.catalog3`);
  });
});

describe('the run-time hash of a source checkout', () => {
  test('equals the generated table on the same tree, and is what this process uses', () => {
    expect(adapterSourcesOnDisk()).toBe(true);
    const t0 = performance.now();
    const fromDisk = runtimeAdapterDigests();
    const ms = performance.now() - t0;
    expect(fromDisk).toEqual(ADAPTER_FILE_DIGESTS);
    expect(shadowAdapterVersion()).toBe(computeAdapterVersion(fromDisk, SHADOW_RULE_TAGS));
    // Paid once per process, on the first shadow identity read. Logged so the cost is visible in test output.
    console.log(`run-time adapter hash: ${fromDisk.length} files in ${ms.toFixed(1)} ms`);
  });

  test('a source checkout hashes its files at run time, so an edit with a stale table still moves the version', () => {
    const root = tmp();
    for (const rel of ['src/shadow/adapter-identity.ts', 'src/shadow/adapter-files.ts', 'src/shadow/adapter-digests.generated.ts', 'src/shadow/rule-tags.ts', 'src/core/rust-engine']) {
      cpSync(join(REPO, rel), join(root, rel), { recursive: true });
    }
    const version = (): string => {
      const r = spawnSync(process.execPath, ['-e', "import { shadowAdapterVersion } from './src/shadow/adapter-identity.ts'; process.stdout.write(shadowAdapterVersion());"], { cwd: root, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout;
    };
    const before = version();
    const store = join(root, 'src/core/rust-engine/store.ts');
    // test-reads-source-ok[raw-bytes]: the test appends a line to a copy of the real source file and asserts the version moves; it asserts behavior, not spelling.
    writeFileSync(store, `${readFileSync(store, 'utf8')}\n// follower change, table not regenerated\n`);
    expect(version()).not.toBe(before);
  }, 60_000);
});

describe('a shadow from the last hand-numbered build', () => {
  test('the real adapter 47 build (store.ts included) still maps to 47, so this change opens no new evidence epoch', () => {
    // A fixed snapshot of master's adapter files when SHADOW_ADAPTER_VERSION was 47 (see the fixture's note); it never changes.
    const fixture = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 'shadow-adapter-legacy-47.json'), 'utf8')) as { version: number; digests: Array<[string, string]> };
    expect(fixture.version).toBe(47);
    expect(fixture.digests.some(([path]) => path === 'store.ts')).toBe(true);
    expect(computeAdapterVersion(fixture.digests, BASE_TAGS)).toBe('47');
    expect(adapterIdentity(1, '3', computeAdapterVersion(fixture.digests, BASE_TAGS))).toBe('adapter47.abi1.catalog3');
  });


  test('keeps its epoch while the adapter source and rule tags are that build\'s, and re-epochs on the first change', () => {
    const legacy = { version: 9, sourceDigest: adapterSourceDigest(FAKE_SOURCES), ruleTagsDigest: ruleTagsDigest(BASE_TAGS) };
    expect(computeAdapterVersion(FAKE_SOURCES, BASE_TAGS, legacy)).toBe('9');
    const dir = tmp();
    // The epoch a build with the hand-typed number wrote.
    const old = ensureEpoch(dir, inputs('adapter9.abi1.catalog3'), STARTED);
    expect(ensureEpoch(dir, inputs(adapterIdentity(1, '3', computeAdapterVersion(FAKE_SOURCES, BASE_TAGS, legacy))), STARTED + 1).epoch_id).toBe(old.epoch_id);
    const tagged = computeAdapterVersion(FAKE_SOURCES, { ...BASE_TAGS, follower: 'follower-coverage' }, legacy);
    expect(tagged).toMatch(/^-[0-9a-f]{16}\.rules-[0-9a-f]{8}$/);
    expect(ensureEpoch(dir, inputs(adapterIdentity(1, '3', tagged)), STARTED + 2).epoch_id).not.toBe(old.epoch_id);
    const edited = computeAdapterVersion([FAKE_SOURCES[0], ['store-members/pages.ts', sha('export const b = 4;\n')]], BASE_TAGS, legacy);
    expect(edited).toMatch(/^-[0-9a-f]{16}\.rules-[0-9a-f]{8}$/);
  });

  test('a removed or renamed rule area is a change, not a kept epoch', () => {
    const legacy = { version: 9, sourceDigest: adapterSourceDigest(FAKE_SOURCES), ruleTagsDigest: ruleTagsDigest(BASE_TAGS) };
    const { privacy: _dropped, ...withoutPrivacy } = BASE_TAGS;
    const renamed = { ...withoutPrivacy, privacy_rules: 'base' };
    for (const tags of [withoutPrivacy, renamed, { ...BASE_TAGS, extra_area: 'base' }]) {
      expect(computeAdapterVersion(FAKE_SOURCES, tags, legacy)).toMatch(/^-[0-9a-f]{16}\.rules-[0-9a-f]{8}$/);
    }
  });

  test('the committed rule tags are still the tags the legacy build had', () => {
    expect(ruleTagsDigest(BASE_TAGS)).toBe(LEGACY_ADAPTER_VERSION.ruleTagsDigest);
  });

  test('the legacy pin is a full SHA-256 and a whole number', () => {
    expect(LEGACY_ADAPTER_VERSION.sourceDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(Number.isInteger(LEGACY_ADAPTER_VERSION.version)).toBe(true);
  });
});

describe('an epoch file written by an older build', () => {
  const computed = (): string => adapterIdentity(1, '3', computeAdapterVersion(FAKE_SOURCES, BASE_TAGS));
  const writeManifest = (dir: string, adapter: unknown, drop = false): void => {
    const manifest = { version: 1, epoch_id: 'e'.repeat(16), started_at: new Date(STARTED).toISOString(), inputs: { ...inputs('x'), adapter_version: adapter } as Record<string, unknown> };
    if (drop) delete manifest.inputs.adapter_version;
    mkdirSync(dirname(epochPath(dir)), { recursive: true });
    writeFileSync(epochPath(dir), JSON.stringify(manifest));
  };

  const cases: Array<[string, unknown, boolean]> = [
    ['a hand-numbered adapter (adapter47...)', 'adapter47.abi1.catalog3', false],
    ['a bare number', 47, false],
    ['null', null, false],
    ['an object', { v: 47 }, false],
    ['an empty string', '', false],
    ['a missing field', undefined, true],
  ];
  for (const [name, adapter, drop] of cases) {
    test(`with ${name} loads without error and opens a new epoch through the normal path`, () => {
      const dir = tmp();
      writeManifest(dir, adapter, drop);
      expect(readEpochState(dir).kind).toBe('epoch');
      const next = ensureEpoch(dir, inputs(computed()), STARTED + 1);
      expect(next.epoch_id).not.toBe('e'.repeat(16));
      expect(next.inputs.adapter_version).toBe(computed());
      expect(readEpoch(dir)!.epoch_id).toBe(next.epoch_id);
      // The old manifest is kept in the history, as on any other change of input.
      const history = readFileSync(join(dirname(epochPath(dir)), 'epochs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(history.map((m) => m.epoch_id)).toEqual(['e'.repeat(16)]);
    });
  }

  test('with an unreadable manifest opens a new epoch without throwing', () => {
    const dir = tmp();
    mkdirSync(dirname(epochPath(dir)), { recursive: true });
    writeFileSync(epochPath(dir), '{"version":1,"inputs":');
    expect(readEpochState(dir).kind).toBe('unreadable');
    expect(ensureEpoch(dir, inputs(computed()), STARTED + 1).inputs.adapter_version).toBe(computed());
  });
});

describe('parallel branches', () => {
  const git = (cwd: string, ...args: string[]): string => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  /** A repository holding a copy of the shadow identity modules, the digest generator and the adapter files, at their real paths. */
  const repo = (): string => {
    const root = tmp();
    for (const rel of ['src/shadow/adapter-identity.ts', 'src/shadow/adapter-files.ts', 'src/shadow/adapter-digests.generated.ts', 'src/shadow/rule-tags.ts', 'scripts/build-adapter-digests.ts', 'src/core/rust-engine/members.ts', 'src/core/rust-engine/store-codec.ts', 'src/core/rust-engine/chunk-input.ts', 'src/core/rust-engine/store-errors.ts', 'src/core/rust-engine/store.ts', 'src/core/rust-engine/members', 'src/core/rust-engine/store-members']) {
      cpSync(join(REPO, rel), join(root, rel), { recursive: true });
    }
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'base');
    return root;
  };
  const edit = (root: string, rel: string, from: string, to: string): void => {
    const p = join(root, rel);
    const text = readFileSync(p, 'utf8');
    expect(text.includes(from)).toBe(true);
    writeFileSync(p, text.replace(from, to));
  };
  const regenerate = (root: string, check = false): number => {
    const r = spawnSync(process.execPath, ['scripts/build-adapter-digests.ts', ...(check ? ['--check'] : [])], { cwd: root, encoding: 'utf8' });
    return r.status ?? -1;
  };
  const branch = (root: string, name: string, change: () => void): void => {
    git(root, 'checkout', '-q', '-b', name, 'main');
    change();
    git(root, 'commit', '-q', '-am', name);
  };
  const versionAt = (root: string, ref: string): string => {
    git(root, 'checkout', '-q', ref);
    const r = spawnSync(process.execPath, ['-e', "import { shadowAdapterVersion } from './src/shadow/adapter-identity.ts'; process.stdout.write(shadowAdapterVersion());"], { cwd: root, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout;
  };
  const mergeClean = (root: string, a: string, b: string): void => {
    git(root, 'checkout', '-q', a);
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'merge', '--no-ff', '--no-edit', '-q', b], { cwd: root, encoding: 'utf8' });
    expect({ status: r.status, conflicts: git(root, 'diff', '--name-only', '--diff-filter=U') }).toEqual({ status: 0, conflicts: '' });
  };

  test('two branches that edit different adapter files merge with no conflict, and the merge gets its own version', () => {
    const root = repo();
    // page-ops.ts and pages.ts are neighbours in the digest list: the hardest case for a clean merge of that file.
    branch(root, 'a', () => { edit(root, 'src/core/rust-engine/store-members/page-ops.ts', '\n', '\n// change a\n'); expect(regenerate(root)).toBe(0); });
    branch(root, 'b', () => { edit(root, 'src/core/rust-engine/store-members/pages.ts', '\n', '\n// change b\n'); expect(regenerate(root)).toBe(0); });
    const parents = ['main', 'a', 'b'].map((ref) => git(root, 'rev-parse', ref));
    mergeClean(root, 'a', 'b');
    // The merged digest file matches the merged sources with no regeneration.
    expect(regenerate(root, true)).toBe(0);
    const merge = git(root, 'rev-parse', 'HEAD');
    const versions = [...parents, merge].map((sha) => versionAt(root, sha));
    expect(new Set(versions).size).toBe(4);
  }, 60_000);

  test('a CRLF checkout of the adapter files gets the same digests, and the generated file still checks clean', () => {
    const root = repo();
    const toCrlf = (rel: string): void => { const p = join(root, rel); writeFileSync(p, readFileSync(p, 'utf8').replace(/\r?\n/g, '\r\n')); };
    for (const rel of ['src/core/rust-engine/members.ts', 'src/core/rust-engine/chunk-input.ts', 'src/core/rust-engine/members/access.ts', 'src/core/rust-engine/store-members/pages.ts', 'src/shadow/adapter-digests.generated.ts']) toCrlf(rel);
    expect(collectAdapterDigests(root)).toEqual(collectAdapterDigests());
    expect(regenerate(root, true)).toBe(0);
  }, 60_000);

  test('an edit to chunk-input.ts, store-errors.ts or members/access.ts is caught as stale, like any other adapter file', () => {
    for (const rel of ['src/core/rust-engine/chunk-input.ts', 'src/core/rust-engine/store-errors.ts', 'src/core/rust-engine/members/access.ts']) {
      const root = repo();
      expect(regenerate(root, true)).toBe(0);
      edit(root, rel, '\n', '\n// unregenerated change\n');
      expect(regenerate(root, true)).toBe(1);
    }
  }, 60_000);

  test('an adapter edit committed without regenerating the digests is caught', () => {
    const root = repo();
    expect(regenerate(root, true)).toBe(0);
    edit(root, 'src/core/rust-engine/store-codec.ts', '\n', '\n// unregenerated change\n');
    expect(regenerate(root, true)).toBe(1);
  }, 60_000);

  test('two branches that change different rule areas merge with no conflict, for every pair of areas', () => {
    const areas = Object.keys(SHADOW_RULE_TAGS);
    const root = repo();
    const at = (area: string): string => `  ${area}: '${SHADOW_RULE_TAGS[area]}',`;
    for (let i = 0; i < areas.length; i++) {
      for (let j = i + 1; j < areas.length; j++) {
        const [x, y] = [areas[i], areas[j]];
        branch(root, `x-${x}-${y}`, () => edit(root, 'src/shadow/rule-tags.ts', at(x), `  ${x}: 'change-x',`));
        branch(root, `y-${x}-${y}`, () => edit(root, 'src/shadow/rule-tags.ts', at(y), `  ${y}: 'change-y',`));
        mergeClean(root, `x-${x}-${y}`, `y-${x}-${y}`);
        // test-reads-source-ok[structural]: reads the merged copy in a scratch repository, to prove both branches' edits survived the merge
        const merged = readFileSync(join(root, 'src/shadow/rule-tags.ts'), 'utf8');
        expect([merged.includes(`  ${x}: 'change-x',`), merged.includes(`  ${y}: 'change-y',`)]).toEqual([true, true]);
      }
    }
  }, 120_000);
});

// Only the adapter files, by their known names: a working tree may hold an editor's lock or swap entry next to them.
const adapterCopy = (): string => {
  const copy = join(tmp(), 'rust-engine');
  for (const rel of adapterFilePaths(RUST_ENGINE_DIR)) { mkdirSync(dirname(join(copy, rel)), { recursive: true }); cpSync(join(RUST_ENGINE_DIR, rel), join(copy, rel)); }
  return copy;
};
const SEED = { version: 1, seed_id: 'seed-1', started_at: '2026-01-01T00:00:00.000Z', finished_at: '2026-01-01T00:01:00.000Z', unseeded_gap_rows_total: 0, unseeded_gap_rows: {}, relations: {}, digests: true } as unknown as SeedRecord;
const LINK_TARGET = 'export const linked = 1;\n';

describe('what counts as an adapter file, and when the child fixes its version', () => {
  test('an editor lock symlink or a hidden file next to the adapter files is not an adapter file and cannot fail the identity', () => {
    const copy = adapterCopy();
    const expected = adapterFilePaths(copy);
    symlinkSync('someone@host.1234:1700000000', join(copy, 'store-members', '.#pages.ts')); // a dangling lock link, as an editor leaves it
    writeFileSync(join(copy, 'store-members', '.pages.ts.swp.ts'), 'not source\n');
    expect(adapterFilePaths(copy)).toEqual(expected);
    expect(collectDigestsIn(copy).map(([path]) => path)).toEqual(expected);
  });

  test('a visible .ts symlink is an adapter file: its target\'s bytes are hashed, so an edit to the target moves the identity; a dangling or hidden link stays out', () => {
    const copy = adapterCopy();
    expect(computeAdapterVersion(collectDigestsIn(copy))).toBe(computeAdapterVersion(ADAPTER_FILE_DIGESTS)); // no link yet: the same identity as the tree
    const target = join(tmp(), 'outside.ts'); // outside the scanned directories
    writeFileSync(target, LINK_TARGET);
    symlinkSync(target, join(copy, 'store-members', 'zz-linked.ts'));
    symlinkSync(join(tmp(), 'missing.ts'), join(copy, 'store-members', 'zz-dangling.ts'));
    symlinkSync(target, join(copy, 'store-members', '.#hidden.ts'));
    expect(adapterFilePaths(copy)).toContain('store-members/zz-linked.ts');
    expect(adapterFilePaths(copy).filter((p) => p.includes('zz-dangling') || p.includes('hidden'))).toEqual([]);
    const linked = (): string | undefined => Object.fromEntries(collectDigestsIn(copy))['store-members/zz-linked.ts'];
    expect(linked()).toBe(sha(LINK_TARGET));
    const withLink = computeAdapterVersion(collectDigestsIn(copy));
    expect(withLink).not.toBe(computeAdapterVersion(ADAPTER_FILE_DIGESTS));
    writeFileSync(target, 'export const linked = 2;\n');
    expect(linked()).toBe(sha('export const linked = 2;\n'));
    expect(computeAdapterVersion(collectDigestsIn(copy))).not.toBe(withLink);
  });

  test('a child whose adapter version failed to pin at startup names no epoch, and never retries against later bytes', async () => {
    // The first read of the adapter version fails once (a file replaced while the child started); a later read would succeed.
    // The control run has no failure and opens an epoch; the failed run must open none.
    const run = async (readAdapterVersion?: () => string): Promise<boolean> => {
      const dir = tmp();
      writeSeedRecord(dir, SEED);
      const input = new PassThrough();
      const engine = { ownerRole: 'owner', async connect() {}, async disconnect() {} };
      const done = runShadowChild(dir, {
        input, writeControl: () => {}, openEngine: () => engine as never, childId: 'c1', heartbeatMs: 60_000, readAdapterVersion,
        loadAddon: async () => ({ ok: true as const, addon: { target: 'linux-x64-glibc', engineAbi: 1, engineBuild: 'b1', catalogVersion: 3 } as never }),
        addonSha256: () => 'a'.repeat(64), capabilities: () => ['pages'], readinessPolicyHash: () => 'p1',
      });
      input.end();
      await done;
      return existsSync(join(dir, 'evidence', 'epoch.json'));
    };
    expect(await run()).toBe(true);
    let calls = 0;
    expect(await run(() => { calls++; throw new Error('EIO: the file moved'); })).toBe(false);
    expect(calls).toBe(1);
  });

  test('the child fixes this process\'s adapter version when it starts, before a client could take ownership much later', () => {
    // A fresh process: the version is not pinned before the child runs and is pinned while the child is still a client.
    const dir = tmp();
    const script = `
      import { PassThrough } from 'node:stream';
      import { runShadowChild } from './src/shadow/child.ts';
      import { adapterVersionPinned } from './src/shadow/adapter-identity.ts';
      const before = adapterVersionPinned();
      const input = new PassThrough();
      const engine = { ownerRole: 'client', async connect() {}, async disconnect() {} };
      const done = runShadowChild(${JSON.stringify(dir)}, {
        input, writeControl: () => {}, openEngine: () => engine, childId: 'c1', heartbeatMs: 60000,
        loadAddon: async () => ({ ok: true, addon: { target: 'linux-x64-glibc', engineAbi: 1, engineBuild: 'b1', catalogVersion: 3 } }),
        addonSha256: () => 'a'.repeat(64), capabilities: () => [], readinessPolicyHash: () => 'p1',
      });
      for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
      const whileClient = adapterVersionPinned();
      input.end();
      await done;
      process.stdout.write(JSON.stringify({ before, whileClient }));
    `;
    const r = spawnSync(process.execPath, ['-e', script], { cwd: REPO, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
    expect(JSON.parse(r.stdout)).toEqual({ before: false, whileClient: true });
  }, 60_000);
});
