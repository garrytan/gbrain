/**
 * Starter-surface MCP adapter for the 18-Papers B1 entity-audit eval (GST-4402).
 *
 * Mirrors gbrain's real MCP --surface starter enforcement via importGbrain:
 *   - treatment-793-starter: exact filterOpsForSurface(operations, 'starter') on v0.60.793.0
 *     (includes find_conflicts and entity_timeline, plus line 8 of buildMcpInstructions).
 *   - baseline-792-starter: exact starter surface minus find_conflicts and entity_timeline
 *     (the v0.60.792.0 starter surface before GST-4628, with buildMcpInstructions omitting line 8).
 *
 * Every tool call dispatches through gbrain's real dispatchToolCall with surface: 'starter' and
 * widenAllowed: false so paramCallable / paramNotOnSurface blocks fullSurfaceOnly parameters
 * (including recall({ include_expired: true }) and recall({ supersessions: true })) with
 * code 'param_not_on_surface', matching real MCP starter clients without allowing session widening.
 */
import type { BrainEngine } from 'gbrain/engine';
import { importGbrain, resolveGbrainUnderTest, type GbrainUnderTest } from '../gbrain-under-test.ts';

export type B1AuditArm = 'baseline-792-starter' | 'treatment-793-starter';

export const B1_VIEW_OPS = ['find_conflicts', 'entity_timeline'] as const;
export const PARAM_NOT_ON_SURFACE_CODE = 'param_not_on_surface';

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties?: false;
  };
  annotations?: Record<string, unknown>;
}

export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

interface GbrainOperationLike {
  name: string;
  description: string;
  params: Record<string, unknown>;
  [key: string]: unknown;
}

interface StarterModules {
  operations: GbrainOperationLike[];
  filterOpsForSurface: (ops: GbrainOperationLike[], surface: 'verbs' | 'starter' | 'full') => GbrainOperationLike[];
  paramCallable: (op: GbrainOperationLike, param: string, surface: 'verbs' | 'starter' | 'full') => boolean;
  paramNotOnSurface: (op: GbrainOperationLike, params: Record<string, unknown>, conn: Record<string, unknown>) => { code: string; message: string } | null;
  buildMcpInstructions: (opts?: Record<string, unknown>) => string;
  buildToolDefs: (ops: GbrainOperationLike[], opts?: { strictParams?: boolean }) => McpToolDef[];
  dispatchToolCall: (engine: BrainEngine, name: string, params: Record<string, unknown> | undefined, opts?: Record<string, unknown>) => Promise<ToolResult>;
}

export interface StarterSurfaceBundle {
  arm: B1AuditArm;
  surface: 'starter';
  gut: GbrainUnderTest;
  ops: GbrainOperationLike[];
  allowedOps: Set<string>;
  toolDefs: McpToolDef[];
  instructions: string;
  modules: StarterModules;
}

async function loadStarterModules(gut: GbrainUnderTest): Promise<StarterModules> {
  const [opsMod, surfMod, hintMod, instrMod, defsMod, dispMod] = await Promise.all([
    importGbrain<{ operations: GbrainOperationLike[] }>(gut, 'src/core/operations.ts'),
    importGbrain<{
      filterOpsForSurface: StarterModules['filterOpsForSurface'];
      paramCallable: StarterModules['paramCallable'];
    }>(gut, 'src/mcp/surface.ts'),
    importGbrain<{ paramNotOnSurface: StarterModules['paramNotOnSurface'] }>(gut, 'src/mcp/hidden-tool-hint.ts'),
    importGbrain<{ buildMcpInstructions: StarterModules['buildMcpInstructions'] }>(gut, 'src/mcp/instructions.ts'),
    importGbrain<{ buildToolDefs: StarterModules['buildToolDefs'] }>(gut, 'src/mcp/tool-defs.ts'),
    importGbrain<{ dispatchToolCall: StarterModules['dispatchToolCall'] }>(gut, 'src/mcp/dispatch.ts'),
  ]);
  return {
    operations: opsMod.operations,
    filterOpsForSurface: surfMod.filterOpsForSurface,
    paramCallable: surfMod.paramCallable,
    paramNotOnSurface: hintMod.paramNotOnSurface,
    buildMcpInstructions: instrMod.buildMcpInstructions,
    buildToolDefs: defsMod.buildToolDefs,
    dispatchToolCall: dispMod.dispatchToolCall,
  };
}

export async function buildStarterSurface(
  arm: B1AuditArm,
  gut: GbrainUnderTest = resolveGbrainUnderTest(null),
): Promise<StarterSurfaceBundle> {
  const modules = await loadStarterModules(gut);
  const starterOps = modules.filterOpsForSurface(modules.operations, 'starter');
  const excluded = arm === 'baseline-792-starter' ? new Set<string>(B1_VIEW_OPS) : new Set<string>();
  const ops = starterOps.filter(op => !excluded.has(op.name));
  const allowedOps = new Set(ops.map(op => op.name));
  const toolDefs = modules.buildToolDefs(ops);
  const instructions = modules.buildMcpInstructions({
    tools: {
      callable: (name: string) => allowedOps.has(name),
    },
  });
  return {
    arm,
    surface: 'starter',
    gut,
    ops,
    allowedOps,
    toolDefs,
    instructions,
    modules,
  };
}

/**
 * Synchronously check whether a call's parameters are allowed on the starter surface, returning
 * gbrain's exact OperationError (code: 'param_not_on_surface') when blocked.
 */
export function checkStarterParams(
  bundle: StarterSurfaceBundle,
  opName: string,
  params: Record<string, unknown>,
): { code: string; message: string } | null {
  if (!bundle.allowedOps.has(opName)) return null;
  const op = bundle.modules.operations.find(o => o.name === opName);
  if (!op) return null;
  return bundle.modules.paramNotOnSurface(op, params, {
    transport: 'stdio',
    surface: bundle.surface,
    ceiling: bundle.surface,
    canWiden: false,
    isCallable: (name: string) => bundle.allowedOps.has(name),
  });
}

/**
 * Execute one tool call through gbrain's real MCP dispatcher under locked starter-surface rules.
 */
export async function dispatchStarterToolCall(
  engine: BrainEngine,
  bundle: StarterSurfaceBundle,
  name: string,
  params: Record<string, unknown> = {},
): Promise<ToolResult> {
  return bundle.modules.dispatchToolCall(engine, name, params, {
    transport: 'stdio',
    sourceId: 'default',
    surface: bundle.surface,
    allowedOps: bundle.allowedOps,
    stdioSurface: {
      readOnly: false,
      widenAllowed: false,
    },
  });
}
