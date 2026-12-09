import { registerPostgresTests } from '../helpers/test-backends.ts';

// Direct typed-reader regression coverage for PR11252, independently of operation SQL.
await registerPostgresTests(() => import('../typed-belief-privacy.test.ts'));
