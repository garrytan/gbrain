import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../autopilot-embed-ask.serial.test.ts'));
