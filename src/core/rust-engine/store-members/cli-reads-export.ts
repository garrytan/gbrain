import type { RustEngine } from '../../rust-engine.ts';
import type { StoreBrain } from '../store.ts';
import { mapStoreError } from '../store-errors.ts';
export const setLocalStatementTimeout = async function setLocalStatementTimeout(this: RustEngine, _brain: StoreBrain, ms: number): Promise<void> {
  if (this._txScope?.ended) throw mapStoreError({ code: 'store_closed' }, { member: 'setLocalStatementTimeout' });
  if (!Number.isSafeInteger(ms) || ms < 0) throw new Error(`setLocalStatementTimeout: ms must be a non-negative integer, got ${ms}`);
};
