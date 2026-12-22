import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../connector-uncommitted-edit-breaker-13207.test.ts'));
