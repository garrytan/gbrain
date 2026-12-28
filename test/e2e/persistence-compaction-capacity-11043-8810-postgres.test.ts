import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../persistence-compaction-capacity-11043-8810.test.ts'));
