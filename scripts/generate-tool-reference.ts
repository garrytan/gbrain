#!/usr/bin/env bun
/**
 * Generate docs/mcp/TOOL_REFERENCE.md from the live MCP registry
 * (OPERATION_MANIFEST, VERB_NAMES, CORE_OPS, STARTER_OPS,
 * STARTER_CALLABLE_PARAMS, STARTER_PARAM_VALUES, STARTER_PARAM_CEILINGS,
 * TOOL_PACKS) merged with curated long-form guidance from
 * scripts/tool-reference-notes.json.
 *
 *   bun scripts/generate-tool-reference.ts           write docs/mcp/TOOL_REFERENCE.md
 *   bun scripts/generate-tool-reference.ts --check   read-only: exit 1 when committed doc is stale
 *
 * Deterministic and config-independent: no timestamps, stable ASCII sorting.
 * Every starter tool appears with a `## \`<name>\`` heading (preserving
 * `#recall`, `#remember`, `#get_page` anchors) and every parameter is labeled
 * with its live availability (`starter`, `starter (callable)` with value/ceiling
 * restrictions where applicable, or `full only`).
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
  STARTER_PARAM_CEILINGS,
  STARTER_PARAM_VALUES,
  TOOL_PACK_NAMES,
  TOOL_PACKS,
  filterOpsForSurface,
} from '../src/mcp/surface.ts';
import { toolAnnotations } from '../src/mcp/tool-defs.ts';
import { shownLine } from './lib/check-shown.ts';

export const TOOL_REFERENCE_PATH = 'docs/mcp/TOOL_REFERENCE.md';
export const TOOL_REFERENCE_NOTES_PATH = 'scripts/tool-reference-notes.json';

export interface ToolReferenceNote {
  description?: string;
  params?: Record<string, string>;
}

export type ToolReferenceNotes = Record<string, ToolReferenceNote>;

function asciiCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function escapeCell(text: string): string {
  return text.replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');
}

function codeSpan(text: string): string {
  if (!text.includes('`')) return '`' + text + '`';
  const maxRun = Math.max(...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(maxRun + 1);
  const needsPad = text.startsWith('`') || text.endsWith('`');
  return needsPad ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

function formatSimpleType(p: ParamDef): string {
  if (p.anyOf?.length) {
    return p.anyOf.map(formatSimpleType).join(' | ');
  }
  if (p.type === 'array') {
    const itemType = p.items ? formatSimpleType(p.items) : 'unknown';
    return itemType.includes(' ') ? codeSpan(`Array<${itemType}>`) : `${itemType}[]`;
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

function formatParamType(p: ParamDef): string {
  return escapeCell(formatSimpleType(p));
}

function formatHints(op: OperationMeta): string {
  const ann = toolAnnotations(op);
  const tags: string[] = [];
  if (ann?.readOnlyHint === true) tags.push('read-only');
  else if (ann?.readOnlyHint === false || (ann?.readOnlyHint === undefined && op.mutating === true)) {
    tags.push('mutating');
  }
  if (ann?.destructiveHint === true) tags.push('destructive');
  if (ann?.idempotentHint === true) tags.push('idempotent');
  return tags.length ? tags.join(', ') : 'none';
}

function formatAvailability(
  opName: string,
  paramName: string,
  advertisedParams: ReadonlySet<string>,
  callableHidden: Readonly<Record<string, string>>,
): string {
  if (advertisedParams.has(paramName)) return 'starter';
  if (!Object.prototype.hasOwnProperty.call(callableHidden, paramName)) return 'full only';
  const allowedValues = STARTER_PARAM_VALUES[opName]?.[paramName];
  if (allowedValues && allowedValues.length > 0) {
    const vals = [...allowedValues].sort(asciiCompare).map(codeSpan).join(', ');
    return `starter (callable: ${vals} only)`;
  }
  const ceiling = STARTER_PARAM_CEILINGS[opName]?.[paramName];
  if (ceiling !== undefined) {
    return `starter (callable: ${codeSpan(`<= ${ceiling}`)})`;
  }
  return 'starter (callable)';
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

export function loadToolReferenceNotes(root = resolve(import.meta.dir, '..')): ToolReferenceNotes {
  const notesPath = join(root, TOOL_REFERENCE_NOTES_PATH);
  if (!existsSync(notesPath)) {
    throw new Error(`Missing ${TOOL_REFERENCE_NOTES_PATH} at ${notesPath}.`);
  }
  const parsed: unknown = JSON.parse(readFileSync(notesPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid ${TOOL_REFERENCE_NOTES_PATH}: expected a JSON object keyed by tool name.`);
  }
  for (const [toolName, note] of Object.entries(parsed as Record<string, unknown>)) {
    if (!note || typeof note !== 'object' || Array.isArray(note)) {
      throw new Error(`Invalid entry for "${toolName}" in ${TOOL_REFERENCE_NOTES_PATH}: expected an object.`);
    }
    const obj = note as Record<string, unknown>;
    if (obj.description !== undefined && typeof obj.description !== 'string') {
      throw new Error(`Invalid description for "${toolName}" in ${TOOL_REFERENCE_NOTES_PATH}: expected string.`);
    }
    if (obj.params !== undefined && (!obj.params || typeof obj.params !== 'object' || Array.isArray(obj.params))) {
      throw new Error(`Invalid params for "${toolName}" in ${TOOL_REFERENCE_NOTES_PATH}: expected object.`);
    }
  }
  return parsed as ToolReferenceNotes;
}

export function renderToolReferenceMarkdown(
  ops: readonly OperationMeta[] = OPERATION_MANIFEST,
  notes: ToolReferenceNotes = {},
): string {
  const nonLocalOps = ops.filter((op) => !op.localOnly);
  const fullByName = new Map(nonLocalOps.map((op) => [op.name, op]));
  const verbOps = filterOpsForSurface([...nonLocalOps], 'verbs');
  const coreOps = filterOpsForSurface([...nonLocalOps], 'core');
  const starterOps = filterOpsForSurface([...nonLocalOps], 'starter')
    .slice()
    .sort((a, b) => asciiCompare(a.name, b.name));
  const starterNames = new Set(starterOps.map((op) => op.name));

  // Validate curated notes so stale tool or parameter names fail freshness checks loudly.
  for (const [toolName, note] of Object.entries(notes)) {
    if (!starterNames.has(toolName)) {
      throw new Error(`Stale tool "${toolName}" in ${TOOL_REFERENCE_NOTES_PATH}: not on the live starter surface.`);
    }
    const fullOp = fullByName.get(toolName);
    if (note.params && fullOp) {
      for (const paramName of Object.keys(note.params)) {
        if (!Object.prototype.hasOwnProperty.call(fullOp.params, paramName)) {
          throw new Error(`Stale parameter "${toolName}.${paramName}" in ${TOOL_REFERENCE_NOTES_PATH}: not in OPERATION_MANIFEST.`);
        }
      }
    }
  }

  const totalPackTools = TOOL_PACK_NAMES.reduce((sum, name) => sum + TOOL_PACKS[name].ops.size, 0);

  const lines: string[] = [];
  lines.push('# MCP tool reference (starter surface)');
  lines.push('');
  lines.push('<!-- GENERATED FILE — do not edit by hand. -->');
  lines.push('<!-- Source: src/mcp/surface.ts, src/mcp/packs.ts, src/core/operation-manifest.generated.ts, scripts/tool-reference-notes.json -->');
  lines.push('<!-- Regenerate: bun run build:tool-reference (or bun run regen:all) -->');
  lines.push('<!-- Freshness-guarded by bun run check:tool-reference (scripts/ci-doc-checks.sh and bun run verify). -->');
  lines.push('');
  lines.push(
    `Complete reference for all **${starterOps.length} starter-surface MCP tools**, generated from the live MCP registry and validated curated guidance. ` +
    'Served wire descriptions stay compact so connected agents pay a bounded token budget on every turn (`test/mcp-schema-budget.test.ts` pins the starter list at 25,000 characters); ' +
    'this page lists every starter tool, its surface membership, annotations, complete parameter availability, and full usage guidance.',
  );
  lines.push('');
  lines.push(
    'Parameters marked **starter** are advertised directly on the starter wire schema. ' +
    'Parameters marked **starter (callable)** are omitted from the compact starter schema to save tokens but remain accepted when called on `starter` (any value restriction or ceiling is shown inline). ' +
    'Parameters marked **full only** require widening to the `full` surface via `request_tools`.',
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
  lines.push(`| ${codeSpan('full')} | ${nonLocalOps.length} | Every non-localOnly operation, including ${codeSpan('search_exact')}, ${codeSpan('append_page')}, and upload sessions (see [MCP tool catalog](../TOOL_CATALOG.md)). |`);
  lines.push('');
  lines.push('## Opt-in packs');
  lines.push('');
  lines.push(`Load any of the ${TOOL_PACK_NAMES.length} domain packs (${totalPackTools} tools total) into a stdio ${codeSpan('starter')} session with ${codeSpan('request_tools { pack: "<name>" }')} when ${codeSpan('mcp.allow_session_widen')} is enabled (HTTP clients receive read-only schemas and persist ${codeSpan('surface: "full"')} to widen):`);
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
    const note = notes[starterOp.name];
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
    const description = (note?.description ?? fullOp.description).trim().split(/\n\s*\n/).map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n\n');
    lines.push(description);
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
      const availCell = formatAvailability(starterOp.name, paramName, advertisedParams, callableHidden);
      let guidance = (note?.params?.[paramName] ?? paramDef.description ?? '').replace(/\s+/g, ' ').trim();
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
  notes?: ToolReferenceNotes,
): number {
  const unknownArgs = argv.filter((arg) => arg !== '--check');
  if (unknownArgs.length > 0) {
    console.error('Usage: bun scripts/generate-tool-reference.ts [--check]');
    console.error(`Unknown argument(s): ${unknownArgs.join(' ')}`);
    return 2;
  }

  let resolvedNotes: ToolReferenceNotes;
  try {
    resolvedNotes = notes ?? loadToolReferenceNotes(root);
  } catch (err) {
    console.error(`FAIL: ${(err instanceof Error ? err.message : String(err)).replace(/\s*[\r\n]+\s*/g, ' ')}`);
    return 1;
  }

  const rendered = renderToolReferenceMarkdown(ops, resolvedNotes);
  const outPath = join(root, TOOL_REFERENCE_PATH);

  if (argv.includes('--check')) {
    if (existsSync(outPath) && readFileSync(outPath, 'utf8') === rendered) {
      console.log(`✓ ${TOOL_REFERENCE_PATH} is fresh`);
      return 0;
    }
    console.error(`FAIL: ${TOOL_REFERENCE_PATH} is stale or missing.`);
    console.error('Fix:  bun run build:tool-reference (or bun run regen:all), then commit it.');
    console.error(shownLine('bun run build:tool-reference'));
    return 1;
  }

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, rendered, 'utf8');
  console.log(`Wrote ${outPath} (${rendered.length} bytes, ${rendered.split('\n').length} lines).`);
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
