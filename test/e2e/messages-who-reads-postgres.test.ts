import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../messages-who-reads.test.ts'));
