import { registerPostgresTests } from '../helpers/test-backends.ts';
await registerPostgresTests(() => import('../document-reimport-keeps-edits-13341.test.ts'));
