import { registerPostgresTests } from '../helpers/test-backends.ts';

// #12504, #12813: the PostgreSQL arm of the export/import integrity suite.
await registerPostgresTests(() => import('../export-import-integrity.test.ts'));
