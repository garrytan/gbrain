import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../dangling-link-advisories.test.ts'));
