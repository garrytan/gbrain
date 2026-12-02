import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../facts-slot-tagging-widened-gst4795.test.ts'));
