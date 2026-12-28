import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../dream-postprocess-owner-only-10933.test.ts'));
