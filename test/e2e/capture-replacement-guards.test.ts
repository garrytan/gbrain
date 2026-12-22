import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../capture-replacement-guards.test.ts'));
