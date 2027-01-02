import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../slack-collector-brain.test.ts'));
