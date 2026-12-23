import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../bootstrap-harness-other-app.test.ts'));
