import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../dream-postprocess-wedge-12095.test.ts'));
