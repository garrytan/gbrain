/**
 * Lane H1a (Tier 1): the deterministic keyless CLI journey with stdin an open pipe that never writes (a harness that
 * forgot to close it). The same journey as test/agent-journey.serial.test.ts (stdin </dev/null), from
 * test/helpers/agent-journey-h1a.ts; split into its own serial file so each stays under the per-file cap (GST-3002).
 *
 * Serial: real subprocesses and PGLite datastores in temp homes.
 */
import { defineCliJourney } from './helpers/agent-journey-h1a.ts';

defineCliJourney('silent');
