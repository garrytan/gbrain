/**
 * The two terminal write failure statements as `src/core/persistence/terminal-failures.ts` composed them before they moved
 * to src/core/engine-sql/doctor-terminal.ts as literal text: test/doctor-terminal-sql.test.ts pins that text to this
 * composition of the same SQL builders, so a builder edit that leaves the literal behind fails there. The groups statement
 * is `terminalFailureSummarySql()` itself (master's #11142 builder, which composes the CTE aggregate).
 */
import { TERMINAL_SQL_PARTS, terminalFailureSummarySql } from '../../src/core/persistence/terminal-failures.ts';

const { ROUTED_MESSAGE, BUILD, ENDED, TERMINAL, RECOVERY, terminalKnockOnSql, supersessionSql, supersessionOrderSql } = TERMINAL_SQL_PARTS;

/** The aggregate over the base set (`$1` the span in days, `$2` the source filter, `$3` the window in days). */
export function composeTerminalGroupsSql(): string {
  return terminalFailureSummarySql();
}

/** One batch of a source's receipts (`$1` the source, `$2` the window in days, `$3` the cursor, `$4` the batch size). */
export function composeTerminalBatchSql(): string {
  return `SELECT r.request_id::text AS request_id, r.sequence::text AS sequence, r.source_id, r.slug, r.operation, r.intent_kind, r.state, r.error_code, r.error_detail,
          r.error_detail->>'origin' AS origin, r.error_detail->>'reason' AS reason, r.error_detail->>'cause' AS cause,
          r.recovery IS NOT NULL AS has_recovery, r.blocked_reason, r.compacted, ${terminalKnockOnSql('r')} AS knock_on, ${ROUTED_MESSAGE('r')} AS routed_message, ${BUILD('r')} AS build,
          to_char(${ENDED('r')} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS ended_at, to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS admitted_at,
          later.state AS later_state, later.same_intent
        FROM (SELECT p.*, p.intent->>'kind' AS intent_kind FROM persistence_requests p
          WHERE p.source_id=$1 AND (${RECOVERY('p')} OR (${TERMINAL('p')} AND ${ENDED('p')} > now()-($2::int*interval '1 day')))
            AND ($3::bigint IS NULL OR p.sequence < $3::bigint)
          ORDER BY p.sequence DESC LIMIT $4) r
        LEFT JOIN LATERAL (SELECT c.state, c.digest=r.digest AS same_intent FROM persistence_requests c WHERE ${supersessionSql('r', 'c', 'r.intent_kind')}
          ORDER BY ${supersessionOrderSql('r', 'c')} LIMIT 1) later ON r.recovery IS NULL
        ORDER BY r.sequence DESC`;
}
