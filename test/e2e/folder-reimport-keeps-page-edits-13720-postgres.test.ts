import { registerPostgresTests } from '../helpers/test-backends.ts';
await registerPostgresTests(() => import('../folder-reimport-keeps-page-edits-13720.test.ts'));
