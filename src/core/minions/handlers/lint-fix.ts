/**
 * `lint-fix` Minion job handler (built-in; registered by registerBuiltinHandlers in src/commands/jobs.ts).
 */
import type { BrainEngine } from '../../engine.ts';
import type { MinionHandler } from '../types.ts';

/**
 * v0.40.3.0 T8b: RemediationStep consumer handlers. Thin wrappers
 * around already-shipping CLI commands so doctor --remediate can
 * submit them as Minion jobs. NOT in PROTECTED_JOB_NAMES (no shell
 * exec, no cost spike, MCP-safe).
 */
export function makeLintFixHandler(engine: BrainEngine): MinionHandler {
  return async (job) => {
    const { runLintCore } = await import('../../../commands/lint.ts');
    const { resolveCycleLintFix, cycleLintExcludes } = await import('../../cycle/lint-fix-setting.ts');
    const target = typeof job.data.dir === 'string' ? job.data.dir : '.';
    const sourceId = typeof job.data.sourceId === 'string' ? job.data.sourceId : undefined;
    const [lintFixSetting, exclude] = await Promise.all([
      resolveCycleLintFix(engine),
      cycleLintExcludes(engine),
    ]);
    const result = await runLintCore({ target, fix: lintFixSetting.enabled, dryRun: false, engine, sourceId, signal: job.signal, exclude });
    if (!lintFixSetting.enabled) {
      if (typeof job.log === 'function' && lintFixSetting.message) {
        try {
          await job.log(lintFixSetting.message);
        } catch (err) {
          // Best-effort job log: never crash the worker or fail/retry a report-only lint-fix job if logging rejects.
          void err;
        }
      }
      return {
        ...result,
        report_only: true,
        report_only_reason: lintFixSetting.reason,
        message: lintFixSetting.message,
        ...(lintFixSetting.error ? { config_error: lintFixSetting.error } : {}),
      };
    }
    return result;
  };
}
