/** How a failed command answers, in JSON and in text. */
import { exitCodeForCode } from '../error-catalogue.ts';
import { custodyError, isCustodyError, type CustodyError } from './errors.ts';
import { writeTrace } from './log.ts';

const word = (value: unknown, shape: RegExp): string | null => typeof value === 'string' && shape.test(value) ? value : null;

/** An error nobody planned for. Only its system code is passed on, because a message can quote what was being read. */
function unexpected(error: unknown): CustodyError {
  const code = word((error as NodeJS.ErrnoException)?.code, /^[A-Za-z0-9_]{1,40}$/);
  const step = word((error as NodeJS.ErrnoException)?.syscall, /^[A-Za-z0-9_]{1,20}$/);
  const trace = writeTrace(error);
  return custodyError('custody_storage_error', code === 'ENOSPC' ? 'The disk is full.' : `A disk or storage step failed${code ? ` (${code})` : ''}.`, {
    changed: 'unknown', next: 'Run gbrain custody status to see what is stored, then retry only the unfinished step once.', detail: { ...(step ? { step } : {}), ...(trace ? { trace } : {}) },
  });
}

export function custodyFailure(caught: unknown): { exit: number; json: Record<string, unknown>; text: string } {
  const error = isCustodyError(caught) ? caught : unexpected(caught);
  const { facts, changed } = error;
  const shown = Object.entries(facts).filter(([key]) => ['id', 'path', 'object', 'trace', 'expected_recovery_id', 'given_recovery_id', 'tried_recovery_id'].includes(key));
  const lists = (['unprotected', 'omitted', 'conflicts', 'waiting', 'versions'] as const).flatMap(key => Array.isArray(facts[key]) ? (facts[key] as unknown[]).map(item => typeof item === 'string' ? `  ${item}` : `  ${Object.values(item as object).join('  ')}`) : []);
  return {
    exit: exitCodeForCode(error.custodyCode),
    json: { ...facts, ok: false, code: error.custodyCode, message: error.message, ...(error.reason ? { reason: error.reason } : {}), ...(error.why ? { why: error.why } : {}), changed, fix: error.suggestion },
    text: [error.message, ...lists, ...shown.map(([key, value]) => `  ${key}: ${String(value)}`), `  changed: ${changed}`, `  fix: ${error.suggestion}`].join('\n'),
  };
}
