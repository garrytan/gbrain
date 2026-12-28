/** Preloaded into a real gbrain process: every folder counts as one on a network disk. */
import { __setNetworkDiskForTest } from '../../src/core/custody/owner-only.ts';
__setNetworkDiskForTest(() => true);
