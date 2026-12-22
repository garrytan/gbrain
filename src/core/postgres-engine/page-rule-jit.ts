/**
 * #13166: a statement that carries the private-page rule runs with Postgres JIT off.
 *
 * The rule (search/private-visibility.ts `privatePagesFilterForCaller`) holds lineage subplans that almost no page
 * reaches, but the planner prices them for every page: over 200 cost units each. From a few hundred pages such a
 * read passes `jit_above_cost`, and a server with JIT on (the stock default) compiles it with LLVM on every call, for
 * seconds, to run it in milliseconds. The adapters recognise the rule by its text, so every read that hides private
 * pages is covered, one written later included.
 *
 * `jit = off` cannot be a connection setting instead: PgBouncer refuses a connection that names it (08P01) and a
 * transaction-mode pooler hands the server connection to the next client. `SET LOCAL` in the statement's own
 * transaction (jit-off-statement.ts) works through both, and on a server with JIT off nothing changes.
 */

/** In every form of the rule: accessAllowedForAllSql, readersAllowedSql and lineageAccessSql all test the column (pinned by test/page-rule-jit.test.ts). */
const PAGE_RULE = /\.page_readers\b/;
const READ_START = /^\s*(?:SELECT|WITH)\b/i;

export function carriesPageRule(sql: string): boolean {
  return PAGE_RULE.test(sql) && READ_START.test(sql);
}
