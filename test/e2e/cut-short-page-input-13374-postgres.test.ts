import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../cut-short-page-input-13374.test.ts'));
