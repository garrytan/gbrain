import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../facts/hnsw-order-by-plan-and-parity.test.ts'));
