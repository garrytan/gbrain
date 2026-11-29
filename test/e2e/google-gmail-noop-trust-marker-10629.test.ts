import { registerPostgresTests } from '../helpers/test-backends.ts';

// #10629: the PostgreSQL arm of the Gmail no-op trust-marker suite.
await registerPostgresTests(() => import('../google-gmail-noop-trust-marker-10629.test.ts'));
