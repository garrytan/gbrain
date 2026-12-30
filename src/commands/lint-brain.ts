/** The brain `gbrain lint` works beside: the command opens it itself, because lint also runs where there is none. */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadMounts, mountToEngineConfig } from '../core/brain-registry.ts';
import { resolveBrainId } from '../core/brain-resolver.ts';
import { getCliOptions } from '../core/cli-options.ts';
import { isThinClient, loadConfig } from '../core/config.ts';
import type { BrainEngine } from '../core/engine.ts';
import type { EngineConfig } from '../core/types.ts';

/**
 * Runs `fn` with the brain that holds `dir` open: the one `--brain` or `GBRAIN_BRAIN_ID` names, a mounted brain's own folder,
 * else the host's. Null when this machine has none, or its PGLite directory is missing: that is never created here. Throws
 * when the brain can't be opened, also when another gbrain holds it, which lint does not wait out.
 */
export async function withLintBrain<T>(dir: string, fn: (engine: BrainEngine) => Promise<T>): Promise<T | null> {
  const base = loadConfig();
  if (isThinClient(base)) return null;
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- makes the lint target absolute to find the mount that holds it; nothing is opened from it
  const brainId = resolveBrainId(getCliOptions().brain, resolve(dir));
  const mount = brainId === 'host' ? undefined : loadMounts().find(entry => entry.id === brainId);
  if (brainId !== 'host' && !mount) throw new Error(`No mounted brain is named ${brainId}.`);
  const at: EngineConfig = mount ? mountToEngineConfig(mount) : { engine: base?.engine, database_url: base?.database_url, database_path: base?.database_path };
  if (!at.database_url && !at.database_path) return null;
  const { missingBrainRefusal, guardMissingBrainAtLock } = await import('./doctor/missing-brain.ts');
  if (mount ? at.database_path && !existsSync(at.database_path) : missingBrainRefusal('host')) return null;
  const { createEngine } = await import('../core/engine-factory.ts');
  const engine = await createEngine(at);
  const releaseGuard = mount ? () => {} : guardMissingBrainAtLock('host');
  try {
    const held = engine as unknown as { connectWithHeldLock?(config: EngineConfig, lock: unknown): Promise<void> };
    if (at.database_path && held.connectWithHeldLock) {
      const { acquireLock, releaseLock } = await import('../core/pglite-lock.ts');
      const lock = await acquireLock(at.database_path, { timeoutMs: 1000 });
      try { await held.connectWithHeldLock(at, lock); } catch (e) { await releaseLock(lock); throw e; }
    } else await engine.connect(at);
    return await fn(engine);
  } finally {
    releaseGuard();
    await engine.disconnect().catch(() => { /* best-effort cleanup */ });
  }
}
