import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../sync-classic-db-only-13034-renames.test.ts'));
