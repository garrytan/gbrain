/**
 * Postgres 16 E2E arm of the Trust Review & Write-Gate fix wave (#12820, #11935).
 */
import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../trust-review-write-gate-wave.test.ts'));
