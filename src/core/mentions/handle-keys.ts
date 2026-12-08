/**
 * Frontmatter keys that hold a person's X handle. A leaf module: the engine's
 * SQL builders (engine-sql/known-names.ts) read it without importing
 * by-mention.ts, whose imports reach back into the engine and form a cycle.
 */
export const HANDLE_FRONTMATTER_KEYS = ['x_handle', 'twitter', 'twitter_handle', 'x'] as const;
