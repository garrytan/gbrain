import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../legacy-facts-read-guard.test.ts'));
