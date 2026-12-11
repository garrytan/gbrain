import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../fact-embedding-source-param-callers.test.ts'));
