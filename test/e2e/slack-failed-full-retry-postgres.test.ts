import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../slack-failed-full-retry.test.ts'));
