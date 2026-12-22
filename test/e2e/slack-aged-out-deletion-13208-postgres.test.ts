import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../slack-aged-out-deletion-13208.test.ts'));
