import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../trajectory-until-whole-day.test.ts'));
