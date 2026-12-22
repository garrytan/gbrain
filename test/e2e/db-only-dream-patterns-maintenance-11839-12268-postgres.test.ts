import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../db-only-dream-patterns-maintenance-11839-12268.test.ts'));
