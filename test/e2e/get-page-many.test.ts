import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../get-page-many.test.ts'));
