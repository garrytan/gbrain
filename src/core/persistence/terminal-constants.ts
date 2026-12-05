

/** Page removals: a later one supersedes any earlier write of the page. */
export const PAGE_REMOVAL_OPERATIONS: readonly string[] = [];

/** Hops a connector retry's `retryOf` lineage is followed back; a longer chain leaves the refusal unresolved (fail closed). */
export const CONNECTOR_RETRY_LINEAGE_MAX_DEPTH = 32;
/** The intent kinds of a connector write whose refused receipt a committed retry can supersede. */
export const CONNECTOR_WRITE_KIND_LIST: readonly string[] = [];
