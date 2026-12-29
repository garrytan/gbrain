import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../fact-withdrawals-hash-index-13172.test.ts'));
