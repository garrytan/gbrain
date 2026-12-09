import postgres from "#postgres";
import * as db from "../db.ts";

export function instancePoolOptions(
  url: string,
  size: number,
  hooks: () => db.PoolHealthHooks,
): Record<string, unknown> {
  const timeouts = db.resolveSessionTimeouts();
  return {
    max: size,
    idle_timeout: db.resolveIdleTimeoutSeconds(),
    connect_timeout: db.resolveUrlConnectTimeout(url),
    // Explicit (matches the postgres.js implicit default; GBRAIN_POOL_MAX_LIFETIME_S overrides).
    max_lifetime: db.resolveMaxLifetimeSeconds(),
    types: { bigint: postgres.BigInt },
    // Silence postgres NOTICE-level messages by default. See db.ts for
    // rationale (stdout-parsing callers like jobs-submit --json break when
    // idempotent CREATE migrations flood stdout). Opt back in with
    // GBRAIN_PG_NOTICES=1.
    onnotice: process.env.GBRAIN_PG_NOTICES === "1" ? undefined : () => {},
    ...db.poolHealthOptions(hooks(), timeouts.statement_timeout),
    shared_types: db.resolveSharedTypes(url),
    array_types: db.resolveArrayTypes(url),
    ...db.readPoolPipelineOptions(url),
    ...db.transactionPipelineOptions(url),
    connection: { ...timeouts, application_name: db.gbrainApplicationName() },
  };
}
