/**
 * Regression test for the MCP tool-def extraction (v0.16.0 Lane 1A).
 *
 * Before v0.15 the mapping lived inline in src/mcp/server.ts. After the
 * extraction, buildToolDefs is the single source of truth; the subagent tool
 * registry calls it with a filtered OPERATIONS subset. This test pins the
 * extracted output to the pre-extraction shape byte-for-byte so we don't
 * silently drift the MCP-facing tool schema.
 */

import { describe, test, expect } from 'bun:test';
import { operations } from '../src/core/operations.ts';
import { OPERATION_MANIFEST } from '../src/core/operation-manifest.generated.ts';
import { STARTER_OPS } from '../src/mcp/surface.ts';
import { buildToolDefs, paramDefToSchema, toolAnnotations } from '../src/mcp/tool-defs.ts';
import type { Operation, ParamDef } from '../src/core/operations.ts';

// Reference shape — mirrors the canonical `paramDefToSchema` helper from
// src/mcp/tool-defs.ts. Drift between the helper and this reference fails
// the byte-equality test loudly.
//
// v0.34 update: paramDefToSchema is recursive on `items` so nested
// array-of-arrays preserves the inner shape on the MCP wire. The reference
// below mirrors that recursion. The previous shallow `{ items: { type:
// v.items.type } }` (legacy buildToolDefs) silently dropped nested items
// — explicit fixture assertions below catch the drift class.
//
// `default` is included to match paramDefToSchema; no current op uses
// `default:` at the ParamDef level so the round-trip is unchanged for
// every existing operation, but new ops that add a default get it on the
// wire automatically.
type ParamDefLike = {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array';
  description?: string;
  enum?: string[];
  default?: unknown;
  items?: ParamDefLike;
  required?: boolean;
  properties?: Record<string, ParamDefLike>;
  anyOf?: ParamDefLike[];
};
// #5616 (O-DX-3): object members map to closed `properties` + `required`.
function referenceParamDefToSchema(p: ParamDefLike): Record<string, unknown> {
  if (p.anyOf?.length) {
    return {
      anyOf: p.anyOf.map(branch => referenceParamDefToSchema(branch)),
      ...(p.description ? { description: p.description } : {}),
      ...(p.default !== undefined ? { default: p.default } : {}),
    };
  }
  return {
    type: p.type === 'array' ? 'array' : p.type,
    ...(p.description ? { description: p.description } : {}),
    ...(p.enum ? { enum: p.enum } : {}),
    ...(p.default !== undefined ? { default: p.default } : {}),
    ...(p.items ? { items: referenceParamDefToSchema(p.items) } : {}),
    ...(p.properties ? {
      properties: Object.fromEntries(Object.entries(p.properties).map(([k, v]) => [k, referenceParamDefToSchema(v)])),
      required: Object.entries(p.properties).filter(([, v]) => v.required).map(([k]) => k),
      additionalProperties: false,
    } : {}),
  };
}
function legacyInlineMap(ops: typeof operations) {
  return ops.map(op => ({
    name: op.name,
    description: op.description,
    inputSchema: {
      type: 'object' as const,
      properties: Object.fromEntries(
        Object.entries(op.params).map(([k, v]) => [k, referenceParamDefToSchema(v)]),
      ),
      required: Object.entries(op.params)
        .filter(([, v]) => v.required)
        .map(([k]) => k),
    },
    // MEMORY_VERBS v1: curated ToolAnnotations pass through; #5037 derives
    // read/write hints from explicit `mutating` tags; an untagged op without
    // annotations keeps the exact pre-v1 shape (pinned explicitly below).
    ...(referenceAnnotations(op) ? { annotations: referenceAnnotations(op) } : {}),
    // #13137: the tools that return a whole text, and X's search, declare Claude Code's higher result limit.
    ...(['assemble_evidence', 'get_page', 'fetch', 'get_chunks', 'x_search'].includes(op.name) ? { _meta: { 'anthropic/maxResultSizeChars': 500_000 } } : {}),
  }));
}
function referenceAnnotations(op: (typeof operations)[number]) {
  if (op.annotations) return op.annotations;
  if (op.mutating === true) {
    return {
      readOnlyHint: false,
      ...(typeof op.destructive === 'boolean' ? { destructiveHint: op.destructive } : {}),
      ...(op.idempotent === true ? { idempotentHint: true } : {}),
    };
  }
  if (op.mutating === false) return { readOnlyHint: true };
  return undefined;
}

