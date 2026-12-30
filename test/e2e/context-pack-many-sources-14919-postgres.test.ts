import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../context-pack-many-sources-14919.test.ts'));
