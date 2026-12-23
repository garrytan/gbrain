/**
 * Contract pin between .github/workflows/release.yml and
 * src/core/binary-self-update.ts (#3521).
 *
 * Binary installs download upgrade assets from the release `latest-stable` names, by the exact
 * names expectedAssetName() returns. If the workflow's build matrix or the
 * release `files:` list drifts from those names, self-update silently degrades
 * to notify-only (`no_asset`) for everyone — this test is the guard.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { load } from 'js-yaml';
import { EXPECTED_BUILDER_IDS, expectedArchiveName, expectedAssetName } from '../src/core/binary-self-update.ts';
import { RELEASE_ADDON_TARGETS, RUST_ADDON_MANIFEST_ASSET, rustAddonAssetName } from '../src/core/rust-engine/addon-manifest.ts';

const ROOT = join(import.meta.dir, '..');
const WORKFLOW = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');

/** Every platform/arch the self-updater can request an asset for. */
const EXPECTED_ASSETS = (
  [
    ['darwin', 'arm64'],
    ['linux', 'x64'],
  ] as const
).map(([p, a]) => expectedAssetName(p, a) as string);

/** The compressed archive of each binary, which the installer and the self-updater download first. */
const EXPECTED_ARCHIVES = (
  [
    ['darwin', 'arm64'],
    ['linux', 'x64'],
  ] as const
).map(([p, a]) => expectedArchiveName(p, a) as string);

/** The Rust engine addon files `gbrain engine install rust` downloads from a release (addon-install.ts). */
const RUST_ADDON_ASSETS = [...RELEASE_ADDON_TARGETS.map(rustAddonAssetName), RUST_ADDON_MANIFEST_ASSET];

describe('release.yml ↔ binary-self-update asset contract', () => {
  test('release compiler is covered by the required native runtime matrix', () => {
    const build = WORKFLOW.slice(WORKFLOW.indexOf('  build:'), WORKFLOW.indexOf('  release:'));
    const compiler = build.match(/bun-version:\s*(\S+)/)?.[1];
    expect(compiler).toBe('1.4.4');
    const native = readFileSync(join(ROOT, '.github/workflows/native-locks.yml'), 'utf8');
    const matrices = [...native.matchAll(/bun:\s*\[([^\]]+)\]/g)];
    expect(matrices).toHaveLength(2);
    for (const matrix of matrices) {
      expect(matrix[1]).toContain(`'${compiler}'`);
    }
    expect(native).toContain('scripts/native/cli-persistence-smoke.ts');
    expect(native).toContain('GBRAIN_TEST_OPENCLAW_BIN:');
    expect(native).toContain("job.services.postgres.ports['5432']");
    expect(native).toContain('openclaw@2026.9.4');
    expect(native).toContain('bun test --timeout=60000 test/openclaw-context-engine-native.serial.test.ts');
    expect(build).toContain('codesign --verify --strict --verbose=2');
    expect(build.indexOf('codesign --verify')).toBeLessThan(build.indexOf('Smoke-test the compiled binary'));
    expect(build).toContain('bun scripts/native/compiled-admin-smoke.ts --binary bin/${{ matrix.artifact }}');
    expect(native).toContain('bun scripts/native/compiled-admin-smoke.ts --binary bin/gbrain-native-validation');
  });

  test('the compiled admin smoke makes a fresh bootstrap token each run instead of committing one', () => {
    const smoke = readFileSync(join(ROOT, 'scripts/native/compiled-admin-smoke.ts'), 'utf8');
    expect(smoke).not.toMatch(/GBRAIN_ADMIN_BOOTSTRAP_TOKEN:\s*['"`]/);
    expect(smoke).toMatch(/const bootstrapToken = randomBytes\(\d+\)\.toString\('hex'\);/);
    expect(smoke).toContain('GBRAIN_ADMIN_BOOTSTRAP_TOKEN: bootstrapToken,');
  });

  test('workflow build matrix produces exactly the assets the updater requests', () => {
    const artifacts = [...WORKFLOW.matchAll(/artifact:\s*(\S+)/g)].map((m) => m[1]).sort();
    expect(artifacts).toEqual([...EXPECTED_ASSETS].sort());
  });

  test('every expected asset is attached to the release', () => {
    for (const name of EXPECTED_ASSETS) {
      // download-artifact unpacks to artifacts/<name>/<name>
      expect(WORKFLOW).toContain(`artifacts/${name}/${name}`);
    }
  });

  test('every compressed archive is packed, attested on its own, uploaded and attached to the release', () => {
    const build = WORKFLOW.slice(WORKFLOW.indexOf('  build:'), WORKFLOW.indexOf('  release:'));
    expect(build).toContain('-cJf "bin/$ARTIFACT.tar.xz" -C "$d" gbrain');
    expect(build).toContain('cmp "$x/gbrain" "bin/$ARTIFACT"');
    expect(build).toMatch(/subject-path:\s*bin\/\$\{\{ matrix\.artifact \}\}\.tar\.xz/);
    expect(build).toContain('bin/${{ matrix.artifact }}.tar.xz\n');
    expect(build.indexOf('Pack the compressed install archive')).toBeLessThan(build.indexOf('Attest build provenance for the compressed archive'));
    for (const name of EXPECTED_ARCHIVES) {
      expect(WORKFLOW).toContain(`artifacts/${name.replace(/\.tar\.xz$/, '')}/${name}`);
    }
  });

  test('scripts/install.sh checks the same builder id and asset names as the self-updater', () => {
    const script = readFileSync(join(ROOT, 'scripts/install.sh'), 'utf8');
    expect([...EXPECTED_BUILDER_IDS]).toEqual([script.match(/^BUILDER='([^']+)'$/m)?.[1] ?? '']);
    expect(script).toContain('asset="gbrain-$target"');
    expect(script).toContain('"$asset.tar.xz"');
    for (const name of EXPECTED_ASSETS) expect(script).toContain(`target=${name.replace(/^gbrain-/, '')}`);
  });

  test('idempotency completeness check names every expected asset', () => {
    // The version job only skips when the existing release carries ALL assets;
    // its sorted-join comparison string must stay in sync with the matrix and
    // with the Rust engine addon files `gbrain engine install rust` downloads.
    const all = [...EXPECTED_ASSETS, ...EXPECTED_ARCHIVES, ...RUST_ADDON_ASSETS, 'gbrain-skill-resolver.mjs', 'gbrain-skill-resolver.mjs.sha256'];
    // The check is a subset check (the eval-gates pin workflow attaches one more asset later), so the sorted-join string is
    // the `expected` list; test/eval-gates-pin.test.ts runs the check against each missing name.
    expect(WORKFLOW).toContain(`expected="${all.sort().join(',')}"`);
    expect(WORKFLOW).toContain('complete=true');
  });

  test('release tag derives from the VERSION file, v-prefixed', () => {
    expect(WORKFLOW).toContain('< VERSION');
    expect(WORKFLOW).toMatch(/tag_name: v\$\{\{ needs\.version\.outputs\.version \}\}/);
  });

  test('missing binaries fail the release instead of publishing assetless', () => {
    expect(WORKFLOW).toContain('fail_on_unmatched_files: true');
  });

  test('contents:write is scoped to the release job, not the whole workflow', () => {
    const topLevel = WORKFLOW.slice(0, WORKFLOW.indexOf('jobs:'));
    expect(topLevel).toContain('contents: read');
    expect(topLevel).not.toContain('contents: write');
  });

  test('build attests provenance for the compiled binary (self-update integrity depends on it)', () => {
    // binary-self-update verifies the downloaded asset against this attestation
    // (verifyIntegrity). Removing the attest step would fail-close every fleet
    // self-update (integrity_unavailable) with CI still green — this is the pin.
    expect(WORKFLOW).toContain('attest-build-provenance');
    expect(WORKFLOW).toMatch(/subject-path:\s*bin\/\$\{\{ matrix\.artifact \}\}/);
  });

  test('expected builder ids name this workflow file on a trusted ref', () => {
    // verifyIntegrity accepts only attestations whose builder id is exactly
    // release.yml@<trusted ref>. If the workflow file is renamed or the ref
    // scheme changes, this test forces the constant to move in lockstep.
    for (const id of EXPECTED_BUILDER_IDS) {
      expect(id).toContain('/.github/workflows/release.yml@');
      const ref = id.split('@')[1]!;
      expect(ref.startsWith('refs/')).toBe(true);
    }
    // The workflow this repo actually ships from is the one the ids name.
    expect(EXPECTED_BUILDER_IDS.some((id) => id.endsWith('@refs/heads/master'))).toBe(true);
  });

  test('release builds the admin UI fresh from source before compiling', () => {
    // Supply-chain pin: the distributed binary's admin bundle must come from
    // admin/src (built in the release job), never from committed admin/dist
    // bytes. Deleting this step would silently re-trust the committed bundle.
    expect(WORKFLOW).toContain('bun run build:admin');
    expect(WORKFLOW).toMatch(/cd admin && bun install --frozen-lockfile/);
    // Ordering: the admin build must run BEFORE the compile that embeds it.
    const adminIdx = WORKFLOW.indexOf('bun run build:admin');
    const compileIdx = WORKFLOW.indexOf('bun build --compile');
    expect(adminIdx).toBeGreaterThan(-1);
    expect(compileIdx).toBeGreaterThan(-1);
    expect(adminIdx).toBeLessThan(compileIdx);
  });

  test('template-repo push keeps the PAT out of argv (askpass, not URL-embedded)', () => {
    // The token must never ride the git command line: no
    // `https://x-access-token:${TEMPLATE_REPO_PAT}@...` remote URLs.
    expect(WORKFLOW).not.toContain('x-access-token:${TEMPLATE_REPO_PAT}@');
    expect(WORKFLOW).not.toMatch(/git push[^\n]*TEMPLATE_REPO_PAT/);
    // Credential travels out-of-band via a one-shot askpass reading env.
    expect(WORKFLOW).toContain('GIT_ASKPASS="$ASKPASS" GIT_TERMINAL_PROMPT=0');
    // Conditional lease push semantics preserved (history-less template publish, no unconditional --force).
    expect(WORKFLOW).toMatch(/git push --force-with-lease="\$LEASE_ARG" "https:\/\/github\.com\/\$\{TEMPLATE_REPO\}\.git" HEAD:main/);
  });
});

describe('release.yml ↔ gbrain engine install rust', () => {
  const job = (name: string) => {
    const start = WORKFLOW.indexOf(`\n  ${name}:\n`);
    expect(start).toBeGreaterThan(-1);
    const next = WORKFLOW.slice(start + 1).search(/\n  [a-z0-9-]+:\n/);
    return WORKFLOW.slice(start, next < 0 ? undefined : start + 1 + next);
  };

  test('every release target is built on a native runner from the gated commit, with no build cache', () => {
    const build = job('rust-addon');
    for (const target of RELEASE_ADDON_TARGETS) expect(build).toContain(`addon_target: ${target}`);
    // The gated release commit; a dry run (ci-gate skipped) builds the dispatched commit.
    expect(build).toContain('ref: ${{ needs.ci-gate.outputs.sha || github.sha }}');
    expect(build).toContain('bun run rust:build');
    expect(build).toContain('bun rust/scripts/release-addon.ts stage --target "${{ matrix.addon_target }}"');
    expect(build).not.toContain('actions/cache');
  });

  test('the addons and their manifest are attested by this workflow and attached to the release', () => {
    const pkg = job('rust-addon-package');
    expect(pkg).toContain('attest-build-provenance');
    for (const asset of RUST_ADDON_ASSETS) {
      expect(pkg).toContain(`rust-addon/${asset}`);
      expect(job('release')).toContain(`artifacts/gbrain-engine-rust/${asset}`);
    }
    // Carried-forward bytes must come from this workflow on master, the only builder gbrain trusts (EXPECTED_BUILDER_IDS).
    expect(pkg).toContain('--source-ref refs/heads/master');
    expect(pkg).toContain('--cert-identity "https://github.com/$GITHUB_REPOSITORY/.github/workflows/release.yml@refs/heads/master"');
    expect(pkg).not.toContain('--signer-workflow');
    // A failed addon build blocks publication: the release job waits on the package job, which waits on every build.
    expect(job('release')).toMatch(/needs: \[[^\]]*rust-addon-package[^\]]*\]/);
    expect(pkg).toMatch(/needs: \[[^\]]*rust-addon[,\]]/);
  });

  test('after publication the released executable installs the addon and opens a Rust brain with no override', () => {
    const smoke = job('rust-addon-smoke');
    expect(smoke).toMatch(/needs: \[[^\]]*release[^\]]*\]/);
    for (const asset of EXPECTED_ASSETS) expect(smoke).toContain(`executable: ${asset}`);
    expect(smoke).toContain('unset GBRAIN_RUST_ENGINE_ADDON');
    expect(smoke).toContain('engine install rust --json');
    expect(smoke).toContain('.rust_addon.installed == true and .rust_addon.override == false and .probe.ok == true');
    expect(smoke).toContain('"$gbrain" stats --json');
    // The attestation read sends the job's read-only token: keyless calls share 60 an hour per runner IP.
    expect(smoke).toContain('GH_TOKEN: ${{ github.token }}');
    expect(smoke).toMatch(/permissions:\n\s+contents: read\n\s+attestations: read\n/);
  });
});

