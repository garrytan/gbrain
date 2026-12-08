import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../managed-extract-atoms-reuse-10886.test.ts'));
