import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../slack-busy-day-facts.test.ts'));
