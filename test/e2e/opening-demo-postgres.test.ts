import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../memory-moment/opening-demo.test.ts'));
