// Guard self-test fixture (known-GOOD): a pinned search path whose schema is interpolated at install time still ends in pg_temp.
const FN = 'capture_fn';
const quoted = (s: string): string => `"${s}"`;
export const functionSql = (schema: string): string => `
CREATE OR REPLACE FUNCTION ${FN}() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, ${quoted(schema)}, pg_temp AS $fn$ BEGIN RETURN NULL; END $fn$;`;
