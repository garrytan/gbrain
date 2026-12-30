import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../sibling-title-index.test.ts'));
