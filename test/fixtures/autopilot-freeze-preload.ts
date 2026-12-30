/** Preload for a `gbrain autopilot` under test: after TEST_FREEZE_AFTER finished items the process never answers again, as in a PGLite checkpoint that waits for itself (#5449). */
import { onForwardProgress } from '../../src/core/forward-progress.ts';

let items = 0;
onForwardProgress(() => { if (++items === Number(process.env.TEST_FREEZE_AFTER)) queueMicrotask(() => { for (;;); }); });
