import { registerPostgresTests } from '../helpers/test-backends.ts';
await registerPostgresTests(() => import('../unfenced-facts-segmented-9740.test.ts'));