describe('release.yml addon_dry_run publishes nothing', () => {
  const doc = load(WORKFLOW) as any;
  const jobs = doc.jobs as Record<string, any>;
  /** The jobs a dry run may run: they read, build and test, and publish nothing. */
  const DRY_RUN_JOBS = ['version', 'build', 'rust-addon', 'rust-addon-package', 'rust-addon-dry-run-check'];
  /** Dry-run jobs that hold attestation permissions; their attest step is gated on !inputs.addon_dry_run. */
  const ATTESTING = ['build', 'rust-addon-package'];
  const publishes = (job: any) => {
    const perms = job.permissions ?? {};
    const text = JSON.stringify(job.steps ?? []);
    return perms.contents === 'write' || perms['id-token'] === 'write' || perms.attestations === 'write'
      || /action-gh-release|gh release (upload|create|edit)|git push|attest-build-provenance|npm publish|gh workflow run/.test(text);
  };

  test('the input defaults to false, and a dry run has its own concurrency group', () => {
    expect(doc.on.workflow_dispatch.inputs.addon_dry_run).toMatchObject({ type: 'boolean', default: false });
    expect(doc.concurrency.group).toBe("${{ inputs.addon_dry_run && 'release-addon-dry-run' || 'release' }}");
  });

  test('ci-gate is skipped on a dry run, and every other job needs publish true and no dry run', () => {
    expect(jobs['ci-gate'].if).toContain('!inputs.addon_dry_run');
    for (const [name, job] of Object.entries(jobs)) {
      if (DRY_RUN_JOBS.includes(name) || name === 'ci-gate') continue;
      expect({ name, gated: String(job.if).includes("needs.ci-gate.outputs.publish == 'true'") && String(job.if).includes('!inputs.addon_dry_run') }).toEqual({ name, gated: true });
    }
  });

  test('a job a dry run may run publishes only behind !inputs.addon_dry_run', () => {
    for (const name of DRY_RUN_JOBS) {
      for (const step of jobs[name].steps ?? []) {
        if (/attest-build-provenance|action-gh-release|gh release (upload|create)|git push/.test(JSON.stringify(step))) {
          expect({ name, step: step.name, if: step.if }).toEqual({ name, step: step.name, if: '${{ !inputs.addon_dry_run }}' });
        }
      }
      if (!ATTESTING.includes(name)) expect({ name, publishes: publishes(jobs[name]) }).toEqual({ name, publishes: false });
    }
    expect(jobs['rust-addon-dry-run-check'].if).toContain('inputs.addon_dry_run');
    expect(jobs['rust-addon-dry-run-check'].permissions).toEqual({ contents: 'read' });
  });

  test('a dry run builds and smoke-tests every platform binary, then runs it as a fresh install', () => {
    const build = jobs.build;
    expect(build.if).toContain('inputs.addon_dry_run ||');
    expect(build.if).toContain("needs.version.result == 'success'");
    expect(build.steps[0].with.ref).toBe('${{ inputs.addon_dry_run && github.sha || needs.ci-gate.outputs.sha }}');
    const names = (build.steps as any[]).map(s => String(s.name ?? s.uses));
    for (const smoke of ['Verify embedded native writer locks and compiled process exclusion', 'Verify the admin UI with the actual release executable', 'Smoke-test the compiled binary']) {
      expect({ smoke, gated: build.steps.find((s: any) => s.name === smoke)?.if }).toEqual({ smoke, gated: undefined });
    }
    const install = build.steps.find((s: any) => s.name === 'Run the binary as an install from an empty directory (dry run)');
    expect(install.if).toBe('${{ inputs.addon_dry_run }}');
    expect(install.run).toContain('--version');
    expect(install.run).toContain('doctor --json');
    expect(names.indexOf(install.name)).toBeLessThan(names.findIndex(n => n.includes('upload-artifact')));
    expect(jobs.release.if).toContain('!inputs.addon_dry_run');
  });
});

