import { registerPostgresTests } from '../helpers/test-backends.ts';
await registerPostgresTests(() => import('../extract-lock-timeout-9535.test.ts'));
