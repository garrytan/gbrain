import { registerPostgresTests } from '../helpers/test-backends.ts';

// #13154: PostgreSQL 16 arm of managed-brain connector owner-file refusal hold-and-continue tests.
await registerPostgresTests(() => import('../connector-owner-file-refusal-13154.test.ts'));
