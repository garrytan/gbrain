import { registerPostgresTests } from '../helpers/test-backends.ts';

// #7671: saving after a brain's folder was copied, restored, moved or cloned, on a shared Postgres.
await registerPostgresTests(() => import('../checkout-copy.test.ts'));
