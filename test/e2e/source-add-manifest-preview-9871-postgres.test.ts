import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../source-add-manifest-preview-9871.test.ts'));
