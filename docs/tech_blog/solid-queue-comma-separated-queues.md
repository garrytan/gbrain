# The Solid Queue Config Bug That Will Waste Your Entire Afternoon

Solid Queue is the default background job backend in Rails 8. It's good software. But there's a config footgun in `queue.yml` that will silently break your workers with zero errors, zero warnings, and zero indication that anything is wrong.

## The Bug

Here's what most people write in `config/queue.yml`:

```yaml
workers:
  - queues: "high,default"
    threads: 3
    polling_interval: 0.1
```

This looks correct. It's how you'd specify multiple queues in Sidekiq, Resque, and basically every other job backend. Solid Queue even displays it this way in `ps` output:

```
solid-queue-worker(1.3.1): waiting for jobs in high,default
```

Everything looks fine. Workers start. They register in the database. They heartbeat. They show CPU usage. `ps` says they're "waiting for jobs."

They will never process a single job.

## What's Actually Happening

Solid Queue doesn't split comma-separated strings. When you write `queues: "high,default"`, the Worker class does this:

```ruby
@queues = Array(options[:queues]).map(&:freeze).freeze
```

`Array("high,default")` returns `["high,default"]` — an array with one element. Not `["high", "default"]`. So the worker polls for a queue literally named `"high,default"`:

```sql
SELECT * FROM solid_queue_ready_executions
WHERE queue_name = 'high,default'
FOR UPDATE SKIP LOCKED
```

That queue doesn't exist. No jobs match. The worker dutifully polls every 100ms, finds nothing, and goes back to sleep. Forever.

## Why It's Hard to Catch

This is the worst kind of bug: everything looks healthy.

- `ps aux` shows workers alive and using CPU
- `SolidQueue::Process` records exist with fresh heartbeats
- Workers show "waiting for jobs in high,default" — looks right!
- No errors in logs
- No warnings
- No exceptions
- Jobs pile up in `solid_queue_ready_executions` with `queue_name = 'high'`
- Workers poll for `queue_name = 'high,default'`
- Nothing connects these two facts unless you go looking

We spent hours debugging this. We checked:
- Fork supervisor vs async mode (same result in both)
- Database connections after fork
- PostGIS adapter compatibility
- Semaphore locks and blocked executions
- Connection pool sizes
- Rails executor/reloader interference

The claim SQL worked perfectly when called directly from `rails runner`. The DB was fine. The connections were fine. Everything was fine except the one thing that wasn't.

## The Fix

Use a YAML array:

```yaml
workers:
  - queues:
      - high
      - default
    threads: 3
    polling_interval: 0.1
```

That's it.

## How We Found It

We monkey-patched the `poll` method to log what the worker was actually doing:

```ruby
def poll
  STDERR.puts "queues=#{queues} idle_threads=#{pool.idle_threads}"
  # ...
end
```

Output:
```
queues=["high,default"] idle_threads=3
```

One element. Not two. That's when it clicked.

## How To Check If You're Affected

```ruby
# In rails console
SolidQueue::ReadyExecution.count  # If this is growing...
SolidQueue::ClaimedExecution.count  # ...and this stays at 0...
# ...check your queue.yml
```

Or just look at your `config/queue.yml`. If you see `queues: "high,default"` or any comma-separated string with multiple queue names, you have this bug.

## Should Solid Queue Fix This?

Probably. A one-line fix in `Worker#initialize` would handle it:

```ruby
@queues = Array(options[:queues]).flat_map { |q| q.to_s.split(",").map(&:strip) }.map(&:freeze).freeze
```

The comma-separated format is a natural thing to write, it's how other backends work, and the silent failure mode is terrible. At minimum, SQ should warn when a queue name contains a comma.

Until then: YAML arrays. Always.
