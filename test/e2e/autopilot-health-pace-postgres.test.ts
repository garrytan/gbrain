import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../autopilot-health-pace.test.ts'));
