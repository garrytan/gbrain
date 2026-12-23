import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../upstream-delete-keeps-file-edits.test.ts'));
