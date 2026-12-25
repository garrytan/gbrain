import { CODES, type CodeEntry, type RegistryCode } from '../error-registry.ts';
import { OperationError } from '../ops/contract.ts';

export type Changed = 'nothing' | 'partial' | 'unknown';
export type CustodyCode = Extract<RegistryCode, `custody_${string}`>;

export interface CustodyErrorOptions {
  /** One safe next step. Defaults to the registry's; never names a loss, replace or allow flag first. */
  next?: string;
  reason?: string;
  changed?: Changed;
  detail?: Record<string, unknown>;
}

/** Every custody failure says what changed and gives one safe next step. No message may repeat input or file content. */
export class CustodyError extends OperationError {
  readonly changed: Changed;
  /** Facts for the caller: ids, reasons and counts. Never a value, a key or the text that was refused. */
  readonly facts: Record<string, unknown>;
  constructor(readonly custodyCode: CustodyCode, message: string, options: CustodyErrorOptions = {}) {
    const entry: CodeEntry = CODES[custodyCode];
    super(custodyCode, message, options.next ?? entry.suggestion ?? 'Run gbrain custody status.');
    this.name = 'CustodyError';
    this.canonical = custodyCode;
    if (options.reason !== undefined) this.reason = options.reason;
    if (entry.why !== undefined) this.why = entry.why;
    this.changed = options.changed ?? 'nothing';
    this.facts = options.detail ?? {};
    this.contractVersion = 1;
  }
}

export const custodyError = (code: CustodyCode, message: string, options: CustodyErrorOptions = {}): CustodyError => new CustodyError(code, message, options);
export const invalid = (message: string, options: CustodyErrorOptions = {}): CustodyError => new CustodyError('custody_input_invalid', message, options);
export const isCustodyError = (error: unknown, code?: CustodyCode): error is CustodyError => error instanceof CustodyError && (code === undefined || error.custodyCode === code);
