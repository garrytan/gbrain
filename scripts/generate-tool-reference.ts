#!/usr/bin/env bun
/**
 * Generate docs/mcp/TOOL_REFERENCE.md from the live MCP registry
 * (OPERATION_MANIFEST, VERB_NAMES, CORE_OPS, STARTER_OPS,
 * STARTER_CALLABLE_PARAMS, and TOOL_PACKS).
 *
 *   bun scripts/generate-tool-reference.ts           write docs/mcp/TOOL_REFERENCE.md
 *   bun scripts/generate-tool-reference.ts --check   read-only: exit 1 when committed doc is stale
 *
 * Deterministic and config-independent: no timestamps, stable ASCII sorting.
 * Every starter tool appears with a `## \`<name>\`` heading (preserving
 * `#recall`, `#remember`, `#get_page` anchors) and every parameter is labeled
 * with its live availability (`starter`, `starter (callable)`, or `full only`).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { OPERATION_MANIFEST } from '../src/core/operation-manifest.generated.ts';
import type { OperationMeta, ParamDef } from '../src/core/ops/contract.ts';
import { VERB_NAMES } from '../src/core/verbs.ts';
import {
  CORE_OPS,
  STARTER_CALLABLE_PARAMS,
  STARTER_OPS,
  TOOL_PACK_NAMES,
  TOOL_PACKS,
  filterOpsForSurface,
} from '../src/mcp/surface.ts';
import { toolAnnotations } from '../src/mcp/tool-defs.ts';

export const TOOL_REFERENCE_PATH = 'docs/mcp/TOOL_REFERENCE.md';

function asciiCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function escapeCell(text: string): string {
  return text.replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');
}

function codeSpan(text: string): string {
  return '`' + text + '`';
}

function formatSimpleType(p: ParamDef): string {
  if (p.anyOf?.length) {
    return p.anyOf.map(formatSimpleType).join(' | ');
  }
  if (p.type === 'array') {
    const itemType = p.items ? formatSimpleType(p.items) : 'unknown';
    return itemType.includes(' ') ? `Array<${itemType}>` : `${itemType}[]`;
  }
  if (p.type === 'object' && p.properties) {
    const keys = Object.keys(p.properties);
    return keys.length ? `object { ${keys.join(', ')} }` : 'object';
  }
  if (p.enum?.length) {
    return `${p.type} (${p.enum.map((v) => codeSpan(v)).join(', ')})`;
  }
  return p.type;
}

export function formatParamType(p: ParamDef): string {
  return escapeCell(formatSimpleType(p));
}

function formatHints(op: OperationMeta): string {
  const ann = toolAnnotations(op);
  if (!ann) return 'none';
  const tags: string[] = [];
  if (ann.readOnlyHint === true) tags.push('read-only');
  else if (ann.readOnlyHint === false) tags.push('mutating');
  if (ann.destructiveHint === true) tags.push('destructive');
  if (ann.idempotentHint === true) tags.push('idempotent');
  return tags.length ? tags.join(', ') : 'none';
}

const VERB_NAME_SET: ReadonlySet<string> = new Set(VERB_NAMES);

function formatSurfaces(name: string): string {
  const surfaces: string[] = [];
  if (VERB_NAME_SET.has(name)) surfaces.push(codeSpan('verbs'));
  if (CORE_OPS.has(name)) surfaces.push(codeSpan('core'));
  if (STARTER_OPS.has(name)) surfaces.push(codeSpan('starter'));
  surfaces.push(codeSpan('full'));
  return surfaces.join(', ');
}

export function renderToolReferenceMarkdown(ops: readonly OperationMeta[] = OPERATION_MANIFEST): string {
  const nonLocalOps = ops.filter((op) => !op.localOnly);
  const fullByName = new Map(nonLocalOps.map((op) => [op.name, op]));
  const verbOps = filterOpsForSurface([...nonLocalOps], 'verbs');
  const coreOps = filterOpsForSurface([...nonLocalOps], 'core');
  const starterOps = filterOpsForSurface([...nonLocalOps], 'starter')
    .slice()
    .sort((a, b) => asciiCompare(a.name, b.name));

  const totalPackTools = TOOL_PACK_NAMES.reduce((sum, name) => sum + TOOL_PACKS[name].ops.size, 0);

  const lines: string[] = [];
  lines.push('# MCP tool reference (starter surface)');
  lines.push('');
  lines.push('<!-- GENERATED FILE — do not edit by hand. -->');
  lines.push('<!-- Source: src/mcp/surface.ts, src/mcp/packs.ts, src/core/operation-manifest.generated.ts -->');
  lines.push('<!-- Regenerate: bun run build:tool-reference (or bun run regen:all) -->');
  lines.push('<!-- Freshness-guarded by bun run check:tool-reference (scripts/ci-doc-checks.sh and bun run verify). -->');
  lines.push('');
  lines.push(
    `Complete reference for all **${starterOps.length} starter-surface MCP tools**, generated from the live MCP registry. ` +
    'Served wire descriptions stay compact so connected agents pay a bounded token budget on every turn (`test/mcp-schema-budget.test.ts` pins the starter list at 25,000 characters); ' +
    'this page lists every starter tool, its surface membership, annotations, and complete parameter availability.',
  );
  lines.push('');
  lines.push(
    'Starter schemas advertise the common parameters (`starter`). A few additional parameters (`starter (callable)`) are omitted from the advertised schema to save tokens but accepted at dispatch. ' +
    'Passing any `full only` parameter on `starter` fails with `param_not_on_surface`; call `request_tools { tools: ["name"] }` for full schemas or `request_tools { pack: "<name>" }` to load an opt-in domain pack.',
  );
  lines.push('');
  lines.push(
    'Search and query rows are lean for remote callers by default; see [Search and query result rows](README.md#search-and-query-result-rows). ' +
    'Pass `fields: "full"` on `search` or `query` for full diagnostics, and `include_meta: true` on `entity`, `search`, `query`, or `recall` for full cards and diagnostic `_meta` (see [MCP `_meta` channels](../protocol/MCP_META_CHANNELS.md)).',
  );
  lines.push('');
  lines.push('## MCP surfaces');
  lines.push('');
  lines.push('| Surface | Tools | Purpose |');
  lines.push('| --- | ---: | --- |');
  lines.push(`| ${codeSpan('verbs')} | ${verbOps.length} | Frozen [MEMORY_VERBS v1](../protocol/MEMORY_VERBS_v1.md) quickstart verbs only. |`);
  lines.push(`| ${codeSpan('core')} | ${coreOps.length} | Pure memory tools (<5K tokens, Codex default; no ${codeSpan('request_tools')}). |`);
  lines.push(`| ${codeSpan('starter')} | ${starterOps.length} | Daily-driver memory tools plus ${codeSpan('request_tools')} discovery (documented below). |`);
  lines.push(`| ${codeSpan('full')} | ${nonLocalOps.length} | Every remote-callable operation, including ${codeSpan('search_exact')}, ${codeSpan('append_page')}, and upload sessions (see [MCP tool catalog](../TOOL_CATALOG.md)). |`);
  lines.push('');
  lines.push('## Opt-in packs');
  lines.push('');
  lines.push(`Load any of the ${TOOL_PACK_NAMES.length} domain packs (${totalPackTools} tools total) into a ${codeSpan("starter")} session with ${codeSpan('request_tools { pack: "<name>" }')} without widening to ${codeSpan("full")}:`);
  lines.push('');
  lines.push('| Pack | Tools | Summary | Operations |');
  lines.push('| --- | ---: | --- | --- |');
  for (const packName of TOOL_PACK_NAMES) {
    const spec = TOOL_PACKS[packName];
    const packOpList = [...spec.ops].sort(asciiCompare);
    lines.push(`| ${codeSpan(spec.name)} | ${packOpList.length} | ${escapeCell(spec.summary)} | ${packOpList.map((n) => codeSpan(n)).join(', ')} |`);
  }
  lines.push('');

  for (const starterOp of starterOps) {
    const fullOp = fullByName.get(starterOp.name) ?? starterOp;
    const advertisedParams = new Set(Object.keys(starterOp.params));
    const callableHidden = STARTER_CALLABLE_PARAMS[starterOp.name] ?? {};
    const scopes = [fullOp.scope ?? 'read', ...(fullOp.requiredScopes ?? [])].join(' + ');

    lines.push(`## ${codeSpan(starterOp.name)}`);
    lines.push('');
    lines.push(
      `**Surfaces:** ${formatSurfaces(starterOp.name)} · **Scope:** ${codeSpan(scopes)} · ` +
      `**Area:** ${codeSpan(fullOp.area ?? 'other')} · **Hints:** ${formatHints(fullOp)}`,
    );
    lines.push('');
    lines.push(fullOp.description.replace(/\s+/g, ' ').trim());
    lines.push('');

    const paramEntries = Object.entries(fullOp.params);
    if (paramEntries.length === 0) {
      lines.push('_No parameters._');
      lines.push('');
      continue;
    }

    lines.push('| Parameter | Type | Availability | Guidance |');
    lines.push('| --- | --- | --- | --- |');
    for (const [paramName, paramDef] of paramEntries) {
      const nameCell = paramDef.required ? `${codeSpan(paramName)} (required)` : codeSpan(paramName);
      const typeCell = formatParamType(paramDef);
      const availCell = advertisedParams.has(paramName)
        ? 'starter'
        : Object.prototype.hasOwnProperty.call(callableHidden, paramName)
          ? 'starter (callable)'
          : 'full only';
      let guidance = (paramDef.description ?? '').replace(/\s+/g, ' ').trim();
      if (paramDef.default !== undefined) {
        const defStr = JSON.stringify(paramDef.default);
        if (!guidance.toLowerCase().includes('default')) {
          guidance = guidance ? `${guidance} Default: ${codeSpan(defStr)}.` : `Default: ${codeSpan(defStr)}.`;
        }
      }
      lines.push(`| ${nameCell} | ${typeCell} | ${availCell} | ${escapeCell(guidance || '—')} |`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

export function main(
  argv: string[],
  root = resolve(import.meta.dir, '..'),
  ops: readonly OperationMeta[] = OPERATION_MANIFEST,
): number {
  const rendered = renderToolReferenceMarkdown(ops);
  const outPath = join(root, TOOL_REFERENCE_PATH);

  if (argv.includes('--check')) {
    if (existsSync(outPath) && readFileSync(outPath, 'utf8') === rendered) {
      console.log(`✓ ${TOOL_REFERENCE_PATH} is fresh`);
      return 0;
    }
    console.error(`FAIL: ${TOOL_REFERENCE_PATH} is stale or missing.`);
    console.error('Fix:  bun run build:tool-reference (or bun run regen:all), then commit it.');
    return 1;
  }

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, rendered, 'utf8');
  console.log(`Wrote ${outPath} (${rendered.length} bytes, ${rendered.split('\n').length} lines).`);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
