import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../phantom-redirect-missing-files-13020.test.ts'));
