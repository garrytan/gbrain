import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../duplicate-pages-13156.test.ts'));
