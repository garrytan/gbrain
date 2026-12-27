/**
 * Whether a config names the opt-in rust-next engine. `engine` isn't widened: no code that switches on it can serve this engine, so
 * everything but its own commands is refused before it. No imports: every command loads this.
 */
export function isRustNext(config: { engine?: unknown } | null | undefined): boolean {
  return config?.engine === 'rust-next';
}
