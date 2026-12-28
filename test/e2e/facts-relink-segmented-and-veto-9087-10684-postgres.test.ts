import { registerPostgresTests } from '../helpers/test-backends.ts';
await registerPostgresTests(() => import('../facts-relink-segmented-and-veto-9087-10684.test.ts'));
