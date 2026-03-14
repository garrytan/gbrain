# Batch Processing & Long-Running Tasks

**Purpose:** Rake task patterns, batch processing requirements, and long-running task boilerplate.
**When to read:** Before ANY rake task, batch job, or long-running background task.
**Last updated:** 2026-02-22

> This is the authoritative source for rake task and batch processing rules. CLAUDE.md links here.

## Rake Tasks MUST Be Thin (CRITICAL)

**THIS IS THE #1 RECURRING SOURCE OF PRODUCTION BUGS. PAY ATTENTION.**

**Rake tasks are THIN ORCHESTRATION ONLY. ALL business logic MUST live in models/services with FULL test coverage. NO EXCEPTIONS.**

**All new rake tasks MUST be documented in MAINTENANCE.md.** Add the command under the appropriate section with a one-line description.

Rake tasks CANNOT be tested. Period. Every time logic lands in a rake task instead of a testable service, it ships untested and BREAKS IN PRODUCTION. The ONLY defense is writing service tests that verify the actual method signatures and response shapes you depend on.

**MANDATORY checklist before writing a rake task:**
1. Does it have conditional logic, error handling, or data transformation? -> **Extract to a service/model method**
2. Does it call external APIs or do complex queries? -> **Extract to a service/model method**
3. Can the core logic be unit tested? -> If no, **refactor until it can be**
4. The rake task should ONLY contain: log setup, `begin/rescue/ensure`, and calls to tested methods
5. **Is every service method called by this rake task covered by a test that verifies the correct method signature (constructor kwargs vs method kwargs)?** -> If no, **write that test before shipping**

## No Threads in Application Code (CRITICAL)

**NEVER use `Thread.new` in jobs, services, or controllers.** Ruby threads in app code fight the queue adapter's managed concurrency (Solid Queue), create zombie writes when killed mid-operation, and are nearly impossible to test correctly.

**Instead:**
- **Sequential calls** — if one API call takes <1s, just make it sequential
- **Separate jobs** — if you need true parallelism, enqueue separate jobs
- **`ActiveJob::Continuable`** (Rails 8.1) — for multi-step jobs with free restartability

This burned us: `Thread.new` + `Timeout.timeout` + `Thread#kill` in enrichment jobs caused 3 separate review iterations due to zombie thread writes.

## Multi-Step Jobs: Use ActiveJob::Continuable (Rails 8.1)

For jobs that iterate over a collection or run multiple stages, use `ActiveJob::Continuable` instead of custom progress tracking:

```ruby
class MyPipelineJob < ApplicationJob
  include ActiveJob::Continuable

  def perform(run_id)
    @run = MyRun.find(run_id)

    step(:stage_one) do |step|
      @run.items.find_each(start: step.cursor) do |item|
        process(item)
        step.advance! from: item.id  # checkpoint — resumes here on restart
      end
    end

    step(:stage_two) do
      finalize!
    end
  end
end
```

If the app restarts mid-job, it re-enqueues and picks up from the last `advance!`. No custom state tracking, no threads, no timeouts.

Docs: https://edgeapi.rubyonrails.org/classes/ActiveJob/Continuation.html

## Principles

**Interruptible, Re-runnable, Observable**

## MANDATORY Rake Task Requirements

- MUST log to `log/<task_name>.log` (gitignored, overwrites each run)
- MUST tee to both stdout AND file via `log` lambda
- MUST use `file.sync = true` for auto-flush
- MUST have top-level `begin/rescue => e` with backtrace (`e.backtrace.first(5)`)
- MUST print log file path at start
- Inner rescue blocks: `e.class`, `e.message`, AND first 3 backtrace lines
- MUST use millisecond timestamps: `[HH:MM:SS.mmm]`
- MUST use visual separators: `═══` for task start/end, `───` for steps
- MUST use status symbols: `▶` start, `✓` success, `✗` failure
- MUST track duration per step AND total duration
- Pass the logger lambda to jobs/services so sub-operations log to the same output

