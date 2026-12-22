import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../synopsis-spend-pressure-13113.serial.test.ts'));
