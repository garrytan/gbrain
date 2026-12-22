import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../minion-paid-jobs-abort-and-timeouts.serial.test.ts'));
