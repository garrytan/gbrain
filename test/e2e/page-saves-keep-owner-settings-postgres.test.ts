import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../page-saves-keep-owner-settings.test.ts'));
