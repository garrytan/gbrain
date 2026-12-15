import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../search-entity-anchor-plan-11461.test.ts'));
