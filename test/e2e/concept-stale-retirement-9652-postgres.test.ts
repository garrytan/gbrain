import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../concept-stale-retirement-9652.test.ts'));
