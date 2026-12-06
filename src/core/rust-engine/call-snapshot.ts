/**
 * The arguments a settings call keeps as they were when the public call was made. A caller may reuse the arrays it
 * passed (`readTransactionSettings` names, `applyTransactionSettings` names and values) while the call waits for
 * admission, an election of the owner, or its turn, so both entry points copy them before their first await: the
 * served wrapper (rust-engine.ts) and the owner client's rerun of the election (owner-ipc/client.ts `viaOwner`).
 */
const SNAPSHOT_ARRAY_ARGS: ReadonlySet<string> = new Set(['readTransactionSettings', 'applyTransactionSettings']);

/** `args` with each array copied when `member` is a settings call; `args` itself for any other member. */
export function snapshotArrayArgs(member: string, args: unknown[]): unknown[] {
  return SNAPSHOT_ARRAY_ARGS.has(member) ? args.map((arg) => (Array.isArray(arg) ? [...arg] : arg)) : args;
}
