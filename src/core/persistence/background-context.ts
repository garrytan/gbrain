import type { GBrainConfig } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import { persistenceConsumerConfig } from './service.ts';
import { resolveCliWriteWaitMs } from './write-wait.ts';

/** The owner's own context for work that runs without a command line: a job, or a scheduled pass. */
export function backgroundContext(engine: BrainEngine, sourceId: string): OperationContext {
  const config = persistenceConsumerConfig(engine) ?? ({ engine: engine.kind } as GBrainConfig);
  return { engine, config, remote: false, admissionOrigin: 'background', sourceId, dryRun: false,
    logger: { info() {}, warn() {}, error() {} }, writeWaitMs: resolveCliWriteWaitMs({ config }) };
}
