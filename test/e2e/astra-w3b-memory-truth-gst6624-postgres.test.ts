import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../astra-w3b-memory-truth-gst6624.test.ts'));
