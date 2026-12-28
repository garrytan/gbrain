import { registerPostgresTests } from '../helpers/test-backends.ts';

// #9011: the PostgreSQL arm of the managed Gmail publication-before-loops suite.
await registerPostgresTests(() => import('../google-gmail-publication-before-loops-9011.test.ts'));
