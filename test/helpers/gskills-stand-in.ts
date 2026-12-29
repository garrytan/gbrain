/** Preloaded into the CLI under test: GSkills comes from the test's own server, never from GitHub. */
import { __testing } from '../../src/commands/setup-gskills.ts';

const pin = process.env.TEST_GSKILLS_PIN;
if (pin) __testing.setPin(JSON.parse(pin));
