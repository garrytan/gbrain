import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../bootstrap-damaged-record.test.ts'));
