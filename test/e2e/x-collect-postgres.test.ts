import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../x-collect-brain.test.ts'));
