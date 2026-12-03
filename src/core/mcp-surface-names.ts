/**
 * Dependency-free MCP tool surface names and guard.
 *
 * Kept separate from src/mcp/surface.ts so core/grants and core/minions can
 * validate surface values at runtime without pulling src/mcp/surface.ts into
 * an initialization cycle with src/core/ops/jobs.ts.
 */
export const MCP_SURFACES = ['verbs', 'core', 'starter', 'full'] as const;
export type McpSurface = (typeof MCP_SURFACES)[number];

export function isMcpSurface(v: unknown): v is McpSurface {
  return v === 'verbs' || v === 'core' || v === 'starter' || v === 'full';
}
