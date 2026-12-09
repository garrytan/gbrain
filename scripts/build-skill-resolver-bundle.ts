#!/usr/bin/env bun
/**
 * Build the skill resolver library (src/core/skills/resolver/index.ts) as
 * one dependency-free ES module for Node adapters: the release asset
 * gbrain-skill-resolver.mjs and its .sha256 (docs/guides/skill-resolver.md#library).
 * Same builder as `gbrain skills library` (src/commands/skill-resolver-library.ts).
 *
 * Usage: bun scripts/build-skill-resolver-bundle.ts --out <file.mjs> [--smoke]
 * Writes <file.mjs>.sha256 beside it (sha256sum format). --smoke imports the
 * bundle with node, builds a catalog from JSON and the bundled catalog in a
 * scratch home, resolves one turn, builds one catalog on a worker thread
 * (the bundle is its own worker entry) and resolves it through a warm handle,
 * and exits 1 on any failure.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { buildResolverLibrary } from '../src/commands/skill-resolver-library.ts';
import { VERSION } from '../src/version.ts';

const args = process.argv.slice(2);
const at = args.indexOf('--out');
if (at < 0 || !args[at + 1]) { console.error('Usage: bun scripts/build-skill-resolver-bundle.ts --out <file.mjs> [--smoke]'); process.exit(2); }
const out = resolve(args[at + 1]!);
const built = await buildResolverLibrary(out);
writeFileSync(`${out}.sha256`, `${built.sha256}  ${basename(out)}\n`);
console.log(`built ${out} sha256 ${built.sha256}`);
if (args.includes('--smoke')) {
  const home = mkdtempSync(join(tmpdir(), 'skres-bundle-'));
  try {
    const probe = join(home, 'probe.mjs');
    writeFileSync(probe, [
      `const m = await import(${JSON.stringify(out)});`,
      `const home = ${JSON.stringify(join(home, 'home'))};`,
      "await m.buildSkillIndex({ catalog: 'c', fromJson: JSON.stringify([{ id: 'x:deploy', name: 'deploy', description: 'Ship a service to production' }]), fromJsonStdin: true }, { home });",
      "const b = await m.buildSkillIndex({ catalog: 'gb', bundled: true }, { home });",
      "const t = await m.resolveSkills({ message: 'deploy the service', session_id: 's1' }, { home, catalogs: ['c'] });",
      "if (t.output.suggestions[0]?.id !== 'x:deploy' || t.output.suggestions[0]?.match_strength !== 'name' || b.catalog.skill_count < 1) { console.error(JSON.stringify(t.output)); process.exit(1); }",
      "if (!(await m.commitSessionAsync(home, t.pending.key, t.pending.delta))) { console.error('commitSessionAsync did not commit'); process.exit(1); }",
      `if (m.GBRAIN_VERSION !== ${JSON.stringify(VERSION)}) { console.error('GBRAIN_VERSION ' + m.GBRAIN_VERSION); process.exit(1); }`,
      "if (typeof m.noteActivated !== 'function' || !(await m.noteActivated(home, 'x:deploy', 'openclaw'))) { console.error('noteActivated failed'); process.exit(1); }",
      "const off = await m.buildSkillIndexOffThread({ catalog: 'w', fromJson: JSON.stringify([{ id: 'x:invoice', name: 'invoice', description: 'Draft an invoice for a customer' }]), fromJsonStdin: true }, { home });",
      "const offBundled = await m.buildSkillIndexOffThread({ catalog: 'gb-off', bundled: true }, { home });",
      "const bad = await m.buildSkillIndexOffThread({ catalog: '../w', fromJson: '[]', fromJsonStdin: true }, { home }).then(() => null, e => e);",
      "if (!(bad instanceof m.ResolverError) || bad.code !== 'skill_catalog_unknown' || !bad.fix.suggestion) { console.error('off-thread error ' + String(bad)); process.exit(1); }",
      "const h = m.openCatalog(['w'], { home });",
      "const w = await h.resolve({ message: 'draft an invoice' });",
      "h.close();",
      "if (off.catalog.skill_count !== 1 || offBundled.catalog.skill_count !== b.catalog.skill_count || w.output.suggestions[0]?.id !== 'x:invoice') { console.error(JSON.stringify({ w: w.output, offBundled: offBundled.catalog.skill_count })); process.exit(1); }",
      "console.log(JSON.stringify({ node: process.version, gbrain_version: m.GBRAIN_VERSION, bundled_skills: b.catalog.skill_count, off_thread_bundled: offBundled.catalog.skill_count, top: t.output.suggestions[0].id, off_thread: off.catalog.name, warm_top: w.output.suggestions[0].id }));",
    ].join('\n'));
    const run = Bun.spawnSync(['node', probe], { stdout: 'pipe', stderr: 'pipe', cwd: home });
    process.stdout.write(run.stdout.toString());
    if (run.exitCode !== 0) { console.error(run.stderr.toString()); process.exit(1); }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
