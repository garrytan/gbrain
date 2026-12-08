import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../origin-twins-self-path-10648.test.ts'));
