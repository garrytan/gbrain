import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../session-start-owner-beside.test.ts'));
