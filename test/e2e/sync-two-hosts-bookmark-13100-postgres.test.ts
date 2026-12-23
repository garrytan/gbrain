import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../sync-two-hosts-bookmark-13100.test.ts'));
