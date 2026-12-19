import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../cycle/synthesize-concepts-refresh.test.ts'));
