/**
 * `integrity-auto` Minion job handler (built-in; registered by registerBuiltinHandlers in src/commands/jobs.ts).
 */
import type { MinionHandler } from '../types.ts';

export const integrityAutoHandler: MinionHandler = async () => {
  const { runIntegrity } = await import('../../../commands/integrity.ts');
  const result = await runIntegrity(['auto']);
  if (result?.errors) throw new Error(`integrity auto: ${result.errors} lookup(s) or write(s) failed; first: ${result.firstError}`);
  return { ok: true };
};
