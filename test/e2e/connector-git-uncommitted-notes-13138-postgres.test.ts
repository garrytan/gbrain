import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../connector-git-uncommitted-notes-13138.test.ts'));
