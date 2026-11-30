/**
 * The managed writer scope settings (rust/crates/gbrain-store/src/write_scope.rs): the three transaction-local
 * settings the managed writer trigger (`gbrain_require_managed_writer`, persistence/writer-guard-schema.ts) reads, which
 * the store's managed writer guard reads from its write context. transactions.ts routes them to the store with the
 * write trust settings; topology-store.ts sets `gbrain.topology_change`.
 *
 * Not a member module: index.ts does not import it.
 */

/** `gbrain.write_sources`: the JSON list (or object) of sources this transaction may write on a managed brain. */
export const WRITE_SOURCES = 'gbrain.write_sources';
/** `gbrain.git_protocol`: `on` when the writer follows the git protocol a git-canonical source needs. */
export const GIT_PROTOCOL = 'gbrain.git_protocol';
/** `gbrain.topology_change`: `on` when writer administration changes the source topology in this transaction. */
export const TOPOLOGY_CHANGE = 'gbrain.topology_change';

/** The three, in the order the store lists them. */
export const WRITE_SCOPE_SETTINGS: ReadonlySet<string> = new Set([WRITE_SOURCES, GIT_PROTOCOL, TOPOLOGY_CHANGE]);
