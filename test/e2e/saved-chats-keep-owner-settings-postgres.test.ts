import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../saved-chats-keep-owner-settings.test.ts'));
