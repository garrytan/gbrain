import { registerPostgresTests } from '../helpers/test-backends.ts';

// #10630: the PostgreSQL arm of the crowded-second Gmail backfill suite.
await registerPostgresTests(() => import('../google-gmail-backfill-crowded-second-10630.test.ts'));
