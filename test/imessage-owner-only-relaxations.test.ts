/**
 * Owner-only sources under each operator relaxation (the first three); what it protects and when it fails: test/imessage-owner-only.test.ts.
 */
import { describeRelaxations } from './helpers/owner-only-relaxations.ts';

describeRelaxations(0, 3);
