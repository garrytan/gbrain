import { registerPostgresTests } from '../helpers/test-backends.ts';

// #13297: the PostgreSQL arm of the in-process source sync a brain's holder runs for its own callers.
await registerPostgresTests(() => import('../owned-source-sync-13297.test.ts'));
