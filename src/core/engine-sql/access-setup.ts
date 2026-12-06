

/** The engine's own executeRaw (a transaction-bound engine inside a transaction). */
export interface AccessSetupExec {
  executeRaw<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
}
