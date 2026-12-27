import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../factfarm-291527-slice2-safety.test.ts'));
