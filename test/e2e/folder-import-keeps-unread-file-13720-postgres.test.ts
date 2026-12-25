import { registerPostgresTests } from '../helpers/test-backends.ts';
await registerPostgresTests(() => import('../folder-import-keeps-unread-file-13720.test.ts'));
