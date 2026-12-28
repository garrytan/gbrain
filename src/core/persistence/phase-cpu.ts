/**
 * The CPU this process's main thread used during a consumer phase: the `phase_cpu_ms` the consumer reports beside
 * `loop_lag_ms` and `phase_ms` (consumer.ts `phaseTiming`).
 *
 * `loop_lag_ms` is the longest delay of a timer on the event loop. It reads the same for a thread that was computing
 * and for one that was not running at all: a host that gave the process no CPU (more processes than CPUs, CPU
 * throttling, memory pressure), or a blocking call. The thread's own CPU time tells the two apart. Close to the
 * phase's elapsed time, gbrain was busy; far below it, the thread was waiting.
 *
 * Fail-open: where the thread's CPU time cannot be read, the phase reports neither field.
 */

/** The calling thread's CPU reading now, to hand to `threadCpuMsSince` later; undefined where it cannot be read. */
export function threadCpuNow(): NodeJS.CpuUsage | undefined {
  try { return process.threadCpuUsage(); } catch { return undefined; }
}

/** CPU, in milliseconds, the calling thread used since `start`; undefined without a start or when the reading fails. */
export function threadCpuMsSince(start: NodeJS.CpuUsage | undefined): number | undefined {
  if (!start) return undefined;
  try {
    const used = process.threadCpuUsage(start);
    return Math.round((used.user + used.system) / 1000);
  } catch { return undefined; }
}
