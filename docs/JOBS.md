# Background Jobs

**Purpose:** How to write background jobs that don't hurt the fleet. Queue topology, base classes, exception handling, idempotency.
**When to read:** Before writing or modifying ANY job class (`app/jobs/*`).
**Last updated:** 2026-04-16

> Queue backend is SolidQueue (not Sidekiq). Runs in worker VMs separate from web. See [DEPLOYMENT.md](DEPLOYMENT.md) for VM topology and [MAINTENANCE.md](../MAINTENANCE.md#queue-monitoring) for ops commands.

## The Three Profiles

Every job picks exactly one base class. Inheritance enforces the choice — MECE at the language level, one decision per job.

| Base class | Queue | Threads/VM | For |
|-----------|-------|-----------|-----|
| `ApplicationJob` | `:realtime` or `:default` (derived from `priority`) | 5 + 10 | Default. Everything that doesn't spike RAM. |
| `HighMemoryJob` | `:high_memory` | 3 | Image gen, video, OCR, Whisper, TTS, variant preprocessing. |

> Naming: the queue name describes the *constraint*, not the domain. `high_memory` means "this job can blow RAM" — any job that qualifies routes there regardless of which product surface triggered it.

### When to inherit from HighMemoryJob

If the job:
- Decodes/encodes images, video, or audio
- Runs OCR, Whisper, or PDF processing
- Calls an external service that streams big binary payloads through Ruby memory
- Has historically caused memory spikes or OOMs

Then inherit from `HighMemoryJob`. Otherwise stick with `ApplicationJob`.

Fleet concurrency for heavy jobs = `threads` on the `high_memory` worker × worker VM count. Currently **3 × 4 = 12 concurrent heavy jobs in prod**, 3 × 2 = 6 in staging. That's the RAM throttle.

### Why a dedicated queue, not a shared-key semaphore

SolidQueue allows only ONE `limits_concurrency` declaration per class. A subclass override wipes the parent's. Several heavy jobs already cap themselves per-entity (one per post, one per voice) — a base-class semaphore would break that.

A dedicated worker pool is a different mechanism from `limits_concurrency`, so it stacks cleanly with per-entity caps on subclasses.

### Rule: queue names for fleet throttles, `limits_concurrency` for per-entity serialization

Two different concurrency primitives. They solve different problems. Pick the right one:

| Primitive | What it is | Use for |
|-----------|------------|---------|
| **Queue name + `threads:` in queue.yml** | Worker pool thread count. A dedicated pool polls only that queue. | Fleet-wide throttles by *resource class*: RAM, GPU, external rate-limit budgets. |
| **`limits_concurrency key: -> { [record_id] }`** | Semaphore in the DB. Dynamic key = per-entity mutex. | Serializing work on a specific row: "only one ingest per post at a time." |

**Trap — static `limits_concurrency` keys.** A static string key (e.g. `key: "realtime"` or `key: self.name`) creates a **global** semaphore — the whole class, fleet-wide, shares one slot. That's almost never what you want. We've hit this: jobs silently processing one-at-a-time across the fleet when the intent was only per-row serialization.

```ruby
# ❌ Static key → fleet-wide serialization. Probably a bug.
limits_concurrency key: "image_generation", to: 1

# ❌ Static key via class name → same trap, just dressed up.
limits_concurrency key: -> { self.class.name }, to: 1

# ✅ Dynamic key → per-entity mutex. One job per post can run.
limits_concurrency key: ->(post_id) { ["post-ingest", post_id] }, to: 1

# ✅ Fleet-wide RAM throttle → use the queue, not a semaphore.
class MyJob < HighMemoryJob
  # Inherits queue_as :high_memory — worker pool size caps fleet concurrency.
end
```

**Decision order:**
1. Is the throttle about a *resource* (RAM, GPU, API budget)? → use a dedicated queue + thread count.
2. Is the throttle about a *specific row* (don't double-process post #42)? → `limits_concurrency` with a dynamic key.
3. If both apply (heavy job that also needs per-row serialization), stack them: inherit `HighMemoryJob` *and* declare `limits_concurrency` with a dynamic key on the subclass.

## Exception Handling — Let SolidQueue Retry

**Don't swallow exceptions.** We've been burned before: a `rescue StandardError` that "just logs" turns transient failures (network blips, rate limits, deadlocks) into silent data loss. SolidQueue already knows how to retry — give it the chance.

### Rules

1. **Never `rescue StandardError` in `perform`.** If you must rescue, rescue the specific exception class you're handling (e.g. `ActiveRecord::RecordNotFound`, `HTTP::TimeoutError`).
2. **Use `retry_on` for transient failures.** ActiveJob re-enqueues with backoff. Don't roll your own retry loop inside `perform`.
3. **Use `discard_on` for permanent failures.** Missing records, hard 404s, policy violations — these won't succeed on retry, so don't retry them.
4. **Let the exception propagate otherwise.** SolidQueue marks the execution failed and it shows up in the failed queue for inspection. That's good — it means you know it broke.

### Patterns

```ruby
class GenerateImageJob < HighMemoryJob
  self.priority = Priority::Admin::Waiting

  # Transient — retry with backoff
  retry_on OpenAI::RateLimitError, wait: :polynomially_longer, attempts: 5
  retry_on HTTP::TimeoutError, wait: :polynomially_longer, attempts: 3

  # Permanent — don't retry
  discard_on ActiveRecord::RecordNotFound
  discard_on ImageGenerationService::ContentPolicyError

  def perform(media_id, concept)
    media = ContentMedia.find(media_id)
    ImageGenerationService.new(media: media, concept: concept).generate!
  end
end
```

### Anti-patterns

```ruby
# ❌ Swallows everything — retries don't happen, failures invisible
def perform(id)
  do_work(id)
rescue => e
  Rails.logger.error(e.message)
end

# ❌ Manual retry loop — no backoff, no visibility in SolidQueue
def perform(id)
  3.times do |i|
    begin
      do_work(id)
      return
    rescue => e
      sleep(2 ** i)
    end
  end
end

# ❌ Marks as "failed" in a domain column but returns normally —
# SolidQueue thinks the job succeeded, so it's not in the failed queue
def perform(id)
  record = Model.find(id)
  do_work(record)
rescue => e
  record.update!(status: :failed, last_error: e.message)  # returns nil → job "succeeded"
end
```

If you want to record the error on a domain model *and* let SolidQueue see the failure: update the record in a `rescue`, then `raise` to re-propagate.

## Idempotency — Jobs Run More Than Once

Jobs can re-run:
- SolidQueue retries on exceptions (by design)
- A hung claim stays claimed until the worker process exits; the watchdog only alerts, it no longer releases claims
- Deploys send SIGTERM mid-job; in-flight work re-queues on restart

Every `perform` method must be safe to run twice. Patterns:

- **Guard on status:** `return if record.processed?`
- **Find-or-create:** rescue `ActiveRecord::RecordNotUnique` and look up the existing row
- **DB unique indexes as safety net** — catch duplicates at the storage layer
- **External API calls:** use an idempotency key when the provider supports it (Stripe, OpenAI batch API)

See the "Idempotent Re-ingest Principle" in [CONTENT_PIPELINE.md](CONTENT_PIPELINE.md) for the ingest flavor of this rule.

## Timeouts

**The rule: every external HTTP call needs a timeout set at the socket level on the client itself. Not `Timeout.timeout { ... }`. Not a per-request Ruby timeout that wraps the call. Socket-level, at client construction.**

### Why

Ruby's `Timeout.timeout` cannot interrupt a thread blocked inside a non-cancellable syscall (`ppoll`, `epoll_wait`, `read` on a wedged socket). The thread ignores the timeout signal and sits there forever.

This bit us on 2026-04-15: a staging digest run wedged at 410/3832 recipients because Anthropic SDK worker threads got stuck in `ppoll()` for 45+ minutes. The adapter was passing `request_options: { timeout: 85 }` on every call — Ruby-level, which the stuck threads happily ignored. The fleet kept accepting jobs until the queue was dead. Fixed in [#896](https://github.com/Garry-s-List/garryslist/pull/896) by setting `timeout: 600` on `Anthropic::Client.new(...)`, which configures `Net::HTTP`'s `read_timeout` / `write_timeout` at the C level.

### Rules

1. **Configure timeouts at client construction, not per call.** `Net::HTTP`, Faraday, HTTP gems, and most SDK clients all accept a `timeout:` (or `read_timeout:` / `write_timeout:`) option that maps to socket-level behavior. Set it there. Per-request timeouts are fine on top as a tighter budget, but the socket-level floor is the one that actually interrupts a wedged syscall.

2. **Don't wrap external calls in `Timeout.timeout { ... }`.** It does not work for the failure modes you care about. If you see it in a PR or in existing code, replace it with a client-level timeout.

3. **Don't stack retry loops.** If the SDK has an internal retry option, pick exactly ONE layer (usually our adapter's own loop) and disable the other (`max_retries: 0` on the SDK client). Nesting them turns an 85s timeout into `85s × 3 × 3 = ~12 min` of invisible hang. See `AnthropicAdapter` for the canonical pattern.

4. **Priority `User::Waiting` jobs get a 30s hard timeout** (see `ApplicationJob::CRITICAL_TIMEOUT`). If one hangs, it's killed to free the slot.

5. **`self.max_execution_time = 2.minutes`** sets a **per-socket TCP_USER_TIMEOUT** of `max_execution_time - 5s` on every TCP socket created during the job's `perform`. Note: this is a **per-socket** bound, not a wall-clock deadline — a fresh socket opened at second 174 of a 180s job still gets the full 175s. If data on a socket goes unacknowledged past the bound, the kernel forcibly closes the connection and raises `Errno::ETIMEDOUT` to Ruby (interruptible, unlike `ppoll`). The job's existing `rescue => e` handler catches it. See "TCP_USER_TIMEOUT enforcement" below and issue #943.

### TCP_USER_TIMEOUT enforcement

`TCP_USER_TIMEOUT` is a Linux kernel socket option (`setsockopt` at `SOL_TCP` opt 18, since Linux 2.6.37) that bounds the total time TCP holds a connection whose data is unacknowledged before forcibly closing it. Unlike `Net::HTTP#read_timeout` (userspace, fires only when the read syscall returns) and unlike `SO_RCVTIMEO` (per-recv, defeated by drip-feeding), `TCP_USER_TIMEOUT` operates inside the kernel — exactly where wedged Ruby threads park.

**The wiring:**

- `lib/tcp_connection.rb` — `TcpConnection.with_timeout(seconds) { ... }` sets a thread-local default that applies to every TCP socket created inside the block.
- `config/initializers/tcp_user_timeout.rb` — prepends hooks on `Socket.tcp` and `TCPSocket.new`/`open` so every freshly-built outbound TCP socket gets `setsockopt(SOL_TCP, TCP_USER_TIMEOUT, ...)` applied automatically. Also sets `TcpConnection.global_default_seconds = 600` as a process-wide safety net (catches code paths without a `with_timeout` block).
- `app/jobs/application_job.rb` — `around_perform` wraps the block in `TcpConnection.with_timeout(max_execution_time - 5)` whenever the job class declares `max_execution_time`. 5s headroom lets the rescue handler run after the kernel raises. Critical-pool jobs (Priority::User::Waiting) ALSO get `with_timeout(CRITICAL_TIMEOUT - 1)` on top of the existing `Timeout.timeout(CRITICAL_TIMEOUT)` — the discard semantic stays, but now backed by a kernel bound for ppoll-blocked syscalls.
- `with_timeout` nesting takes the **min** of active and incoming values: a child block can never relax the parent's bound. `with_timeout(60) { with_timeout(600) { ... } }` keeps 60s as the active value throughout.
- `config/database.yml` — `tcp_user_timeout: 600000` is a libpq connection parameter (PG 12+) that does the same thing for Postgres connections.

**Linux-only.** macOS does not implement `TCP_USER_TIMEOUT` — `setsockopt` raises `Errno::ENOPROTOOPT` which we silently swallow. Dev work on Macs is unaffected; staging and prod (both Linux) get the enforcement.

**Pooled connections caveat.** `Net::HTTP::Persistent` and similar pools retain the bound from whichever code path opened the socket, not the active `with_timeout` block. Per-block tightening is best-effort for pooled clients; the global default is the operative bound for those.

**This makes most other timeout machinery redundant.** Once running clean in prod for 2+ weeks, the existing `Timeout.timeout` wrappers in `UserEmailGenerationJob#perform` and SDK per-request `request_timeout` parameters can be removed — the kernel handles it now.

### Reference: Anthropic client

`app/services/anthropic_adapter.rb`:
```ruby
@client = Anthropic::Client.new(
  api_key: api_key,
  timeout: 600,     # socket-level read/write timeout on Net::HTTP (C-level)
  max_retries: 0    # adapter manages its own retry loop — don't nest
)
```

The per-request `request_options: { timeout: request_timeout(params) }` on each `.create` call is fine as a tighter budget, but the socket-level 600s floor is what actually stops a wedged syscall.

### Adding a new HTTP client

When wiring up OpenAI, Firecrawl, Faraday, `Down`, `HTTParty`, or a raw `Net::HTTP` — before the first call ships, check:

- [ ] Timeout is set on the client/constructor, maps to socket `read_timeout` / `write_timeout`
- [ ] Only one retry layer is active (SDK's OR ours, not both)
- [ ] No `Timeout.timeout { ... }` wrapping the call

## DB Connection Hygiene

- Queue/worker DB pool sizing is set in `fly.toml` / `fly.staging.toml` via `QUEUE_DB_POOL` and `DB_POOL`. Don't bump threads in `config/queue.yml` without also updating the pool math.
- `SolidQueue` validates at boot: queue pool must be ≥ total worker threads + 2 (dispatcher + scheduler). Current: 18 threads + 2 = 20 min, pool 22 for headroom.
- Jobs should not hold long transactions across external API calls. Open a transaction, do DB work, commit, *then* call the API.

## Observability

- Every job sets Sentry tags (`job_class`, `job_queue`, `job_id`) and extras (`job_arguments`, `executions`) via `ApplicationJob.before_perform`. Errors surface with useful context.
- Process title updates per active job via `register_active_job` — `ps aux | grep ruby` on a worker VM shows what's running.
- Failed jobs live in `solid_queue_failed_executions`. Inspect via `bin/rails runner 'pp SolidQueue::FailedExecution.order(created_at: :desc).first(20).map { |e| [e.job.class_name, e.error["message"]] }'`.

## Pitfalls Checklist

Before merging a new job, confirm:

- [ ] Inherits from the right base class (`HighMemoryJob` if it spikes RAM)
- [ ] Sets `self.priority = Priority::...` (defaults to `:default` queue otherwise)
- [ ] `perform` is idempotent (guard on status, or handles `RecordNotUnique`)
- [ ] No bare `rescue StandardError` that swallows the error
- [ ] Uses `retry_on` / `discard_on` for known exception classes
- [ ] External HTTP clients set timeouts at construction (socket-level), not via `Timeout.timeout { ... }`
- [ ] Test covers both happy path AND re-entry (call `perform_now` twice)

## Key Files

| Area | Files |
|------|-------|
| Base classes | `app/jobs/application_job.rb`, `app/jobs/high_memory_job.rb` |
| Priority constants | `app/jobs/priority.rb` |
| Queue topology | `config/queue.yml` |
| DB pool / process commands | `fly.toml`, `fly.staging.toml` |
| DB pool config | `config/database.yml` |
