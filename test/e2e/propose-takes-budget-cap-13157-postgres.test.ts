import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../propose-takes-budget-cap-13157.test.ts'));