## MANDATORY Item-Level Logging (every loop iteration)

- Every item MUST get a log line with `[Model:ID]` identifier
- Loops MUST show progress: `[N/total] (pct%)`
- Loops over >10 items MUST show ETA after first few iterations
- Log first 10, then every 100th, then final item (avoid flooding on large sets)
- Include identifying info: source_type, title truncated, slug, etc.

## Complete Rake Task Boilerplate

See `x.rake`, `rag.rake` for real examples in the codebase.

```ruby
task :my_task => :environment do
  include GracefulShutdown
  log_path = Rails.root.join("log/my_task.log")
  log_file = File.open(log_path, "w")
  log_file.sync = true
  log = ->(msg) {
    line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
    puts line
    log_file.puts(line)
  }
  def kill_file_name; "my_task"; end

  begin
    task_start = Time.current
    log.call "═" * 60
    log.call "▶ MY TASK"
    log.call "  Log file: #{log_path}"
    log.call "  Kill file: touch tmp/.kill.my_task"
    log.call "═" * 60

    # Each step
    log.call ""
    log.call "▶ Step 1: Description"
    log.call "─" * 60
    step_start = Time.current

    items = MyModel.where(...)
    total = items.count
    log.call "  #{total} items to process"

    processed = 0
    items.find_each do |item|
      break if should_stop?
      processed += 1

      # Log first 10, every 100th, and last
      if processed <= 10 || processed % 100 == 0 || processed == total
        elapsed = Time.current - step_start
        rate = processed > 0 ? (elapsed / processed) : 0
        remaining = (total - processed) * rate
        eta = remaining > 1 ? " ETA: #{(remaining / 60).to_i}m #{(remaining % 60).to_i}s" : ""
        pct = total > 0 ? ((processed.to_f / total) * 100).round(1) : 0
        log.call "  → [#{processed}/#{total}] (#{pct}%)#{eta} [MyModel:#{item.id}] #{item.name.to_s.truncate(50)}"
      end

      do_work(item)
    end

    duration = (Time.current - step_start).round(1)
    log.call "✓ Step 1 complete: #{processed} processed (#{duration}s)"

    total_duration = (Time.current - task_start).round(1)
    log.call ""
    log.call "═" * 60
    log.call "✓ MY TASK COMPLETE (#{total_duration}s)"
    log.call "═" * 60
  rescue => e
    log.call "✗ FATAL: #{e.class}: #{e.message}"
    log.call e.backtrace.first(5).join("\n")
    raise
  ensure
    log_file.close
  end
end
```

### Example Output

```
[14:32:01.234] ════════════════════════════════════════════════════════════
[14:32:01.234] ▶ RAG SYNC
[14:32:01.234]   Log file: /app/log/rag_sync.log
[14:32:01.234]   Kill file: touch tmp/.kill.rag_sync
[14:32:01.235] ════════════════════════════════════════════════════════════
[14:32:01.240]
[14:32:01.240] ▶ Step 3: Queue ChunkContentJob for worthy sources
[14:32:01.240] ────────────────────────────────────────────────────────────
[14:32:01.340]   7167 worthy sources need chunking
[14:32:01.341]   → [1/7167] (0.0%) [ContentSource:123] tweet SF housing policy...
[14:32:01.342]   → [2/7167] (0.0%) [ContentSource:456] article YIMBY victory...
[14:32:01.350]   → [10/7167] (0.1%) [ContentSource:789] tweet Oakland school...
[14:32:01.890]   → [100/7167] (1.4%) ETA: 1m 12s [ContentSource:1234] tweet Budget...
[14:32:05.100]   → [7167/7167] (100.0%) [ContentSource:9999] article Final...
[14:32:05.101] ✓ Step 3 complete: 7167 jobs queued (3.9s)
```

## Graceful Shutdown

