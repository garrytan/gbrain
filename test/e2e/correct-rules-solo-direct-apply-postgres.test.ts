import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../correct-rules-solo-direct-apply.test.ts'));
