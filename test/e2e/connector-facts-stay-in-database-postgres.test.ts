import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../connector-facts-stay-in-database.test.ts'));
