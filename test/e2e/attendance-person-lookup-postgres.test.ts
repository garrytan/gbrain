import { registerPostgresTests } from '../helpers/test-backends.ts';

// #12202: the PostgreSQL arm of finding a meeting's people through the person keys index.
await registerPostgresTests(() => import('../attendance-person-lookup.test.ts'));
