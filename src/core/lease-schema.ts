/** Unique acquisition identity survives PID reuse and timestamp truncation. */
export const LEASE_TOKEN_SCHEMA_SQL = `
DO $do$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'gbrain_cycle_locks'::regclass AND attname = 'acquisition_token' AND NOT attisdropped) THEN
    ALTER TABLE gbrain_cycle_locks ADD COLUMN IF NOT EXISTS acquisition_token UUID NOT NULL DEFAULT gen_random_uuid();
  END IF;
END $do$;
`;
