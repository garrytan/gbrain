/**
 * Postgres 16 E2E arm for #12959 multi-receipt trust acknowledge digit-boundary regression tests.
 */
import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../trust-acknowledge-digit-boundary-12959.test.ts'));