- Include `GracefulShutdown` concern
- Define `kill_file_name` for a short, memorable name
- Check `should_stop?` at start of each iteration
- MUST clean up kill file after graceful shutdown

## Thin Rake Task Examples

```ruby
# GOOD: Rake task is thin, logic is tested
task reanalyze: :environment do
  result = Writer.link_all!(logger: log)          # ← tested in writer_test.rb
  ReanalysisService.new(logger: log).run!          # ← tested in service test
end

# BAD: Logic buried in rake task, untested, breaks in prod
task reanalyze: :environment do
  ContentSource.where.not(author: nil).find_each do |source|
    writer = Writer.create!(name: source.author, slug: source.author.parameterize)  # crashes on unicode
    source.update_column(:writer_id, writer.id)
  end
end
```

## Service Logging Pattern (MANDATORY for new services)

All new services MUST include `VerboseLogging` concern and log with this format:
- `[ClassName:id].method_name - description`
- Use `indent do ... end` for nested operations
- Log start, progress, and completion of each major operation
- Log API calls with request/response details

**Example output:**
```
[ThreadIngestionService].process_urls - 3 URLs found
  [YouTubeUrlDetector].detect - YouTube video detected: abc123
  [YouTubeTranscriptService:abc123].fetch_transcript - calling Supadata API
    [YouTubeTranscriptService:abc123].fetch_transcript - success, 2345 chars
```

**Implementation:**
```ruby
class MyService
  include VerboseLogging

  def process
    log "[MyService].process - starting"
    indent do
      log "[MyService].process - step 1"
    end
  end
end
```

## Visual Log Format (for evals and major operations)

For high-visibility logs (evals, batch tasks, LLM calls), use this visual format:

```
═══════════════════════════════════════════════════════════════
▶ TASK START: Import users
───────────────────────────────────────────────────────────────
[14:32:01.234]   → Processing batch              batch=1/10
[14:32:01.891]   → Processing batch              batch=2/10
...
═══════════════════════════════════════════════════════════════
✓ TASK COMPLETE: Import users                   rows=1000 (4.2s)
```

**Key principles:**
- Double-line separators (═══) for major tasks
- Single-line separators (───) for loop iterations
- Timestamps: `[HH:MM:SS.mmm]`
- Indent nested operations with `→`
- Always include duration in ms/s at block completion
- Status symbols: `▶` start, `✓` success, `✗` failure

**For LLM calls with EVAL_VERBOSE=1:**
```
═══════════════════════════════════════════════════════════════
▶ LLM CALL: PostResearchService (Phase 1)
───────────────────────────────────────────────────────────────
INPUT:
  System: You are a research assistant...
  User: Research background context for...
───────────────────────────────────────────────────────────────
OUTPUT:
  Tool: complete_research
  {outline: {...}, sounds_like_garry: [...]}
═══════════════════════════════════════════════════════════════
✓ LLM COMPLETE: PostResearchService             tokens=4521 (12.3s)
```

**The core UX insight:** The message should POP, everything else (timestamps, metadata) should fade into the background visually.

## Kill Files

`touch tmp/.kill.ocr` (specific) or `touch tmp/.kill` (global)

| Job | Kill File |
|-----|-----------|
| ProcessJob | `.kill.process_job` |
| OCR | `.kill.ocr` |
| Transcriber | `.kill.transcribe` |
| Thread Enricher | `.kill.enricher` |
| Quote Fetcher | `.kill.quotes` |
| URL Crawler | `.kill.crawler` |
| Article Images | `.kill.images` |
| Media Import | `.kill.media_import` |
| Channel Classifier | `.kill.classifier` |
| News Scan | `.kill.news_scan` |
| YouTube Transcript | `.kill.youtube` |
| PDF Extraction | `.kill.pdf` |
| URL Fetcher | `.kill.url_fetcher` |
| RAG Sync | `.kill.rag_sync` |