describe('release.yml ↔ ML-DSA-65 offline release signing (GST-5003)', () => {
  const doc = load(WORKFLOW) as any;
  const jobs = doc.jobs as Record<string, any>;

  test('sign job is isolated to master release-signing environment with contents: read only and zero bun install', () => {
    const sign = jobs.sign;
    expect(sign).toBeDefined();
    expect(sign.environment).toBe('release-signing');
    expect(sign.permissions).toEqual({ contents: 'read' });
    expect(sign.if).toContain("needs.ci-gate.outputs.publish == 'true'");
    expect(sign.if).toContain('!inputs.addon_dry_run');
    expect(sign.if).toContain("github.ref == 'refs/heads/master'");
    const stepsText = JSON.stringify(sign.steps);
    expect(stepsText).not.toContain('bun install');
    expect(stepsText).not.toContain('ci-bun-install');
    expect(stepsText).toContain('scripts/release-sign-mldsa65.ts');
    // Secret travels via step env, never inlined inside run: command text.
    const signStep = (sign.steps as any[]).find((s) => s.id === 'sign');
    expect(signStep.env.GBRAIN_RELEASE_MLDSA65_PRIVATE_KEY).toBe('${{ secrets.GBRAIN_RELEASE_MLDSA65_PRIVATE_KEY }}');
    expect(signStep.env.GBRAIN_RELEASE_MLDSA65_ADDITIONAL_PRIVATE_KEY).toBe('${{ secrets.GBRAIN_RELEASE_MLDSA65_ADDITIONAL_PRIVATE_KEY }}');
    expect(String(signStep.run)).not.toContain('secrets.');
  });

  test('release job depends on sign, verifies SHA256SUMS + .sig before upload, and attaches release-sums/SHA256SUMS*', () => {
    expect(jobs.release.needs).toContain('sign');
    const releaseText = JSON.stringify(jobs.release.steps);
    expect(releaseText).toContain('scripts/release-sign-mldsa65.ts');
    expect(releaseText).toContain('--verify-only');
    expect(releaseText).toContain('artifacts/release-sums/SHA256SUMS*');
    const verifyIdx = (jobs.release.steps as any[]).findIndex((s) => s.name === 'Verify SHA256SUMS and ML-DSA-65 signature before upload');
    const createIdx = (jobs.release.steps as any[]).findIndex((s) => s.name === 'Create release');
    expect(verifyIdx).toBeGreaterThan(-1);
    expect(createIdx).toBeGreaterThan(verifyIdx);
  });

  test('version completeness check uses pinned Bun, fails closed on transient read errors, and verifies published digests + ML-DSA-65 signature together', () => {
    const versionSteps = jobs.version.steps as Array<Record<string, unknown>>;
    const bunStep = versionSteps.find((s) => String(s.uses ?? '').startsWith('oven-sh/setup-bun@'));
    expect(bunStep).toBeDefined();
    expect((bunStep!.with as Record<string, unknown>)?.['bun-version']).toBe('1.4.4');
    const vStep = versionSteps.find((s) => s.id === 'v');
    expect(vStep).toBeDefined();
    const versionRun = String(vStep!.run);
    expect(versionRun).toContain('",SHA256SUMS,"');
    expect(versionRun).toContain('",SHA256SUMS.mldsa65.sig,"');
    expect(versionRun).toContain('--pattern SHA256SUMS');
    expect(versionRun).toContain('--pattern SHA256SUMS.mldsa65.sig');
    expect(versionRun).toContain('bun scripts/release-sign-mldsa65.ts --verify-published');
    expect(versionRun).toContain('--digests-json');
    expect(versionRun).toContain('--expected-assets');
    expect(versionRun).toContain('--sig');
    expect(versionRun).toContain('refusing to treat a transient API error as a missing release');
    expect(versionRun).toContain('aborting instead of rebuilding an existing release');
    const verifyStep = (jobs.release.steps as Array<Record<string, unknown>>).find(
      (s) => s.name === 'Verify SHA256SUMS and ML-DSA-65 signature before upload',
    );
    expect(String(verifyStep?.run ?? '')).toContain('Refusing unsigned repair');
  });

  test('version completeness job routes 0-byte published SHA256SUMS/.sig into --verify-published (exists=false) while aborting on CDN mismatch, malformed JSON, or tooling errors (GST-5160)', () => {
    const versionSteps = jobs.version.steps as Array<Record<string, unknown>>;
    const vStep = versionSteps.find((s) => s.id === 'v');
    expect(vStep).toBeDefined();
    const versionRun = String(vStep!.run);
    expect(versionRun).toContain('downloaded_asset_matches SHA256SUMS');
    expect(versionRun).toContain('downloaded_asset_matches SHA256SUMS.mldsa65.sig');
    expect(versionRun).not.toContain('[ -s "$sums_tmp/SHA256SUMS" ]');
    expect(versionRun).not.toContain('[ -s "$sums_tmp/SHA256SUMS.mldsa65.sig" ]');

    const dir = mkdtempSync(join(tmpdir(), 'gbrain-rel-ver-'));
    try {
      const bin = join(dir, 'bin');
      const repo = join(dir, 'repo');
      mkdirSync(bin, { recursive: true });
      mkdirSync(join(repo, 'scripts'), { recursive: true });
      writeFileSync(join(repo, 'VERSION'), '0.60.808.0\n');
      writeFileSync(join(bin, 'sleep'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
      const expected = [
        'gbrain-darwin-arm64',
        'gbrain-darwin-arm64.tar.xz',
        'gbrain-engine-rust-darwin-arm64.node',
        'gbrain-engine-rust-linux-x64-glibc.node',
        'gbrain-engine-rust.sha256.json',
        'gbrain-linux-x64',
        'gbrain-linux-x64.tar.xz',
        'gbrain-skill-resolver.mjs',
        'gbrain-skill-resolver.mjs.sha256',
      ];
      const digest = 'a'.repeat(64);
      const validSums = expected.map((n) => `${digest}  ${n}`).join('\n') + '\n';
      const sumsHash = createHash('sha256').update(validSums).digest('hex');
      const emptyHash = createHash('sha256').update('').digest('hex');
      const validAssetsJson = JSON.stringify({
        assets: [
          ...expected.map((n) => ({ name: n, size: 123, digest: `sha256:${digest}` })),
          { name: 'SHA256SUMS', size: Buffer.byteLength(validSums), digest: `sha256:${sumsHash}` },
        ],
      });
      const zeroSumsAssetsJson = JSON.stringify({
        assets: [
          ...expected.map((n) => ({ name: n, size: 123, digest: `sha256:${digest}` })),
          { name: 'SHA256SUMS', size: 0, digest: `sha256:${emptyHash}` },
        ],
      });
      const zeroSigAssetsJson = JSON.stringify({
        assets: [
          ...expected.map((n) => ({ name: n, size: 123, digest: `sha256:${digest}` })),
          { name: 'SHA256SUMS', size: Buffer.byteLength(validSums), digest: `sha256:${sumsHash}` },
          { name: 'SHA256SUMS.mldsa65.sig', size: 0, digest: `sha256:${emptyHash}` },
        ],
      });
      const healthySigAssetsJson = JSON.stringify({
        assets: [
          ...expected.map((n) => ({ name: n, size: 123, digest: `sha256:${digest}` })),
          { name: 'SHA256SUMS', size: Buffer.byteLength(validSums), digest: `sha256:${sumsHash}` },
          { name: 'SHA256SUMS.mldsa65.sig', size: 512, digest: `sha256:${'c'.repeat(64)}` },
        ],
      });
      writeFileSync(join(dir, 'assets-valid.json'), validAssetsJson);
      writeFileSync(join(dir, 'assets-zero-sums.json'), zeroSumsAssetsJson);
      writeFileSync(join(dir, 'assets-zero-sig.json'), zeroSigAssetsJson);
      const noDigestSumsAssetsJson = JSON.stringify({
        assets: [
          ...expected.map((n) => ({ name: n, size: 123, digest: `sha256:${digest}` })),
          { name: 'SHA256SUMS' },
        ],
      });
      const sizeOnlySumsAssetsJson = JSON.stringify({
        assets: [
          ...expected.map((n) => ({ name: n, size: 123, digest: `sha256:${digest}` })),
          { name: 'SHA256SUMS', size: Buffer.byteLength(validSums) },
        ],
      });
      const staleSameSizeSums = expected.map((n) => `${'f'.repeat(64)}  ${n}`).join('\n') + '\n';
      writeFileSync(join(dir, 'assets-healthy-sig.json'), healthySigAssetsJson);
      writeFileSync(join(dir, 'assets-no-digest-sums.json'), noDigestSumsAssetsJson);
      writeFileSync(join(dir, 'assets-size-only-sums.json'), sizeOnlySumsAssetsJson);
      writeFileSync(join(dir, 'sums-valid.txt'), validSums);
      writeFileSync(join(dir, 'sums-stale-same-size.txt'), staleSameSizeSums);
      writeFileSync(
        join(bin, 'gh'),
        `#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = "release" ] && [ "$2" = "view" ]; then
  case "$MODE" in
    zero-sums) cat "$FIXTURE_DIR/assets-zero-sums.json" ;;
    zero-sig) cat "$FIXTURE_DIR/assets-zero-sig.json" ;;
    cdn-zero-sig) cat "$FIXTURE_DIR/assets-healthy-sig.json" ;;
    no-digest-sums) cat "$FIXTURE_DIR/assets-no-digest-sums.json" ;;
    size-only-sums) cat "$FIXTURE_DIR/assets-size-only-sums.json" ;;
    bad-json) printf '{corrupt-json' ;;
    empty-json) printf '' ;;
    obj-assets) printf '{"assets":{}}' ;;
    bad-item-assets) printf '{"assets":[{}]}' ;;
    empty-array-assets) printf '{"assets":[]}' ;;
    *) cat "$FIXTURE_DIR/assets-valid.json" ;;
  esac
  exit 0
fi
if [ "$1" = "release" ] && [ "$2" = "download" ]; then
  out_dir=""
  pattern=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --dir) out_dir="$2"; shift ;;
      --pattern) pattern="$2"; shift ;;
    esac
    shift
  done
  case "$MODE:$pattern" in
    dl-fail:SHA256SUMS) exit 1 ;;
    zero-sums:SHA256SUMS|cdn-zero-sums:SHA256SUMS|no-digest-sums:SHA256SUMS) : > "$out_dir/SHA256SUMS"; exit 0 ;;
    size-only-sums:SHA256SUMS|cdn-stale-same-size:SHA256SUMS) cp "$FIXTURE_DIR/sums-stale-same-size.txt" "$out_dir/SHA256SUMS"; exit 0 ;;
    zero-sig:SHA256SUMS|cdn-zero-sig:SHA256SUMS) cp "$FIXTURE_DIR/sums-valid.txt" "$out_dir/SHA256SUMS"; exit 0 ;;
    zero-sig:SHA256SUMS.mldsa65.sig|cdn-zero-sig:SHA256SUMS.mldsa65.sig) : > "$out_dir/SHA256SUMS.mldsa65.sig"; exit 0 ;;
    ok:SHA256SUMS|verify-crash:SHA256SUMS) cp "$FIXTURE_DIR/sums-valid.txt" "$out_dir/SHA256SUMS"; exit 0 ;;
    *) exit 1 ;;
  esac
fi
exit 9
`,
        { mode: 0o755 },
      );

      const runMode = (mode: string) => {
        const ghOut = join(dir, `out-${mode}.txt`);
        writeFileSync(ghOut, '');
        const res = spawnSync('bash', ['-euo', 'pipefail', '-c', versionRun], {
          cwd: repo,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            GITHUB_REPOSITORY: 'owner-example/repo-example',
            GITHUB_OUTPUT: ghOut,
            GBRAIN_REQUIRE_MLDSA65_SIGNING: 'false',
            FIXTURE_DIR: dir,
            MODE: mode,
          },
        });
        return { status: res.status, stdout: res.stdout, stderr: res.stderr, output: readFileSync(ghOut, 'utf8') };
      };

      execFileSync('ln', ['-s', join(ROOT, 'scripts', 'release-sign-mldsa65.ts'), join(repo, 'scripts', 'release-sign-mldsa65.ts')]);
      execFileSync('ln', ['-s', join(ROOT, 'src'), join(repo, 'src')]);

      const rOk = runMode('ok');
      expect(rOk.status, rOk.stderr).toBe(0);
      expect(rOk.output).toContain('exists=true');

      // Published 0-byte SHA256SUMS / .sig (confirmed by assets.json size=0) -> verifier exit 2 -> exists=false
      const rZeroSums = runMode('zero-sums');
      expect(rZeroSums.status, rZeroSums.stderr).toBe(0);
      expect(rZeroSums.output).toContain('exists=false');

      const rZeroSig = runMode('zero-sig');
      expect(rZeroSig.status, rZeroSig.stderr).toBe(0);
      expect(rZeroSig.output).toContain('exists=false');

      // Transient CDN 0-byte download when assets.json reports a healthy non-zero asset -> MUST abort exit 1
      const rCdnZeroSums = runMode('cdn-zero-sums');
      expect(rCdnZeroSums.status).toBe(1);
      expect(rCdnZeroSums.stderr).toContain('Failed to download published SHA256SUMS matching release API metadata');
      expect(rCdnZeroSums.output).not.toContain('exists=false');

      const rCdnZeroSig = runMode('cdn-zero-sig');
      expect(rCdnZeroSig.status).toBe(1);
      expect(rCdnZeroSig.stderr).toContain('Failed to download published SHA256SUMS.mldsa65.sig matching release API metadata');
      expect(rCdnZeroSig.output).not.toContain('exists=false');

      // Missing digest metadata (name-only or size-only) OR same-length stale CDN response -> MUST abort exit 1
      for (const metaMode of ['no-digest-sums', 'size-only-sums', 'cdn-stale-same-size'] as const) {
        const rMeta = runMode(metaMode);
        expect(rMeta.status, metaMode).toBe(1);
        expect(rMeta.stderr, metaMode).toContain('Failed to download published SHA256SUMS matching release API metadata');
        expect(rMeta.output, metaMode).not.toContain('exists=false');
      }

      const rDlFail = runMode('dl-fail');
      expect(rDlFail.status).toBe(1);
      expect(rDlFail.stderr).toContain('Failed to download published SHA256SUMS');

      // Malformed / empty / structurally invalid assets JSON payloads MUST abort exit 1
      for (const badMode of ['bad-json', 'empty-json', 'obj-assets', 'bad-item-assets'] as const) {
        const rBad = runMode(badMode);
        expect(rBad.status, badMode).toBe(1);
        expect(rBad.stderr, badMode).toContain('Failed to parse assets JSON');
        expect(rBad.output, badMode).not.toContain('exists=false');
      }

      // Genuinely empty assets array (empty draft/new release) -> exists=false so release can populate it
      const rEmptyArr = runMode('empty-array-assets');
      expect(rEmptyArr.status, rEmptyArr.stderr).toBe(0);
      expect(rEmptyArr.output).toContain('exists=false');

      // Unexpected verifier crash (exit 1, not exit 2) must abort instead of setting exists=false.
      rmSync(join(repo, 'scripts', 'release-sign-mldsa65.ts'));
      writeFileSync(join(repo, 'scripts', 'release-sign-mldsa65.ts'), 'process.exit(1);\n');
      const rVerifyCrash = runMode('verify-crash');
      expect(rVerifyCrash.status).toBe(1);
      expect(rVerifyCrash.stderr).toContain('failed unexpectedly (exit 1)');
      expect(rVerifyCrash.output).not.toContain('exists=false');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('scripts/changelog-entry.sh', () => {
  const FIXTURE = `# Changelog

## [0.42.67.0] - 2026-07-28

Release summary line.

### Fixed
- top entry fix

## [0.42.6] - 2026-07-27

### Added
- historical 3-segment entry
`;

  function run(version: string): { out: string; code: number } {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-chlog-'));
    const file = join(dir, 'CHANGELOG.md');
    writeFileSync(file, FIXTURE);
    try {
      const out = execFileSync('bash', [join(ROOT, 'scripts/changelog-entry.sh'), version, file], {
        encoding: 'utf-8',
      });
      return { out, code: 0 };
    } catch (e: any) {
      return { out: String(e.stdout ?? ''), code: e.status ?? 1 };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test('extracts exactly the requested entry, header excluded', () => {
    const { out, code } = run('0.42.67.0');
    expect(code).toBe(0);
    expect(out).toContain('top entry fix');
    expect(out).not.toContain('## [0.42.67.0]');
    expect(out).not.toContain('historical 3-segment entry');
  });

  test('extracts a non-top (historical 3-segment) entry', () => {
    const { out, code } = run('0.42.6');
    expect(code).toBe(0);
    expect(out).toContain('historical 3-segment entry');
    expect(out).not.toContain('top entry fix');
  });

  test('exits non-zero for a version with no entry', () => {
    expect(run('9.9.9.9').code).not.toBe(0);
  });

  test('a version that is a string prefix of another does not false-match', () => {
    // "0.42.67" is a prefix of "0.42.67.0" but has no entry of its own.
    expect(run('0.42.67').code).not.toBe(0);
  });
});

describe('scripts/changelog-entry.sh --pr-list', () => {
  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8' });
  }
  function commit(repo: string, subject: string, files: Record<string, string | null>): void {
    for (const [path, text] of Object.entries(files)) {
      if (text === null) git(repo, 'rm', '-q', path);
      else {
        mkdirSync(join(repo, dirname(path)), { recursive: true });
        writeFileSync(join(repo, path), text);
        git(repo, 'add', path);
      }
    }
    git(repo, 'commit', '-q', '-m', subject);
  }
  const section = (v: string, body: string) => `# Changelog\n\n## [${v}] - 2026-11-15\n\n${body}\n`;
  function fixture(): string {
    const repo = mkdtempSync(join(tmpdir(), 'gbrain-prlist-'));
    git(repo, 'init', '-q', '-b', 'master');
    git(repo, 'config', 'user.email', 't@t.co');
    git(repo, 'config', 'user.name', 't');
    git(repo, 'config', 'commit.gpgsign', 'false');
    commit(repo, 'v0.1.0.0 release (#1)', { VERSION: '0.1.0.0\n', 'CHANGELOG.md': section('0.1.0.0', 'First.'), 'changelog.d/README.md': 'How fragments work.\n' });
    git(repo, 'tag', 'v0.1.0.0');
    commit(repo, 'Sync is faster (#11)', { 'changelog.d/b-beta.md': '**Sync is faster.**\n\n### Changed\n- beta\n' });
    commit(repo, 'Search finds old pages again (#12)', { 'changelog.d/a-alpha.md': '---\nimportant: regression\n---\n**Search finds old pages again (#12).**\n\n### Fixed\n- alpha\n' });
    return repo;
  }
  function run(repo: string, ...args: string[]): string {
    return execFileSync('bash', [join(ROOT, 'scripts/changelog-entry.sh'), ...args], { cwd: repo, encoding: 'utf-8' });
  }

  test('opens the body with one line per folded fragment, in fold order, each with the PR that added it', () => {
    const repo = fixture();
    try {
      commit(repo, 'v0.1.1.0 release (#13)', { VERSION: '0.1.1.0\n', 'CHANGELOG.md': section('0.1.1.0', 'Folded text.'), 'changelog.d/a-alpha.md': null, 'changelog.d/b-beta.md': null });
      expect(run(repo, '--pr-list', '0.1.1.0')).toBe('- Search finds old pages again (#12)\n- Sync is faster (#11)\n\n\nFolded text.\n');
      expect(run(repo, '0.1.1.0')).toBe('\nFolded text.\n');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('a release that never published is listed in the next one, a commit with no PR number gets a bare line, and a headline that cites another PR prints every number once in one bracket', () => {
    const repo = fixture();
    try {
      commit(repo, 'v0.1.1.0 release (#13)', { VERSION: '0.1.1.0\n', 'CHANGELOG.md': section('0.1.1.0', 'Unpublished.'), 'changelog.d/a-alpha.md': null, 'changelog.d/b-beta.md': null });
      commit(repo, 'Direct fix', { 'changelog.d/c-gamma.md': '**The test passes after a release.**\n' });
      commit(repo, 'Note the test fix (#14)', { 'changelog.d/d-delta.md': '**The notice test keeps passing after a release (#9).**\n' });
      commit(repo, 'v0.1.2.0 release (#15)', { VERSION: '0.1.2.0\n', 'CHANGELOG.md': section('0.1.2.0', 'Second.'), 'changelog.d/c-gamma.md': null, 'changelog.d/d-delta.md': null });
      expect(run(repo, '--pr-list', '0.1.2.0')).toBe('- Search finds old pages again (#12)\n- Sync is faster (#11)\n- The test passes after a release\n- The notice test keeps passing after a release (#9, #14)\n\n\nSecond.\n');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('a headline that ends in an internal issue code drops the code and keeps the pull request bracket', () => {
    const repo = fixture();
    try {
      commit(repo, 'Doctor names the fix (GST-2731) (#21)', { 'changelog.d/e-eps.md': '**Doctor names the fix (GST-2731).**\n' });
      commit(repo, 'Direct note', { 'changelog.d/f-zeta.md': '**Import keeps calls apart (ABC-7)**\n' });
      commit(repo, 'Release notes cite issues (#22)', { 'changelog.d/g-eta.md': '**Release notes keep the (ENG-5) code they quote, and PROJECT-9 codes too (TOOLONG-3).**\n' });
      commit(repo, 'v0.1.1.0 release (#23)', { VERSION: '0.1.1.0\n', 'CHANGELOG.md': section('0.1.1.0', 'Folded.'), 'changelog.d/a-alpha.md': null, 'changelog.d/b-beta.md': null,
        'changelog.d/e-eps.md': null, 'changelog.d/f-zeta.md': null, 'changelog.d/g-eta.md': null });
      expect(run(repo, '--pr-list', '0.1.1.0')).toBe('- Search finds old pages again (#12)\n- Sync is faster (#11)\n- Doctor names the fix (#21)\n- Import keeps calls apart\n'
        + '- Release notes keep the (ENG-5) code they quote, and PROJECT-9 codes too (TOOLONG-3) (#22)\n\n\nFolded.\n');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('a headline with body text after its closing ** on the same line prints the headline alone', () => {
    const repo = fixture();
    try {
      commit(repo, 'Purged pages stay purged (#31)', { 'changelog.d/h-theta.md': '---\nimportant: security\n---\n**A purged page stays purged after a restore.** When an owner purges a page, more text follows **here**.\n' });
      commit(repo, 'v0.1.1.0 release (#32)', { VERSION: '0.1.1.0\n', 'CHANGELOG.md': section('0.1.1.0', 'Folded.'), 'changelog.d/a-alpha.md': null, 'changelog.d/b-beta.md': null, 'changelog.d/h-theta.md': null });
      expect(run(repo, '--pr-list', '0.1.1.0')).toBe('- Search finds old pages again (#12)\n- Sync is faster (#11)\n- A purged page stays purged after a restore (#31)\n\n\nFolded.\n');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('with no earlier release tag the body is the plain entry', () => {
    const repo = fixture();
    try {
      git(repo, 'tag', '-d', 'v0.1.0.0');
      commit(repo, 'v0.1.1.0 release (#13)', { VERSION: '0.1.1.0\n', 'CHANGELOG.md': section('0.1.1.0', 'Folded text.'), 'changelog.d/a-alpha.md': null, 'changelog.d/b-beta.md': null });
      expect(run(repo, '--pr-list', '0.1.1.0')).toBe('\nFolded text.\n');
      expect(() => run(repo, '--pr-list', '9.9.9.9')).toThrow();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('release.yml publish-template skip is visible (D-10)', () => {
  test('an empty TEMPLATE_REPO_PAT warns with the owner-only fix and writes a step summary', async () => {
    const { load } = await import('js-yaml');
    const wf = load(WORKFLOW) as { jobs: Record<string, { steps: Array<{ id?: string; run?: string }> }> };
    const gate = wf.jobs['publish-template']!.steps.find(s => s.id === 'gate')!.run!;
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-publish-template-gate-'));
    try {
      const output = join(dir, 'output');
      const summary = join(dir, 'summary');
      writeFileSync(output, '');
      const stdout = execFileSync('bash', ['-euo', 'pipefail', '-c', gate], {
        cwd: ROOT, encoding: 'utf8',
        env: { PATH: process.env.PATH, TEMPLATE_REPO_PAT: '', TEMPLATE_REPO: 'owner/template-example', GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
      });
      expect(readFileSync(output, 'utf8')).toContain('publish=false');
      expect(stdout).toContain('::warning::Agent template NOT published to owner/template-example');
      expect(stdout).toContain('Fix (owner-only): gh secret set TEMPLATE_REPO_PAT');
      expect(readFileSync(summary, 'utf8')).toContain('## Agent template not published');
      expect(stdout).not.toContain('SKIP:');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('which release GitHub calls Latest', () => {
  test('release.yml publishes every batch release as a pre-release that never becomes Latest', () => {
    const step = WORKFLOW.slice(WORKFLOW.indexOf('- name: Create release'), WORKFLOW.indexOf('- name: Advance latest-stable'));
    expect(step).toMatch(/^\s+prerelease: true$/m);
    expect(step).toMatch(/^\s+make_latest: 'false'$/m);
  });

  test('a hand re-run that repairs the current stable release refuses instead of turning it back into a pre-release', () => {
    const job = WORKFLOW.slice(WORKFLOW.indexOf('\n  release:\n'));
    const start = job.indexOf('- name: Refuse to republish the current stable release');
    expect(start).toBeGreaterThan(-1);
    expect(start).toBeLessThan(job.indexOf('- name: Create release'));
    const step = job.slice(start, job.indexOf('- name: Create release'));
    expect(step).toContain('RELEASE_SHA: ${{ needs.ci-gate.outputs.sha }}');
    const script = step.slice(step.indexOf('run: |') + 'run: |'.length).split('\n').map(l => l.replace(/^ {10}/, '')).join('\n');
    const dir = mkdtempSync(join(tmpdir(), 'release-stable-guard-'));
    try {
      writeFileSync(join(dir, 'git'), '#!/bin/sh\n[ "$1 $2 $3" = "ls-remote origin refs/tags/stable^{}" ] || exit 9\nprintf "%s\\trefs/tags/stable^{}\\n" "$STABLE_SHA"\n', { mode: 0o755 });
      const runWith = (stable: string) => {
        try {
          return { code: 0, out: execFileSync('bash', ['-c', script], { env: { PATH: `${dir}:/usr/bin:/bin`, RELEASE_SHA: 'a'.repeat(40), RELEASE_VERSION: '0.60.722.0', STABLE_SHA: stable }, encoding: 'utf8', stdio: 'pipe' }) };
        } catch (e) {
          const err = e as { status: number; stdout: string; stderr: string };
          return { code: err.status, out: err.stdout + err.stderr };
        }
      };
      const stable = runWith('a'.repeat(40));
      expect(stable.code).toBe(1);
      expect(stable.out).toContain('v0.60.722.0 is the current stable release');
      expect(runWith('b'.repeat(40))).toEqual({ code: 0, out: '' });
      expect(runWith('')).toEqual({ code: 0, out: '' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('no workflow reads releases/latest, and the macOS signature check takes its tag from latest-stable', () => {
    const dir = join(ROOT, '.github/workflows');
    for (const file of readdirSync(dir)) {
      const body = readFileSync(join(dir, file), 'utf8').split('\n').filter(l => !l.trimStart().startsWith('#')).join('\n');
      expect({ file, reads: body.includes('releases/latest') }).toEqual({ file, reads: false });
    }
    const mac = readFileSync(join(dir, 'macos-validation.yml'), 'utf8');
    expect(mac).toContain('https://raw.githubusercontent.com/garrytan/gbrain/latest-stable/VERSION');
  });
});

describe('production soak cadence and sizing (GST-5050 / R148)', () => {
  const SOAK_WF = load(readFileSync(join(ROOT, '.github/workflows/production-soak.yml'), 'utf8')) as any;
  const SOAK_SCHED_PATH = join(ROOT, '.github/workflows/production-soak-schedule.yml');
  const REL_WF = load(WORKFLOW) as any;

  test('production-soak.yml runs only on workflow_dispatch (plan on ubuntu-latest, soak on standard-16), while daily 22:17 UTC schedule lives in production-soak-schedule.yml watched by nightly-watch', () => {
    expect(SOAK_WF.on.schedule).toBeUndefined();
    expect(SOAK_WF.on.workflow_dispatch).toBeTruthy();
    expect(SOAK_WF.concurrency).toEqual({ group: '${{ github.workflow }}-${{ github.ref }}', 'cancel-in-progress': true });
    expect(SOAK_WF.permissions).toEqual({ contents: 'read', actions: 'read' });
    expect(SOAK_WF.jobs.plan['runs-on']).toBe('ubuntu-latest');
    expect(SOAK_WF.jobs.soak['runs-on']).toBe('ubicloud-standard-16-ubuntu-2404');

    const SCHED_WF = load(readFileSync(SOAK_SCHED_PATH, 'utf8')) as any;
    expect(SCHED_WF.name).toBe('Production soak schedule');
    expect(SCHED_WF.on.schedule).toEqual([{ cron: '17 22 * * *' }]);
    expect(SCHED_WF.jobs.schedule['runs-on']).toBe('ubuntu-latest');
    expect(SCHED_WF.jobs.schedule.permissions).toEqual({ contents: 'read', actions: 'write' });

    const WATCH_WF = load(readFileSync(join(ROOT, '.github/workflows/nightly-watch.yml'), 'utf8')) as any;
    expect(WATCH_WF.on.workflow_run.workflows).toContain('Production soak schedule');
    expect(WATCH_WF.on.workflow_run.workflows).not.toContain('Production soak');
  });

  test('production-soak-schedule.yml validates full scoreboard shape/gates, skips rolled-back tags, and reports failed release soaks across newer releases to nightly-watch', () => {
    const SCHED_WF = load(readFileSync(SOAK_SCHED_PATH, 'utf8')) as any;
    const step = (SCHED_WF.jobs.schedule.steps as any[]).find(s => s.id === 'schedule-dispatch');
    expect(step?.run).toBeTruthy();
    const script: string = step.run;
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-soak-sched-'));
    try {
      const repo = join(dir, 'repo');
      const bin = join(dir, 'bin');
      const boardsRoot = join(dir, 'boards');
      mkdirSync(repo, { recursive: true });
      mkdirSync(bin, { recursive: true });
      mkdirSync(boardsRoot, { recursive: true });
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
      git('init', '-q', '-b', 'master');
      git('config', 'user.email', 'ci@localhost');
      git('config', 'user.name', 't');
      git('config', 'commit.gpgsign', 'false');
      writeFileSync(join(repo, 'VERSION'), '0.60.800.0\n');
      git('add', 'VERSION');
      git('commit', '-q', '-m', 'Release v0.60.800.0');
      git('tag', 'v0.60.800.0');
      git('tag', 'stable');
      const sha800 = git('rev-parse', 'HEAD');

      writeFileSync(join(repo, 'VERSION'), '0.60.801.0\n');
      git('add', 'VERSION');
      git('commit', '-q', '-m', 'Release v0.60.801.0');
      git('tag', 'v0.60.801.0');
      const sha801 = git('rev-parse', 'HEAD');

      // Rolled-back newer release must be skipped by stable-v<version> record tag.
      writeFileSync(join(repo, 'VERSION'), '0.60.802.0\n');
      git('add', 'VERSION');
      git('commit', '-q', '-m', 'Release v0.60.802.0');
      git('tag', 'v0.60.802.0');
      git('tag', 'stable-v0.60.802.0');

      const logFile = join(dir, 'gh.log');
      const runsFile = join(dir, 'runs.json');
      const jobsFile = join(dir, 'jobs.json');
      writeFileSync(join(bin, 'gh'), [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'if [ "$1" = "api" ]; then',
        '  path="$2"; [ "$path" = "--paginate" ] && path="$3"',
        '  case "$path" in',
        `    *actions/runs/*/jobs*) id=$(printf "%s" "$path" | sed -E "s|.*runs/([0-9]+)/jobs.*|\\1|"); jq --arg id "$id" '{jobs: (.[$id] // [])}' "$JOBS_FILE" ;;`,
        '    *) cat "$RUNS_FILE" ;;',
        '  esac',
        'elif [ "$1" = "run" ] && [ "$2" = "download" ]; then',
        '  rid="$3"; dest=""',
        '  shift 3',
        '  while [ $# -gt 0 ]; do',
        '    if [ "$1" = "-D" ]; then dest="$2"; shift 2; else shift; fi',
        '  done',
        '  if [ -d "$BOARDS_ROOT/$rid" ]; then cp -R "$BOARDS_ROOT/$rid/." "$dest/"; else exit 1; fi',
        'elif [ "$1" = "workflow" ] && [ "$2" = "run" ]; then',
        '  echo "$*" >> "$GH_LOG"',
        'else',
        '  exit 9',
        'fi',
      ].join('\n') + '\n', { mode: 0o755 });

      const makeBoard = (rtt: number, overrides: Record<string, unknown> = {}) => ({
        label: `rtt${rtt}`,
        rtt_ms: rtt,
        hours: 2,
        elapsed_s: 7205,
        privacy: { probes: 10, probe_errors: 0 },
        brain: { fixture: { options: { pages: 600000 } } },
        gates: [
          { id: 'privacy_leaks', pass: true },
          { id: 'read_errors', pass: true },
          { id: 'version_skew', pass: true },
          { id: 'residents_alive', pass: true },
          { id: 'session_refusals', pass: true },
          ...(rtt === 2 ? [{ id: 'search_gate_jit_on', pass: true }, { id: 'search_gate_jit_off', pass: true }] : []),
        ],
        ...overrides,
      });

      const writeBoards = (runId: number, boards: Array<{ dir: string; body: Record<string, unknown> }>) => {
        const base = join(boardsRoot, String(runId));
        rmSync(base, { recursive: true, force: true });
        for (const b of boards) {
          mkdirSync(join(base, b.dir), { recursive: true });
          writeFileSync(join(base, b.dir, 'scoreboard.json'), JSON.stringify(b.body));
        }
      };

      const runSched = (
        runs: unknown[],
        jobs: Record<number, Array<{ name: string; conclusion: string | null }>> = {},
        boards: Record<number, Array<{ dir: string; body: Record<string, unknown> }>> = {},
      ) => {
        writeFileSync(logFile, '');
        writeFileSync(runsFile, JSON.stringify({ workflow_runs: runs }));
        writeFileSync(jobsFile, JSON.stringify(jobs));
        for (const [id, list] of Object.entries(boards)) writeBoards(Number(id), list);
        const summary = join(dir, 'summary');
        writeFileSync(summary, '');
        const res = spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
          cwd: repo,
          encoding: 'utf8',
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            GH_LOG: logFile,
            RUNS_FILE: runsFile,
            JOBS_FILE: jobsFile,
            BOARDS_ROOT: boardsRoot,
            GITHUB_REPOSITORY: 'owner-example/repo-example',
            GITHUB_RUN_ID: '9999',
            GITHUB_STEP_SUMMARY: summary,
          },
        });
        return { status: res.status, stdout: res.stdout, stderr: res.stderr, dispatches: readFileSync(logFile, 'utf8').trim() };
      };

      const fullJobs = [
        { name: 'Soak (65 ms RTT)', conclusion: 'success' },
        { name: 'Soak (2 ms RTT)', conclusion: 'success' },
      ];
      const fullBoards = [
        { dir: 'production-soak-rtt65', body: makeBoard(65) },
        { dir: 'production-soak-rtt2', body: makeBoard(2) },
      ];

      // Active run on master at OLDER commit sha800 with conclusion: null must NOT shift master into run_sha and suppress v0.60.801.0.
      const activeOldMaster = runSched([{ id: 99, event: 'workflow_dispatch', status: 'in_progress', conclusion: null, head_sha: sha800, head_branch: 'master' }]);
      expect(activeOldMaster.status, activeOldMaster.stderr).toBe(0);
      expect(activeOldMaster.dispatches).toBe('workflow run production-soak.yml -R owner-example/repo-example --ref v0.60.801.0');

      // Manual shortened-hours run with BOTH default RTTs green must NOT suppress full 2h/600k production soak.
      const shortHours = runSched(
        [{ id: 100, event: 'workflow_dispatch', status: 'completed', conclusion: 'success', head_sha: sha801, head_branch: 'v0.60.801.0', html_url: 'https://example.invalid/runs/100' }],
        { 100: fullJobs },
        {
          100: [
            { dir: 'production-soak-rtt65', body: makeBoard(65, { hours: 0.25, elapsed_s: 900 }) },
            { dir: 'production-soak-rtt2', body: makeBoard(2, { hours: 0.25, elapsed_s: 900 }) },
          ],
        },
      );
      expect(shortHours.status, shortHours.stderr).toBe(0);
      expect(shortHours.dispatches).toBe('workflow run production-soak.yml -R owner-example/repo-example --ref v0.60.801.0');

      // Full 2-cell production-shape passed soak on v0.60.801.0 -> skips dispatch and exits 0.
      const passed = runSched(
        [{ id: 101, event: 'workflow_dispatch', status: 'completed', conclusion: 'success', head_sha: sha801, head_branch: 'v0.60.801.0', html_url: 'https://example.invalid/runs/101' }],
        { 101: fullJobs },
        { 101: fullBoards },
      );
      expect(passed.status, passed.stderr).toBe(0);
      expect(passed.dispatches).toBe('');

      // Full production-shape soak that failed an integrity gate -> does NOT re-dispatch AND exits 1 so nightly-watch alerts.
      const gateFail = runSched(
        [{ id: 105, event: 'workflow_dispatch', status: 'completed', conclusion: 'success', head_sha: sha801, head_branch: 'v0.60.801.0', html_url: 'https://example.invalid/runs/105' }],
        { 105: fullJobs },
        {
          105: [
            { dir: 'production-soak-rtt65', body: makeBoard(65) },
            { dir: 'production-soak-rtt2', body: makeBoard(2, { gates: [{ id: 'privacy_leaks', pass: false }, { id: 'read_errors', pass: true }, { id: 'version_skew', pass: true }, { id: 'residents_alive', pass: true }, { id: 'session_refusals', pass: true }, { id: 'search_gate_jit_on', pass: true }, { id: 'search_gate_jit_off', pass: true }] }) },
          ],
        },
      );
      expect(gateFail.dispatches).toBe('');
      expect(gateFail.status).toBe(1);

      // Active soak on v0.60.801.0 -> skips dispatch and exits 0.
      const active = runSched([{ id: 102, event: 'workflow_dispatch', status: 'in_progress', conclusion: null, head_sha: sha801, head_branch: 'v0.60.801.0' }]);
      expect(active.status, active.stderr).toBe(0);
      expect(active.dispatches).toBe('');

      // Failed 1-cell manual smoke on v0.60.801.0 must NOT suppress the daily 2-cell soak or open nightly-red.
      const failedOneCellSmoke = runSched(
        [{ id: 107, event: 'workflow_dispatch', status: 'completed', conclusion: 'failure', head_sha: sha801, head_branch: 'v0.60.801.0', html_url: 'https://example.invalid/runs/107' }],
        { 107: [{ name: 'plan', conclusion: 'success' }, { name: 'Soak (2 ms RTT)', conclusion: 'failure' }] },
      );
      expect(failedOneCellSmoke.status, failedOneCellSmoke.stderr).toBe(0);
      expect(failedOneCellSmoke.dispatches).toBe('workflow run production-soak.yml -R owner-example/repo-example --ref v0.60.801.0');

      // Unreadable scoreboards on a green 2-cell soak must fail closed (never exit 0 or dispatch duplicate soak).
      const unreadableArtifact = runSched(
        [{ id: 108, event: 'workflow_dispatch', status: 'completed', conclusion: 'success', head_sha: sha801, head_branch: 'v0.60.801.0', html_url: 'https://example.invalid/runs/108' }],
        { 108: fullJobs },
        {},
      );
      expect(unreadableArtifact.dispatches).toBe('');
      expect(unreadableArtifact.status).toBe(1);

      // Prior failed OR timed_out 2-cell production soak on v0.60.801.0 -> does not auto-retry AND exits 1 so nightly-watch alerts.
      const failed = runSched(
        [{ id: 103, event: 'workflow_dispatch', status: 'completed', conclusion: 'failure', head_sha: sha801, head_branch: 'v0.60.801.0', html_url: 'https://example.invalid/runs/103' }],
        { 103: [{ name: 'Soak (65 ms RTT)', conclusion: 'success' }, { name: 'Soak (2 ms RTT)', conclusion: 'failure' }] },
      );
      expect(failed.dispatches).toBe('');
      expect(failed.status).toBe(1);

      const timedOut = runSched(
        [{ id: 104, event: 'workflow_dispatch', status: 'completed', conclusion: 'timed_out', head_sha: sha801, head_branch: 'v0.60.801.0', html_url: 'https://example.invalid/runs/104' }],
        { 104: [{ name: 'Soak (65 ms RTT)', conclusion: 'timed_out' }, { name: 'Soak (2 ms RTT)', conclusion: 'success' }] },
      );
      expect(timedOut.dispatches).toBe('');
      expect(timedOut.status).toBe(1);

      // Newer release v0.60.803.0 cut AFTER v0.60.801.0 soak failed: MUST dispatch v0.60.803.0 AND STILL exit 1 naming v0.60.801.0's failed run so nightly-watch never misses it!
      writeFileSync(join(repo, 'VERSION'), '0.60.803.0\n');
      git('add', 'VERSION');
      git('commit', '-q', '-m', 'Release v0.60.803.0');
      git('tag', 'v0.60.803.0');
      const sha803 = git('rev-parse', 'HEAD');
      const failedPrevNewRel = runSched(
        [{ id: 103, event: 'workflow_dispatch', status: 'completed', conclusion: 'failure', head_sha: sha801, head_branch: 'v0.60.801.0', html_url: 'https://example.invalid/runs/103' }],
        { 103: [{ name: 'Soak (65 ms RTT)', conclusion: 'success' }, { name: 'Soak (2 ms RTT)', conclusion: 'failure' }] },
      );
      expect(failedPrevNewRel.dispatches).toBe('workflow run production-soak.yml -R owner-example/repo-example --ref v0.60.803.0');
      expect(failedPrevNewRel.status).toBe(1);
      expect(failedPrevNewRel.stdout).toContain('https://example.invalid/runs/103');

      // Once v0.60.803.0 passes a full production-shape soak, nightly health returns to green (exit 0).
      const recovered = runSched(
        [
          { id: 106, event: 'workflow_dispatch', status: 'completed', conclusion: 'success', head_sha: sha803, head_branch: 'v0.60.803.0', html_url: 'https://example.invalid/runs/106' },
          { id: 103, event: 'workflow_dispatch', status: 'completed', conclusion: 'failure', head_sha: sha801, head_branch: 'v0.60.801.0', html_url: 'https://example.invalid/runs/103' },
        ],
        { 106: fullJobs },
        { 106: fullBoards },
      );
      expect(recovered.status, recovered.stderr).toBe(0);
      expect(recovered.dispatches).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('release.yml soak job dispatches immediately only for releases with an important: fragment or unpromoted stable:important PR', () => {
    const soakJob = REL_WF.jobs.soak;
    expect(soakJob.permissions).toEqual({ contents: 'read', actions: 'write', 'pull-requests': 'read' });
    const step = (soakJob.steps as any[]).find(s => String(s.name ?? '').toLowerCase().includes('dispatch'));
    expect(step?.run).toBeTruthy();
    const script: string = step.run;
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-rel-soak-'));
    try {
      const repo = join(dir, 'repo');
      const bin = join(dir, 'bin');
      mkdirSync(join(repo, 'changelog.d'), { recursive: true });
      mkdirSync(bin, { recursive: true });
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
      git('init', '-q', '-b', 'master');
      git('config', 'user.email', 'ci@localhost');
      git('config', 'user.name', 't');
      git('config', 'commit.gpgsign', 'false');
      writeFileSync(join(repo, 'VERSION'), '0.60.800.0\n');
      git('add', 'VERSION');
      git('commit', '-q', '-m', 'Release v0.60.800.0');
      git('tag', 'stable');

      // Routine change + release
      writeFileSync(join(repo, 'changelog.d/routine.md'), '**Routine tweak.**\n');
      git('add', 'changelog.d/routine.md');
      git('commit', '-q', '-m', 'Routine tweak (#10)');
      const routinePrSha = git('rev-parse', 'HEAD');
      git('rm', '-q', 'changelog.d/routine.md');
      writeFileSync(join(repo, 'VERSION'), '0.60.801.0\n');
      git('add', 'VERSION');
      git('commit', '-q', '-m', 'Release v0.60.801.0');
      const routineRelSha = git('rev-parse', 'HEAD');

      // Important fragment change + release
      mkdirSync(join(repo, 'changelog.d'), { recursive: true });
      writeFileSync(join(repo, 'changelog.d/sec-fix.md'), '---\nimportant: security\n---\n**Security fix.**\n');
      git('add', 'changelog.d/sec-fix.md');
      git('commit', '-q', '-m', 'Security fix (#11)');
      git('rm', '-q', 'changelog.d/sec-fix.md');
      writeFileSync(join(repo, 'VERSION'), '0.60.802.0\n');
      git('add', 'VERSION');
      git('commit', '-q', '-m', 'Release v0.60.802.0');
      const importantRelSha = git('rev-parse', 'HEAD');

      const logFile = join(dir, 'gh.log');
      const searchFile = join(dir, 'search.json');
      const prShaFile = join(dir, 'pr-sha.txt');
      writeFileSync(join(bin, 'gh'), '#!/usr/bin/env bash\nset -euo pipefail\nif [ "$1" = "api" ]; then\n  case "$2" in\n    search/issues*) [ "${FAIL_SEARCH:-0}" = "1" ] && { echo "HTTP 502" >&2; exit 1; }; cat "$SEARCH_FILE" ;;\n    repos/*/pulls/*) printf \'{"merge_commit_sha":"%s"}\n\' "$(cat "$PR_SHA_FILE")" ;;\n    *) exit 9 ;;\n  esac\nelif [ "$1" = "workflow" ] && [ "$2" = "run" ]; then\n  echo "$*" >> "$GH_LOG"\nelse\n  exit 9\nfi\n', { mode: 0o755 });

      const runGate = (sha: string, ver: string, importantPrs: number[], prSha = '', failSearch = false) => {
        git('checkout', '-q', sha);
        writeFileSync(logFile, '');
        writeFileSync(searchFile, JSON.stringify({ items: importantPrs.map(number => ({ number })) }));
        writeFileSync(prShaFile, prSha);
        const summary = join(dir, 'summary');
        writeFileSync(summary, '');
        const out = spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
          cwd: repo,
          encoding: 'utf8',
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            GH_LOG: logFile,
            SEARCH_FILE: searchFile,
            PR_SHA_FILE: prShaFile,
            FAIL_SEARCH: failSearch ? '1' : '0',
            GITHUB_REPOSITORY: 'owner-example/repo-example',
            RELEASE_VERSION: ver,
            GITHUB_STEP_SUMMARY: summary,
          },
        });
        expect(out.status, out.stderr).toBe(0);
        expect(out.stderr).not.toContain('fatal:');
        return readFileSync(logFile, 'utf8').trim();
      };

      // Important fragment folded via a 2-parent merge commit must also trigger immediate soak dispatch,
      // and a fragment deleted only on parent 1 (still in parent 2) must not emit git fatal stderr.
      git('checkout', '-q', routineRelSha);
      git('checkout', '-q', '-b', 'merge-base-rel');
      mkdirSync(join(repo, 'changelog.d'), { recursive: true });
      writeFileSync(join(repo, 'changelog.d/merge-sec.md'), '---\nimportant: data-loss\n---\n**Merge security fix.**\n');
      writeFileSync(join(repo, 'changelog.d/old-p2.md'), '**Old fragment.**\n');
      git('add', 'changelog.d/merge-sec.md', 'changelog.d/old-p2.md');
      git('commit', '-q', '-m', 'Add fragments before merge release');
      git('checkout', '-q', '-b', 'rel-branch');
      git('rm', '-q', 'changelog.d/merge-sec.md');
      writeFileSync(join(repo, 'VERSION'), '0.60.803.0\n');
      git('add', 'VERSION');
      git('commit', '-q', '-m', 'Fold important fragment on release branch');
      git('checkout', '-q', 'merge-base-rel');
      git('rm', '-q', 'changelog.d/old-p2.md');
      git('commit', '-q', '-m', 'Drop old-p2.md on first-parent line before merge');
      git('merge', '--no-ff', '-q', '-m', 'Merge release v0.60.803.0', 'rel-branch');
      const mergeImportantRelSha = git('rev-parse', 'HEAD');

      expect(runGate(routineRelSha, '0.60.801.0', [])).toBe('');
      expect(runGate(importantRelSha, '0.60.802.0', [])).toBe('workflow run production-soak.yml -R owner-example/repo-example --ref v0.60.802.0');
      expect(runGate(mergeImportantRelSha, '0.60.803.0', [])).toBe('workflow run production-soak.yml -R owner-example/repo-example --ref v0.60.803.0');
      expect(runGate(routineRelSha, '0.60.801.0', [10], routinePrSha)).toBe('workflow run production-soak.yml -R owner-example/repo-example --ref v0.60.801.0');
      // Transient search/issues API failure must conservatively dispatch soak instead of silently skipping.
      expect(runGate(routineRelSha, '0.60.801.0', [], '', true)).toBe('workflow run production-soak.yml -R owner-example/repo-example --ref v0.60.801.0');

      // Large (>100 KiB) important fragment must not trigger SIGPIPE under pipefail when awk finishes frontmatter.
      git('checkout', '-q', routineRelSha);
      git('checkout', '-q', '-b', 'large-frag-rel');
      mkdirSync(join(repo, 'changelog.d'), { recursive: true });
      writeFileSync(join(repo, 'changelog.d/large-sec.md'), '---\nimportant: security\n---\n' + 'x'.repeat(130_000) + '\n');
      git('add', 'changelog.d/large-sec.md');
      git('commit', '-q', '-m', 'Add large important fragment');
      git('rm', '-q', 'changelog.d/large-sec.md');
      writeFileSync(join(repo, 'VERSION'), '0.60.804.0\n');
      git('add', 'VERSION');
      git('commit', '-q', '-m', 'Release v0.60.804.0');
      const largeImportantSha = git('rev-parse', 'HEAD');
      expect(runGate(largeImportantSha, '0.60.804.0', [])).toBe('workflow run production-soak.yml -R owner-example/repo-example --ref v0.60.804.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('what a release runs never comes from the shared Actions cache', () => {
  // Any master run can write that cache, on any runner, and a restore trusts what it finds.
  test.each(['release.yml', 'promote-stable.yml', 'stable-daily.yml'])('%s downloads Bun and its packages fresh', (file) => {
    type Step = { uses?: string; with?: Record<string, unknown> };
    const wf = load(readFileSync(join(ROOT, '.github/workflows', file), 'utf8')) as { jobs: Record<string, { steps?: Step[] }> };
    const steps = Object.values(wf.jobs).flatMap((j) => j.steps ?? []);
    const setups = steps.filter((s) => s.uses?.startsWith('oven-sh/setup-bun@'));
    expect(setups.length).toBeGreaterThan(0);
    expect(setups.filter((s) => s.with?.['no-cache'] !== true)).toEqual([]);
    expect(steps.filter((s) => s.uses?.includes('cache') || s.with?.cache !== undefined)).toEqual([]);
  });
});
