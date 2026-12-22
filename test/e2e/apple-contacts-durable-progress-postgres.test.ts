import { registerPostgresTests } from '../helpers/test-backends.ts';

// #13336: the PostgreSQL arm of the apple-contacts durable-progress test.
await registerPostgresTests(() => import('../apple-contacts-durable-progress.test.ts'));
