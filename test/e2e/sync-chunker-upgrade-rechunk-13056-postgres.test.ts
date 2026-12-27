import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../sync-chunker-upgrade-rechunk-13056.test.ts'));
