import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../cli-dream-engine-scope-11469.test.ts'));
