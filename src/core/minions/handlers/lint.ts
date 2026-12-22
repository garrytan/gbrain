/**
 * `lint` Minion job handler (built-in; registered by registerBuiltinHandlers in src/commands/jobs.ts).
 */
import type { BrainEngine } from '../../engine.ts';
import type { MinionHandler } from '../types.ts';

export function makeLintHandler(engine: BrainEngine): MinionHandler {
  return async (job) => {
    const { runLintCore } = await import('../../../commands/lint.ts');
    const { resolveCycleLintFix, cycleLintExcludes } = await import('../../cycle/lint-fix-setting.ts');
    const target = typeof job.data.dir === 'string' ? job.data.dir : '.';
    const sourceId = typeof job.data.sourceId === 'string' ? job.data.sourceId : undefined;
    const requestedFix = !!job.data.fix;
    const [lintFixSetting, exclude] = await Promise.all([
      requestedFix ? resolveCycleLintFix(engine) : Promise.resolve(null),
      cycleLintExcludes(engine),
    ]);
    const effectiveFix = requestedFix && (lintFixSetting?.enabled ?? false);
    const result = await runLintCore({ target, fix: effectiveFix, dryRun: !!job.data.dryRun, engine, sourceId, signal: job.signal, exclude });
    if (requestedFix && lintFixSetting && !lintFixSetting.enabled) {
      if (typeof job.log === 'function' && lintFixSetting.message) {
        try {
          await job.log(lintFixSetting.message);
        } catch (err) {
          // Best-effort job log: never crash the worker or fail/retry a report-only lint job if logging rejects.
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
