import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../pages-source-lower-path-index.test.ts'));
