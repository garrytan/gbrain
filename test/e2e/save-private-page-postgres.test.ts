import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../save-private-page.test.ts'));
