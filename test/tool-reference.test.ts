/**
 * D5 — generated MCP tool reference (docs/mcp/TOOL_REFERENCE.md): determinism,
 * exact 1-to-1 coverage of STARTER_OPS (0 missing, 0 stale), live surface &
 * opt-in pack counts, parameter availability labels, drift detection on
 * --check, committed freshness, and CI wiring.
 */

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  TOOL_REFERENCE_PATH,
  formatParamType,
  main,
  renderToolReferenceMarkdown,
} from '../scripts/generate-tool-reference.ts';
import { ARTIFACTS } from '../scripts/regen-all.ts';
import { OPERATION_MANIFEST } from '../src/core/operation-manifest.generated.ts';
import { VERB_NAMES } from '../src/core/verbs.ts';
import {
  CORE_OPS,
  STARTER_CALLABLE_PARAMS,
  STARTER_OPS,
  TOOL_PACK_NAMES,
  TOOL_PACKS,
  filterOpsForSurface,
} from '../src/mcp/surface.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');

describe('renderToolReferenceMarkdown', () => {
  const md = renderToolReferenceMarkdown();

  test('deterministic and timestamp-free', () => {
    expect(renderToolReferenceMarkdown()).toBe(md);
    expect(md).not.toMatch(/\b20\d{2}-\d{2}-\d{2}\b/);
  });

  test('lists every STARTER_OPS tool exactly once with 0 missing and 0 stale tools', () => {
    const headings = [...md.matchAll(/^## \`([^\`]+)\`$/gm)].map((m) => m[1]);
    const expected = [...STARTER_OPS].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(headings).toEqual(expected);
  });

  test('reports exact live surface and opt-in pack counts', () => {
    const nonLocalCount = OPERATION_MANIFEST.filter((o) => !o.localOnly).length;
    expect(md).toContain(`| \`verbs\` | ${VERB_NAMES.length} |`);
    expect(md).toContain(`| \`core\` | ${CORE_OPS.size} |`);
    expect(md).toContain(`| \`starter\` | ${STARTER_OPS.size} |`);
    expect(md).toContain(`| \`full\` | ${nonLocalCount} |`);
    for (const packName of TOOL_PACK_NAMES) {
      const spec = TOOL_PACKS[packName];
      expect(md).toContain(`| \`${spec.name}\` | ${spec.ops.size} |`);
      for (const opName of spec.ops) {
        expect(md).toContain(`\`${opName}\``);
      }
    }
  });

  test('documents every parameter of every starter tool with live availability labels', () => {
    const starterOps = filterOpsForSurface(OPERATION_MANIFEST, 'starter');
    const starterByName = new Map(starterOps.map((o) => [o.name, o]));
    const fullByName = new Map(OPERATION_MANIFEST.map((o) => [o.name, o]));

    for (const opName of STARTER_OPS) {
      const starterOp = starterByName.get(opName)!;
      const fullOp = fullByName.get(opName)!;
      const sectionStart = md.indexOf(`## \`${opName}\``);
      expect(sectionStart).toBeGreaterThan(-1);
      const nextHeading = md.indexOf('\n## `', sectionStart + 1);
      const section = nextHeading >= 0 ? md.slice(sectionStart, nextHeading) : md.slice(sectionStart);

      const advertised = new Set(Object.keys(starterOp.params));
      const callableHidden = STARTER_CALLABLE_PARAMS[opName] ?? {};
      for (const paramName of Object.keys(fullOp.params)) {
        const expectedAvail = advertised.has(paramName)
          ? 'starter'
          : Object.prototype.hasOwnProperty.call(callableHidden, paramName)
            ? 'starter (callable)'
            : 'full only';
        const row = section.split('\n').find((l) => l.startsWith(`| \`${paramName}\``));
        expect(row, `missing param ${opName}.${paramName}`).toBeDefined();
        expect(row).toContain(`| ${expectedAvail} |`);
      }
    }
  });

  test('formatParamType renders unions, arrays, objects, and enums cleanly', () => {
    expect(formatParamType({ type: 'string', enum: ['lean', 'full'], description: '' })).toBe('string (`lean`, `full`)');
    expect(formatParamType({
      type: 'string',
      description: '',
      anyOf: [{ type: 'array', items: { type: 'string', description: '' }, description: '' }, { type: 'string', description: '' }],
    })).toBe('string[] \\| string');
    expect(formatParamType({
      type: 'object',
      description: '',
      properties: { from: { type: 'number', description: '' }, count: { type: 'number', description: '' } },
    })).toBe('object { from, count }');
  });
});

describe('MCP tool reference freshness & drift guard', () => {
  test('committed docs/mcp/TOOL_REFERENCE.md matches fresh render', () => {
    const committed = readFileSync(join(REPO_ROOT, TOOL_REFERENCE_PATH), 'utf8');
    expect(committed).toBe(renderToolReferenceMarkdown());
  });

  test('--check fails on doc drift or registry drift and passes after regeneration', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-tool-ref-'));
    try {
      // Missing file fails --check
      expect(main(['--check'], dir)).toBe(1);

      // Write succeeds and --check passes
      expect(main([], dir)).toBe(0);
      expect(main(['--check'], dir)).toBe(0);

      // Hand-editing docs/mcp/TOOL_REFERENCE.md fails --check
      const outPath = join(dir, TOOL_REFERENCE_PATH);
      writeFileSync(outPath, readFileSync(outPath, 'utf8') + '\nstale line\n');
      expect(main(['--check'], dir)).toBe(1);

      // Regenerating passes --check again
      expect(main([], dir)).toBe(0);
      expect(main(['--check'], dir)).toBe(0);

      // Changing an operation description in the registry fails --check against previous file
      const mutated = OPERATION_MANIFEST.map((op) =>
        op.name === 'whoami' ? { ...op, description: 'Drifted description for test.' } : op,
      );
      expect(main(['--check'], dir, mutated)).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('wired into regen:all (after operation manifest), ci-doc-checks.sh, and run-verify-parallel.sh', () => {
    const names = ARTIFACTS.map((a) => a.name);
    const opIdx = names.indexOf('operation manifest');
    const refIdx = names.indexOf('MCP tool reference (docs/mcp/TOOL_REFERENCE.md)');
    expect(refIdx).toBeGreaterThan(opIdx);
    expect(readFileSync(join(REPO_ROOT, 'scripts/ci-doc-checks.sh'), 'utf8')).toContain('check:tool-reference');
    expect(readFileSync(join(REPO_ROOT, 'scripts/run-verify-parallel.sh'), 'utf8')).toContain('"check:tool-reference"');
  });
});
