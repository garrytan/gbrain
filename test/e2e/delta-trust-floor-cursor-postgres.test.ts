import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../delta-trust-floor-cursor.test.ts'));
