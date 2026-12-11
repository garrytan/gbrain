import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../generations-orphaned-fence-holds-10669.test.ts'));
