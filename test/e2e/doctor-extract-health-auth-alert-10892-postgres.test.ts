import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../doctor-extract-health-auth-alert-10892.test.ts'));
