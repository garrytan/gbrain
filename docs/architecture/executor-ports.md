# Executor ports

GBrain's background work (syncs, embeddings, captures, dream-cycle phases,
agent jobs) runs on Minions, the Postgres-native queue in `src/core/minions/`.
The brain does not call the queue directly from outside it. It calls three
ports in `src/core/executor/`, and an adapter answers them:

| Port | What the brain asks | Minions answer |
|---|---|---|
| `JobExecutor` | submit, get, cancel, retry, list, wait, finished-since | `MinionQueue` and its helpers |
| `RecurringScheduler` | may this process start a worker, supervisor or autopilot daemon? | always yes |
| `WorkSignal` | "work is due": a push, a capture, a webhook, a facts backlog, an embedding backlog | queue the job the call site always queued |

Minions is the default and the only adapter in a stock build. Choosing it
changes nothing: every port method is the queue call its caller used to make.

## Choosing an executor

```bash
gbrain config set jobs.executor minions   # the default
```

A value that no registered adapter answers to is refused. Commands that start
background components (`gbrain jobs work`, `gbrain jobs supervisor start`, the
autopilot daemon) exit with `executor_config_invalid` rather than falling back
to Minions, so the same work never runs in two places.

**Say to your agent:** *"Which executor runs my brain's background jobs?"*
(the agent runs `gbrain config get jobs.executor`).

## Adding an adapter

```ts
import { registerExecutorAdapter } from 'gbrain/src/core/executor/registry.ts';

registerExecutorAdapter({
  kind: 'my-executor',
  jobExecutor: (engine) => /* JobExecutor */,
  workSignal: (engine) => /* WorkSignal */,
  recurringScheduler: (engine) => /* RecurringScheduler */,
});
```

- `WorkSignal.emit` receives the signal type, the source, a public payload, an
  idempotency key and the job Minions would have queued. An adapter that runs no
  in-process worker records the signal (receipt `{kind: 'event'}`) and must
  still keep `durable: true` work items (a captured body, a facts-absorb row) so
  they can be drained later.
- `RecurringScheduler.refuseStart(component)` returns a refusal for components
  this adapter runs elsewhere.
- Call sites handle both receipt kinds: `job` (a queued job, its id in the
  answer) and `event` (a recorded signal, its event id in the answer).

## Phases as functions

`runPhase(engine, phase, ctx)` (`src/core/executor/phases.ts`) runs one
dream-cycle phase in this process through `runCycle`, which keeps owning the
`gbrain_cycle_locks` leases, the abort signal and reporting. The Minions phase
handlers (`synthesize`, `patterns`, `extract_facts`,
`resolve_symbol_edges`, `recompute_emotional_weight`) are thin wrappers over it.
`listPhases()` is the catalogue: scope, whether a phase spends on a model, and
whether it spawns subagents.

## What stays on the queue

The worker, supervisor, handlers, the private `dream-inline-*` queues and the
facts drain claim loop are queue internals and keep using `MinionQueue`.
`gbrain_cycle_locks` protects the brain's own data whichever executor runs.
