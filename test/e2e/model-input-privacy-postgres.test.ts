import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../model-input-privacy.test.ts'));
