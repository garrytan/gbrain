import { registerPostgresTests } from '../helpers/test-backends.ts';
await registerPostgresTests(() => import('../extract-atoms-oldest-interleave-10486.test.ts'));
