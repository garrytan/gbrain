import { LIST_HOST_CONSUMERS_SQL } from '/code/garrytan/gbrain/src/core/engine-sql/persistence-claims.ts';
import { createHash } from 'node:crypto';
const ROW_COLUMNS = `host_id::text AS host_id,pid,nonce,pid_ns,kind,mode,started_at::text AS started_at,renewed_at::text AS renewed_at,restart_required,root_barrier_age_ms,pool,
  host_json_path,persistence_home,minted_under,version,boot_id,process_start,(EXTRACT(EPOCH FROM (now()-renewed_at))*1000)::bigint::text AS renewed_age_ms,
  (EXTRACT(EPOCH FROM (now()-started_at))*1000)::bigint::text AS age_ms`;
const raw = `SELECT ${ROW_COLUMNS} FROM persistence_consumers WHERE host_id=$1::uuid ORDER BY started_at,pid`;
console.log(raw === LIST_HOST_CONSUMERS_SQL, createHash('sha256').update(raw).digest('hex'));
