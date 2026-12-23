import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(
  () => import('../facts-unslotted-transition-precision-13161.test.ts'),
  () => import('../facts-unslotted-transition-cli-13161.test.ts'),
);
