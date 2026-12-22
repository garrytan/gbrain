import type { Adapter } from '../types.ts';

/**
 * The Rust engine has no saving, member keys or file import on its public
 * surface yet, so every scenario is `unsupported` on it. Each one starts to
 * count when the capability it needs is added here together with the call.
 */
export const rust: Adapter = {
  engine: 'rust', version: 'none',
  capabilities: new Set(),
  open: async () => { throw new Error('the Rust engine cannot be opened by this suite yet'); },
};
