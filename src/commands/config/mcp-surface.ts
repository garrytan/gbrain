import type { GBrainConfig } from '../../core/config.ts';
import { isMcpSurface } from '../../mcp/surface.ts';

/**
 * File-plane setter for `mcp_surface` (read by `gbrain serve` via `loadConfig()`).
 * Validated against the four runtime surfaces so an invalid value never writes
 * silently and a valid value takes effect on the next `gbrain serve` start.
 */
export function setMcpSurfaceConfig(
  cfg: GBrainConfig,
  value: string,
  saveConfig: (cfg: GBrainConfig) => void,
): void {
  const trimmed = value.trim();
  if (!isMcpSurface(trimmed)) {
    console.error(`[config] mcp_surface must be verbs, core, starter or full (got "${value}"); nothing was written.`);
    process.exit(1);
  }
  cfg.mcp_surface = trimmed;
  saveConfig(cfg);
  console.log(`Set mcp_surface = ${trimmed} (file plane: ~/.gbrain/config.json) — restart \`gbrain serve\` to apply`);
}