describe('buildToolDefs', () => {
  test('output equals pre-extraction inline mapping byte-for-byte', () => {
    const extracted = buildToolDefs(operations);
    const inline = legacyInlineMap(operations);
    expect(JSON.stringify(extracted)).toBe(JSON.stringify(inline));
  });

  test('explicit strictParams:false / empty opts stay byte-identical to the default emission (WP3)', () => {
    const base = JSON.stringify(buildToolDefs(operations));
    expect(JSON.stringify(buildToolDefs(operations, {}))).toBe(base);
    expect(JSON.stringify(buildToolDefs(operations, { strictParams: false }))).toBe(base);
  });

  test('ops without annotations or a mutating tag keep the pre-annotations shape exactly (no annotations key; none exist today)', () => {
    const extracted = buildToolDefs(operations);
    for (const def of extracted) {
      const op = operations.find(o => o.name === def.name)!;
      if (!op.annotations && op.mutating === undefined) {
        expect('annotations' in def).toBe(false);
        expect(Object.keys(def)).toEqual(['name', 'description', 'inputSchema']);
      }
    }
  });

  test('#5037: annotations derive conservatively from the required mutating/idempotent tags', () => {
    const base = { name: 'x', description: 'x', params: {}, handler: async () => null, outputRedaction: 'no_stored_text' } as const;
    expect(toolAnnotations({ ...base, scope: 'read', mutating: false })).toEqual({ readOnlyHint: true });
    expect(toolAnnotations({ ...base, scope: 'admin', mutating: false, idempotent: true })).toEqual({ readOnlyHint: true });
    expect(toolAnnotations({ ...base, scope: 'read' })).toBeUndefined();
    expect(toolAnnotations({ ...base, scope: 'write', mutating: true })).toEqual({ readOnlyHint: false });
    expect(toolAnnotations({ ...base, scope: 'write', mutating: true, destructive: false })).toEqual({ readOnlyHint: false, destructiveHint: false });
    expect(toolAnnotations({ ...base, scope: 'write', mutating: true, destructive: true })).toEqual({ readOnlyHint: false, destructiveHint: true });
    expect(toolAnnotations({ ...base, scope: 'write', mutating: true, destructive: false, idempotent: true })).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(toolAnnotations({ ...base, scope: 'write', mutating: true, idempotent: true })).toEqual({ readOnlyHint: false, idempotentHint: true });
    expect(toolAnnotations({ ...base, mutating: true, annotations: { title: 'curated', idempotentHint: true } })).toEqual({ title: 'curated', idempotentHint: true });
    const defs = new Map(buildToolDefs(operations).map(def => [def.name, def]));
    expect(defs.get('put_page')?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(defs.get('submit_job')?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
    expect(defs.get('delete_page')?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(defs.get('recall')?.annotations?.readOnlyHint).toBe(true);
    for (const name of ['get_page', 'fetch', 'list_pages', 'search', 'query', 'assemble_evidence', 'search_modes', 'get_links', 'traverse_graph']) {
      expect({ name, readOnlyHint: defs.get(name)?.annotations?.readOnlyHint }).toEqual({ name, readOnlyHint: true });
    }
    for (const op of operations) {
      if (op.mutating === true && !op.annotations) expect(defs.get(op.name)?.annotations?.readOnlyHint).toBe(false);
    }
  });

  test('preserves operation count', () => {
    expect(buildToolDefs(operations).length).toBe(operations.length);
  });

  test('accepts an arbitrary Operation subset (for subagent tool registry)', () => {
    const subset = operations.slice(0, 3);
    const defs = buildToolDefs(subset);
    expect(defs.length).toBe(3);
    expect(defs.map(d => d.name)).toEqual(subset.map(o => o.name));
  });

  test('empty input returns empty array', () => {
    expect(buildToolDefs([])).toEqual([]);
  });

  test('every def has object inputSchema with properties + required array', () => {
    for (const def of buildToolDefs(operations)) {
      expect(def.inputSchema.type).toBe('object');
      expect(typeof def.inputSchema.properties).toBe('object');
      expect(Array.isArray(def.inputSchema.required)).toBe(true);
    }
  });

  test('put_page warns that content is a whole-page replacement and requires a canonical read first', () => {
    const putPage = buildToolDefs(operations).find(def => def.name === 'put_page');
    expect(putPage).toBeDefined();

    expect(putPage!.description).toContain('expected_revision');
    expect(putPage!.description).toContain('request_id');
    const content = putPage!.inputSchema.properties.content as { description?: string };
    for (const description of [putPage!.description, content.description]) {
      expect(description?.toLowerCase()).toContain('complete');
      expect(description).toContain('get_page');
      expect(description).toContain('include_content:true');
    }
  });

  test('GBRAIN_MCP_INSTRUCTIONS carries the same put_page contract phrases (triple-home tie)', async () => {
    // The whole-page-replacement contract lives in THREE client-visible homes:
    // the put_page tool description, its content-param description (both
    // pinned above), and the initialize-handshake instructions. A client that
    // reads only the instructions must get the same guidance — this ties the
    // third home to the same phrase set so they cannot drift apart.
    const { GBRAIN_MCP_INSTRUCTIONS } = await import('../src/mcp/instructions.ts');
    for (const phrase of [
      'REPLACES the entire page',
      'not a partial edit',
      'get_page',
      'include_content:true',
    ]) {
      expect(GBRAIN_MCP_INSTRUCTIONS).toContain(phrase);
    }
  });

  test('delete_page / restore_page descriptions disclose the on-disk file side effect (#4829)', async () => {
    // delete_page unlinks the page's markdown file from the source working tree
    // (#4022, so a sync can't resurrect it) and restore_page re-renders it.
    // op.description is the single home for the MCP tool def, `gbrain delete
    // --help`, and the TOOL_CATALOG cell (first sentence only) — so the side
    // effect must be in the description AND lead it.
    const { firstSentence } = await import('../src/mcp/tool-catalog.ts');
    const defs = buildToolDefs(operations);
    const del = defs.find(def => def.name === 'delete_page');
    const restore = defs.find(def => def.name === 'restore_page');
    expect(del).toBeDefined();
    expect(restore).toBeDefined();

    expect(del!.description).toMatch(/markdown file/);
    expect(del!.description).toContain('local_path');
    expect(del!.description).toContain('restore_page');
    expect(firstSentence(del!.description)).toMatch(/\bfile\b/);

    expect(restore!.description).toMatch(/\bfile\b/);
  });
});

// ---------------------------------------------------------------------------
// WP3 (D14.1) — strictParams emission state.
//
// With mcp.strict_params = 'reject' the transports build schemas that CLOSE
// the property set (`additionalProperties: false`); the two dispatch-level
// passthrough keys (`_meta`, `dry_run`) must then be DECLARED so
// schema-validating clients (Gemini strict, OpenAI structured outputs) don't
// strip them from arguments. Both emission states are pinned here; the
// default state's byte-identity is pinned above.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// #5952 (#5037), ported to the agent-contract rule: hints derive from the
// required `mutating`/`idempotent` tags, not from scope.
// ---------------------------------------------------------------------------

describe('default ToolAnnotations (#5952, ported)', () => {
  const defs = new Map(buildToolDefs(operations).map(d => [d.name, d]));
  const synthetic = (name: string, extra: Partial<Operation>): Operation => ({
    name,
    description: `${name} test op`,
    params: {},
    handler: async () => null,
    outputRedaction: 'no_stored_text',
    ...extra,
  });

  test('writes never carry readOnlyHint: true', () => {
    for (const name of ['put_page', 'delete_page', 'add_link', 'submit_job']) {
      expect(defs.get(name)!.annotations?.readOnlyHint, name).toBe(false);
    }
  });

  test('a read-scoped op that declares mutating is never marked read-only', () => {
    const readScopedWriters = operations.filter(o => o.scope === 'read' && o.mutating === true);
    expect(readScopedWriters.map(o => o.name)).toContain('think');
    for (const op of readScopedWriters) {
      expect(defs.get(op.name)!.annotations?.readOnlyHint, op.name).not.toBe(true);
    }
  });

  test('an untagged synthetic op stays unannotated', () => {
    const [write, read] = buildToolDefs([synthetic('w', { scope: 'write' }), synthetic('r', { scope: 'read', mutating: false })]);
    expect('annotations' in write).toBe(false);
    expect(read.annotations).toEqual({ readOnlyHint: true });
  });

  test("an op's own annotations win verbatim, with nothing merged in", () => {
    const [def] = buildToolDefs([synthetic('r', { scope: 'read', mutating: false, annotations: { title: 'custom' } })]);
    expect(def.annotations).toEqual({ title: 'custom' });
    expect(defs.get('forget')!.annotations).toEqual(operations.find(o => o.name === 'forget')!.annotations!);
  });

  test('every derived readOnlyHint sits on a non-mutating op', () => {
    for (const def of defs.values()) {
      const op = operations.find(o => o.name === def.name)!;
      if (op.annotations || def.annotations?.readOnlyHint !== true) continue;
      expect(op.mutating, def.name).toBe(false);
    }
  });

  test('GST-4935: every mutating op emits an explicit boolean destructiveHint matching op.destructive; read-only ops omit it', () => {
    const missingMutating: string[] = [];
    const mismatchedMutating: string[] = [];
    const badReadOnly: string[] = [];
    for (const op of operations) {
      const ann = defs.get(op.name)?.annotations;
      if (op.mutating === true) {
        if (typeof ann?.destructiveHint !== 'boolean') missingMutating.push(op.name);
        else if (ann.destructiveHint !== op.destructive) mismatchedMutating.push(op.name + ': ann=' + String(ann.destructiveHint) + ' op=' + String(op.destructive));
      } else {
        if (ann?.readOnlyHint !== true || ann?.destructiveHint !== undefined) {
          badReadOnly.push(op.name + ': ' + JSON.stringify(ann));
        }
      }
    }
    expect(missingMutating).toEqual([]);
    expect(mismatchedMutating).toEqual([]);
    expect(badReadOnly).toEqual([]);
  });

  test('GST-5199: routine versioned/additive memory writes emit destructiveHint: false; genuinely destructive ops emit true (live + manifest)', () => {
    const manifestDefs = new Map(buildToolDefs(OPERATION_MANIFEST).map(d => [d.name, d]));
    const expectedTrue = [
      'delete_page', 'purge_deleted_pages', 'forget', 'forget_fact', 'purge_fact',
      'unpurge_page', 'delete_skill', 'prune_skill_revisions', 'sources_remove',
      'remove_tag', 'remove_link', 'takes_remove', 'takes_rebuild',
      'entity_identity_unlink', 'extraction_review', 'cancel_write_request',
      'abort_page_upload', 'cancel_job', 'pause_job', 'unwatch', 'leave_brain',
      'join_brain', 'questions_unpin', 'loops_close', 'loops_mute', 'onboarding_off',
      'revert_version', 'learned_undo', 'log_action', 'put_raw_data', 'file_upload',
      'file_register', 'set_skill_policy', 'set_memory_writeback', 'storage_update',
      'household_add', 'household_mark', 'household_replace', 'sync_brain',
      'submit_job', 'retry_job', 'resume_job', 'replay_job',
      'code_traversal_cache_clear', 'migrate_embeddings', 'schema_apply_mutations',
    ];
    for (const name of expectedTrue) {
      expect(defs.get(name)?.annotations?.destructiveHint, name + ' live destructiveHint').toBe(true);
      expect(manifestDefs.get(name)?.annotations?.destructiveHint, name + ' manifest destructiveHint').toBe(true);
    }
    const expectedFalse = [
      'remember', 'put_page', 'put_pages', 'capture', 'edit_page', 'append_page',
      'request_tools', 'add_link', 'confirm_memory', 'extract_facts', 'extract_entities',
      'commit_page_upload', 'correct', 'think', 'restore_page', 'ontology_propose',
      'questions_pin', 'questions_refresh', 'sources_add', 'put_skill',
      'import_skill_proposal', 'propose_decide', 'connector_sync', 'chronicle_backfill',
      'submit_agent', 'run_onboard', 'takes_update', 'takes_supersede', 'run_skillopt',
      'entity_identity_link', 'sync_brain_skills',
      'add_tag', 'add_timeline_entry', 'promote_guest_note', 'memory_write',
      'memory_propose', 'policy_reserve', 'memory_conversation_mode', 'mute_notice',
      'takes_add', 'takes_resolve', 'storage_register', 'learned_keep', 'loops_unmute',
      'watch_job', 'begin_page_upload', 'upload_page_part', 'rate_answer', 'log_ingest',
    ];
    for (const name of expectedFalse) {
      expect(defs.get(name)?.annotations?.destructiveHint, name + ' live destructiveHint').toBe(false);
      expect(manifestDefs.get(name)?.annotations?.destructiveHint, name + ' manifest destructiveHint').toBe(false);
    }
    for (const name of ['get_page', 'search', 'query', 'recall', 'entity', 'synthesize', 'list_pages', 'whoami', 'context_pack', 'delta']) {
      expect(defs.get(name)?.annotations?.readOnlyHint, name + ' readOnlyHint').toBe(true);
      expect(defs.get(name)?.annotations?.destructiveHint, name + ' destructiveHint').toBeUndefined();
    }
    // Starter surface regression guard: routine memory writes never deadlock behind destructiveHint: true.
    const destructiveStarters = [...STARTER_OPS]
      .filter(name => defs.get(name)?.annotations?.destructiveHint === true)
      .sort();
    expect(destructiveStarters).toEqual(['cancel_job', 'cancel_write_request', 'forget']);
  });
});

describe('buildToolDefs strictParams emission (WP3/D14.1)', () => {
  const strictDefs = buildToolDefs(operations, { strictParams: true });

  test('every strict def closes the schema and declares _meta + dry_run', () => {
    for (const def of strictDefs) {
      expect(def.inputSchema.additionalProperties).toBe(false);
      const props = def.inputSchema.properties as Record<string, { type?: string }>;
      expect(props._meta).toBeDefined();
      expect(props._meta.type).toBe('object');
      expect(props.dry_run).toBeDefined();
      expect(props.dry_run.type).toBe('boolean');
    }
  });

  test('an op with a REAL declared dry_run param keeps its own schema (no clobber)', () => {
    const op = operations.find(o => 'dry_run' in o.params)!;
    expect(op).toBeDefined();
    const def = strictDefs.find(d => d.name === op.name)!;
    const props = def.inputSchema.properties as Record<string, { description?: string }>;
    // The declared param's own description survives; the injected fallback
    // (bare {type:'boolean'}) is only used when the op doesn't declare one.
    expect(props.dry_run.description).toBe(op.params.dry_run.description);
  });

  test('strict mode changes ONLY additionalProperties + the passthrough keys (_meta, dry_run, room)', () => {
    const base = buildToolDefs(operations);
    for (let i = 0; i < base.length; i++) {
      const strict = strictDefs[i];
      const loose = base[i];
      expect(strict.name).toBe(loose.name);
      // Same declared params, byte-identical per-param schemas.
      for (const [k, v] of Object.entries(loose.inputSchema.properties)) {
        expect(JSON.stringify((strict.inputSchema.properties as Record<string, unknown>)[k])).toBe(JSON.stringify(v));
      }
      const extraKeys = Object.keys(strict.inputSchema.properties)
        .filter(k => !(k in loose.inputSchema.properties));
      expect(extraKeys.sort()).toEqual(['_meta', 'dry_run', 'room'].filter(k => !(k in loose.inputSchema.properties)).sort());
      expect(strict.inputSchema.required).toEqual(loose.inputSchema.required);
    }
  });

  test('default emission never carries additionalProperties', () => {
    for (const def of buildToolDefs(operations)) {
      expect('additionalProperties' in def.inputSchema).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// WP3 (T6) — param-description completeness walker.
//
// Every param of every non-localOnly op is an agent-facing contract: a param
// without a description is exactly the "unguessable arg names" consumer
// complaint. localOnly ops are exempt (operator-facing CLI surface). Mirrors
// the findArrayWithoutItems drift-guard pattern below.
// ---------------------------------------------------------------------------

describe('param description completeness (WP3)', () => {
  test('every non-localOnly op param carries a non-empty description', () => {
    const violations: string[] = [];
    for (const op of operations) {
      if (op.localOnly) continue;
      for (const [key, def] of Object.entries(op.params)) {
        if (typeof def.description !== 'string' || def.description.trim() === '') {
          violations.push(`${op.name}.${key}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  // WP4 (amendment 22): every non-localOnly op must carry an `area` — the
  // request_tools catalog groups by it, and an op missing from the central
  // OP_AREAS map in operation-load.ts would silently land in the 'other' bucket.
  // Area NAMES are non-contractual; presence is not.
  test('every non-localOnly op carries a non-empty area (WP4)', () => {
    const violations: string[] = [];
    for (const op of operations) {
      if (op.localOnly) continue;
      if (typeof op.area !== 'string' || op.area.trim() === '') {
        violations.push(op.name);
      }
    }
    expect(violations).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Structural array-items guard (v0.34 fix wave).
//
// JSON Schema strict-mode validators (Gemini Pro strict, OpenAI structured
// outputs) reject `type: 'array'` without `items`. Pre-v0.34 this happened
// in production: `extract_facts.entity_hints` and `handle_to_tweet`'s
// `candidates` both shipped as bare arrays.
//
// This recursive guard walks every tool def's inputSchema and fails the
// suite with a property path if any array lacks `items.type`. Drift-proof
// against future ops adding bare arrays.
// ---------------------------------------------------------------------------

interface SchemaNode {
  type?: unknown;
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode;
  anyOf?: SchemaNode[];
  [k: string]: unknown;
}

function findArrayWithoutItems(node: SchemaNode, path: string[]): string[] {
  const violations: string[] = [];
  if (node && typeof node === 'object') {
    if (node.type === 'array') {
      if (!node.items || typeof node.items !== 'object') {
        violations.push(`${path.join('.') || '<root>'} (array missing items)`);
      } else if (!('type' in node.items)) {
        violations.push(`${path.join('.') || '<root>'}.items (items missing type)`);
      } else {
        violations.push(...findArrayWithoutItems(node.items, [...path, 'items']));
      }
    }
    if (node.properties && typeof node.properties === 'object') {
      for (const [k, child] of Object.entries(node.properties)) {
        violations.push(...findArrayWithoutItems(child as SchemaNode, [...path, k]));
      }
    }
    if (node.items && typeof node.items === 'object' && node.type !== 'array') {
      violations.push(...findArrayWithoutItems(node.items, [...path, 'items']));
    }
    if (Array.isArray(node.anyOf)) {
      node.anyOf.forEach((branch, i) => {
        violations.push(...findArrayWithoutItems(branch, [...path, `anyOf[${i}]`]));
      });
    }
  }
  return violations;
}

describe('paramDefToSchema structural guard', () => {
  test('every operation inputSchema array has items.type set (no bare arrays)', () => {
    const allViolations: string[] = [];
    for (const def of buildToolDefs(operations)) {
      const v = findArrayWithoutItems(def.inputSchema as SchemaNode, [def.name]);
      allViolations.push(...v);
    }
    expect(allViolations).toEqual([]);
  });

  test('extract_facts.entity_hints declares items.type as string', () => {
    const def = buildToolDefs(operations).find(d => d.name === 'extract_facts');
    expect(def).toBeDefined();
    const eh = (def!.inputSchema.properties as Record<string, SchemaNode>).entity_hints;
    expect(eh.type).toBe('array');
    expect(eh.items).toBeDefined();
    expect((eh.items as SchemaNode).type).toBe('string');
  });

  test('paramDefToSchema recursively propagates nested items.items.type', () => {
    // Synthetic ParamDef: array-of-arrays-of-strings. No current op uses
    // this shape, so this test pins the contract for future ops and proves
    // the helper recurses (closes the v0.32 nested-drop bug class).
    const nested: ParamDef = {
      type: 'array',
      items: {
        type: 'array',
        items: { type: 'string' },
      },
    };
    const schema = paramDefToSchema(nested) as SchemaNode;
    expect(schema.type).toBe('array');
    expect((schema.items as SchemaNode).type).toBe('array');
    expect(((schema.items as SchemaNode).items as SchemaNode).type).toBe('string');
  });

  test('paramDefToSchema preserves description on nested items', () => {
    const p: ParamDef = {
      type: 'array',
      description: 'outer',
      items: {
        type: 'string',
        description: 'inner',
      },
    };
    const schema = paramDefToSchema(p) as SchemaNode;
    expect(schema.description).toBe('outer');
    expect((schema.items as SchemaNode).description).toBe('inner');
  });
});
