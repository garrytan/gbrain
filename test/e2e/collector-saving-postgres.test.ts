import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../collector-saving-brain.test.ts'));
