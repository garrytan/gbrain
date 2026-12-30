import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../long-numbers-survive-saves.test.ts'));
