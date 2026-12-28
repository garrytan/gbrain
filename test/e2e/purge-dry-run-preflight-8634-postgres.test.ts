import { registerPostgresTests } from '../helpers/test-backends.ts';
await registerPostgresTests(() => import('../purge-dry-run-preflight-8634.test.ts'));
