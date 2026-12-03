import type { GBrainConfig } from '../../core/config.ts';
import { isMcpSurface } from '../../core/mcp-surface-names.ts';

/**
 * File-plane setter for `mcp_surface` (read by `gbrain serve` via `loadConfig()`).
 * Refuses when a mounted brain is selected so a mount command never changes the
 * host's `~/.gbrain/config.json`, and validates against the four runtime surfaces.
 */
export function setMcpSurfaceConfig(
  cfg: GBrainConfig,
  value: string,
  saveConfig: (cfg: GBrainConfig) => void,
  hostPlane: boolean,
): void {
  if (!hostPlane) {
    console.error('[config] mcp_surface is a host-level file setting (~/.gbrain/config.json) read by gbrain serve; refusing to modify the host config while a mounted brain is selected. Run without --brain, or pass --surface on serve.');
    process.exit(1);
  }
  const trimmed = value.trim();
  if (!isMcpSurface(trimmed)) {
    console.error(`[config] mcp_surface must be verbs, core, starter or full (got "${value}"); nothing was written.`);
    process.exit(1);
  }
  cfg.mcp_surface = trimmed;
  saveConfig(cfg);
  console.log(`Set mcp_surface = ${trimmed} (file plane: ~/.gbrain/config.json) — restart \`gbrain serve\` to apply`);
}

export function refuseMountedMcpSurfaceUnset(): never {
  console.error('[config] mcp_surface is a host-level file setting (~/.gbrain/config.json); refusing to unset it while a mounted brain is selected. Run without --brain.');
  process.exit(1);
}
