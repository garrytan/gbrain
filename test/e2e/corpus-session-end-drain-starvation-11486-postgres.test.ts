import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../corpus-session-end-drain-starvation-11486.test.ts'));
