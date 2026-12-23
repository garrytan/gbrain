import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../libraries/lost-library-prompt.serial.test.ts'));
