import { registerPostgresTests } from '../helpers/test-backends.ts';

// #12572: the PostgreSQL arm of the exported code page suite.
await registerPostgresTests(() => import('../exported-code-page-import.test.ts'));
