#!/usr/bin/env bun
/**
 * Assemble and pack the OpenClaw plugin (packages/openclaw-plugin) as one npm tarball:
 *
 *   bun scripts/pack-openclaw-plugin.ts <out-dir>
 *
 * The tool list, the installer, the license and the version come from this checkout, so none of them is kept twice.
 * ClawHub takes three-part versions: GBrain A.B.C.D becomes A.B.(1000*C+D). It publishes nothing.
 */
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { OPERATION_MANIFEST } from '../src/core/operation-manifest.generated.ts';
import { filterOpsForSurface } from '../src/mcp/surface.ts';
import { buildToolDefs } from '../src/mcp/tool-defs.ts';

const REPO = resolve(import.meta.dir, '..');

export function pluginVersion(gbrain: string): string {
  const parts = /^(\d+)\.(\d+)\.(\d+)\.(\d{1,3})$/.exec(gbrain.trim());
  if (!parts) throw new Error(`cannot make a plugin version from GBrain ${gbrain.trim()}`);
  return `${parts[1]}.${parts[2]}.${Number(parts[3]) * 1000 + Number(parts[4])}`;
}

/** OpenClaw closes an object schema that says nothing about its keys for strict providers; `remember`'s batch items are such an object. */
function openObjects(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(openObjects);
  if (schema === null || typeof schema !== 'object') return schema;
  const copy = Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, openObjects(value)]));
  return copy.type === 'object' && !('properties' in copy) && !('additionalProperties' in copy) ? { ...copy, additionalProperties: true } : copy;
}

/** Write the complete package folder and return it. */
export function assemblePlugin(outDir: string): string {
  const dir = join(resolve(outDir), 'package');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cpSync(join(REPO, 'packages/openclaw-plugin'), dir, { recursive: true });
  cpSync(join(REPO, 'scripts/install.sh'), join(dir, 'install.sh'));
  cpSync(join(REPO, 'LICENSE'), join(dir, 'LICENSE'));

  const ops = filterOpsForSurface([...OPERATION_MANIFEST], 'core');
  const callable = new Set(ops.map((op) => op.name));
  const tools = buildToolDefs(ops, { isCallable: (name) => callable.has(name) })
    .map((tool) => ({ ...tool, inputSchema: openObjects(tool.inputSchema) }));
  writeFileSync(join(dir, 'tools.json'), JSON.stringify(tools));

  const version = pluginVersion(readFileSync(join(REPO, 'VERSION'), 'utf8'));
  const names = tools.map((tool) => `gbrain_${tool.name}`);
  const edit = (file: string, extra: Record<string, unknown>) => {
    const path = join(dir, file);
    writeFileSync(path, `${JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), version, ...extra }, null, 2)}\n`);
  };
  edit('package.json', {});
  edit('openclaw.plugin.json', {
    contracts: { tools: names },
    toolMetadata: Object.fromEntries(names.map((name) => [name, { profiles: ['coding', 'messaging'] }])),
  });
  return dir;
}

if (import.meta.main) {
  const out = process.argv[2];
  if (!out) {
    console.error('Usage: bun scripts/pack-openclaw-plugin.ts <out-dir>');
    process.exit(2);
  }
  const dir = assemblePlugin(out);
  const packed = Bun.spawnSync(['npm', 'pack', '--silent', '--ignore-scripts', '--pack-destination', resolve(out)], { cwd: dir, stderr: 'inherit' });
  if (packed.exitCode !== 0) process.exit(1);
  console.log(join(resolve(out), packed.stdout.toString().trim().split('\n').at(-1)!));
}
