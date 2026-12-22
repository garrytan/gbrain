import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../context-engine-scope.test.ts'));
