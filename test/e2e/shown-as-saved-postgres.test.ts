/** Showing saved text with and without `secrets.on_write`, Postgres arm. Cases: test/shown-as-saved.test.ts. */
import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../shown-as-saved.test.ts'));
