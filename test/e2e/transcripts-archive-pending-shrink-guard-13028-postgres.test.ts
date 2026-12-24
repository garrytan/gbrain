import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../transcripts-archive-pending-shrink-guard-13028.test.ts'));
