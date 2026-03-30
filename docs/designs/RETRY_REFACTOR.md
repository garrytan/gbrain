# Stale Job Detection & Retry — Full Refactor

> **Status:** MOSTLY SHIPPED. `GenerationStalenessDetector` concern exists and is used by Post, Story, XThread, and YSM controllers. `StaleRunCleanupService` runs every 15 minutes for automatic recovery. `/admin/stuck_jobs` dashboard monitors all content types.
> **Last updated:** 2026-03-29

## Problem

Background jobs can get stuck in "generating" forever when:
- The Solid Queue worker isn't running
- The worker process crashes (OOM, segfault, kill -9)
- An inner rescue swallows a `Timeout::Error` (inherits from `RuntimeError`)
- The job hangs on an external API call

Post has a battle-tested 2-layer defense. Event/Story/XThread have **zero** detection.

## Current State Map

```
                    POST (gold standard)           EVENT/STORY/XTHREAD (current)
                    ════════════════════           ══════════════════════════════
  JOB LAYER:        AsyncStateSafetyNet            ✅ GenerationStalenessDetector
                    (ensure block clears             (shared concern, used by all)
                     async_job_type on exit)

  CONTROLLER:       clear_stale_generation!         ✅ clear_stale_generation!
                    (GenerationStalenessDetector      (10 min timeout for Story/XThread,
                     with per-job-type timeouts)       15 min for YSM)

  TIMESTAMP:        async_job_started_at            ✅ generation_started_at
                    (dedicated column, set             (dedicated column on all models)
                     before perform_later)

  STATUS FIELD:     generation_status               generation_status (Story/XThread)
                    async_job_type                   you_should_meet_status (Event)
                    (two-field system)               (single field, no job type tracking)

  RECOVERY:         Auto-clears to "generated"      ✅ Auto-clears to "failed"
                    or "edited", admin can retry      Admin can retry via regenerate
                    StaleRunCleanupService (15min)    StaleRunCleanupService covers posts
```

## Proposed Architecture

### Shared Controller Concern: `GenerationStalenessDetector`

A controller concern that any admin controller can include. Provides a single method
with overridable hooks for model-specific behavior.

```ruby
# app/controllers/concerns/generation_staleness_detector.rb

module GenerationStalenessDetector
  extend ActiveSupport::Concern

  private

  # Call this at the top of any generation_status polling endpoint.
  #
  # Options:
  #   record:         — the AR record to check (required)
  #   status_field:   — symbol, e.g. :generation_status (default)
  #   active_values:  — array of "in-progress" statuses (default: ["generating"])
  #   timeout:        — Duration (default: 15.minutes)
  #   started_field:  — symbol for the timestamp column (default: :generation_started_at)
  #   failed_status:  — what to set on timeout (default: "failed")
  #   error_field:    — optional field to write error message (e.g. :you_should_meet_progress)
  #   on_stale:       — optional lambda for extra cleanup (ProcessingRun marking, etc.)
  #
  def clear_stale_generation!(record,
    status_field: :generation_status,
    active_values: %w[generating],
    timeout: 15.minutes,
    started_field: :generation_started_at,
    failed_status: "failed",
    error_field: nil,
    on_stale: nil)

    current_status = record.send(status_field)
    return unless active_values.include?(current_status)

    started_at = record.send(started_field)
    return unless started_at.present? && started_at < timeout.ago

    Rails.logger.warn "[StaleJobSweeper] Clearing stale #{status_field} for " \
                      "#{record.class.name}##{record.id} " \
                      "(started #{started_at.iso8601}, threshold #{timeout.inspect})"

    updates = { status_field => failed_status }
    updates[error_field] = "Generation timed out after #{timeout.inspect} — please retry." if error_field
    record.update_columns(updates)

    on_stale&.call(record)
    record.reload
  rescue => e
    Rails.logger.error "[StaleJobSweeper] Failed to clear stale generation for " \
                       "#{record.class.name}##{record.id}: #{e.class}: #{e.message}"
  end
end
```

### Usage in Controllers

```ruby
# YSM
class Admin::Events::YouShouldMeetController < Admin::BaseController
  include GenerationStalenessDetector

  def generation_status
    clear_stale_generation!(@event,
      status_field: :you_should_meet_status,
      active_values: %w[generating validating],
      timeout: 15.minutes,
      started_field: :generation_started_at,
      error_field: :you_should_meet_progress)
    # ... render json
  end
end

# Story
class Admin::StoriesController < Admin::BaseController
  include GenerationStalenessDetector

  def generation_status
    clear_stale_generation!(@story, timeout: 10.minutes)
    # ... render json
  end
end

# XThread
class Admin::XThreadsController < Admin::BaseController
  include GenerationStalenessDetector

  def generation_status
    clear_stale_generation!(@x_thread, timeout: 10.minutes)
    # ... render json
  end
end

# Post (refactored from inline clear_stale_async_job!)
class Admin::PostsController < Admin::BaseController
  include GenerationStalenessDetector

  def generation_status
    clear_stale_generation!(@post,
      started_field: :async_job_started_at,
      timeout: STALE_JOB_TIMEOUTS[@post.async_job_type] || 45.minutes,
      failed_status: @post.structured_content&.dig("fact_check").present? ? "edited" : "generated",
      on_stale: ->(post) {
        # Mark stuck ProcessingRun as timed out
        stuck_run = post.processing_runs.where(status: "running").order(created_at: :desc).first
        stuck_run&.update_columns(status: "timeout", completed_at: Time.current,
                                  duration_ms: (Time.current - stuck_run.started_at) * 1000)
        # Clear async state
        post.update_columns(async_job_type: nil, async_job_started_at: nil)
      })
    # ... render json
  end
end
```

### Dedicated Timestamp: `generation_started_at`

**Why not `updated_at`?**
- `update!` on any field resets `updated_at`, restarting the timeout clock
- YSM's `update_column(:you_should_meet_progress, msg)` doesn't touch `updated_at` (good),
  but that's an implementation detail that could break if someone changes it to `update!`
- Post solved this correctly with `async_job_started_at` — follow the same pattern

**Migration:**

```ruby
class AddGenerationStartedAtToModels < ActiveRecord::Migration[8.1]
  def change
    add_column :events, :generation_started_at, :datetime
    add_column :stories, :generation_started_at, :datetime
    add_column :x_threads, :generation_started_at, :datetime
  end
end
```

**Set before `perform_later`:**

```ruby
# In each controller's generate/regenerate action:
@event.update!(
  you_should_meet_status: "generating",
  generation_started_at: Time.current,  # ← ADD THIS
  ...
)
YouShouldMeetGenerateJob.perform_later(@event.id)
```

## State Machine

```
  ┌───────┐                     ┌────────────┐
  │ idle  │───── generate ─────▶│ generating │◄─── retry
  └───────┘                     └─────┬──────┘       │
      ▲                               │              │
      │                    ┌──────────┼──────────┐   │
      │                    ▼          ▼          ▼   │
      │              ┌─────────┐ ┌────────┐ ┌────────┤
      │              │  ready  │ │ failed │ │ STALE  │
      │              │/generated│ │        │ │(auto)  │
      │              └─────────┘ └────┬───┘ └───┬────┘
      │                    │          │         │
      └────────────────────┘──────────┘─────────┘
                        (all can retry)

  STALE transition:
    Triggered by controller poll endpoint when
    generation_started_at < TIMEOUT.ago
    → sets status to "failed"
    → sets error/progress message
    → logs warning
```

## Timeout Values

| Job | Timeout | Rationale |
|-----|---------|-----------|
| Post regen/reingest | 45 min (existing `STALE_JOB_DEFAULT_TIMEOUT`) | Multi-step pipeline, MEGA synthesis |
| Post fact-check | 15 min (existing `STALE_JOB_TIMEOUTS`) | Single LLM call |
| YSM generate | 15 min | LLM themes + embeddings + concurrent summarize |
| Story regenerate | 10 min | Single LLM call for title/TLDR/commentary |
| XThread design/assemble | 10 min | Single LLM call |

## Error & Rescue Map

```
METHOD/CODEPATH                        | WHAT CAN GO WRONG              | EXCEPTION CLASS
───────────────────────────────────────|─────────────────────────────────|─────────────────────
clear_stale_generation!                | Record status changed by job    | None (race, harmless)
                                       | DB connection lost              | ActiveRecord::ConnectionError
                                       | Column doesn't exist (deploy)  | ActiveRecord::StatementInvalid
                                       | Concurrent update (two polls)  | None (update_columns idempotent)
```

**Critical implementation rules:**
- **MUST use `update_columns`** not `update!` — avoids validation failures and optimistic locking
- **Concern's rescue MUST be broad** (`rescue => e` with logging) — safety net must never crash the poll endpoint
- **Deploy ordering:** Migration MUST run before deploy (column doesn't exist → `StatementInvalid`)

## Race Condition Analysis

**Job completes while sweeper is clearing:**
- Sweeper checks status is "generating" → true
- Job finishes, sets status to "ready"
- Sweeper runs `update_columns(status: "failed")`
- Result: job's work is persisted but status incorrectly shows "failed"
- Impact: Low — admin sees "failed", clicks retry, gets fresh generation
- Mitigation (future): Jobs could use `WHERE status = 'generating'` conditional update

**Two polls fire simultaneously:**
- Both check status → "generating"
- Both call `update_columns` → idempotent, same result
- No harm

## Complete Job Catalog

### Jobs with Status Tracking (need stale detection)

| Job | Queue | Timeout | Status Field | Model | Has Stale Detection? |
|-----|-------|---------|--------------|-------|---------------------|
| PostRegenerationJob | :high | 10-40 min | `post.generation_status` | Post | ✅ `clear_stale_async_job!` |
| PostReingestJob | :high | 10-40 min | `post.generation_status` | Post | ✅ `clear_stale_async_job!` |
| FactCheckJob | :high | 15 min | `post.generation_status` | Post | ✅ `clear_stale_async_job!` |
| YouShouldMeetGenerateJob | :low | 15 min | `event.you_should_meet_status` | Event | ✅ GenerationStalenessDetector |
| StoryRegenerationJob | :high | 10 min | `story.generation_status` | Story | ✅ GenerationStalenessDetector |
| XThreadAutoDesignJob | :high | 10 min | `x_thread.generation_status` | XThread | ✅ GenerationStalenessDetector |
| XThreadDesignJob | :high | 10 min | `x_thread.generation_status` | XThread | ✅ GenerationStalenessDetector |
| XThreadAssembleJob | :high | 10 min | `x_thread.generation_status` | XThread | ✅ GenerationStalenessDetector |

### Jobs without Status Tracking (fire-and-forget, lower priority)

| Job | Queue | Notes |
|-----|-------|-------|
| GenerateFeaturedImageJob | :low | 5 min Timeout.timeout, silent fail, no status field |
| DigestGenerationJob | :low | `digest_run.status`, bulk operation |
| YouShouldMeetSendJob | :bulk | Email status tracking, separate concern |
| YouShouldMeetMailJob | :bulk | Individual email, ResendRetryable |

## Existing Patterns to Reuse

| File | What | Reuse How |
|------|------|-----------|
| `app/jobs/concerns/async_state_safety_net.rb` | Job-side ensure block | Reference pattern; extend to other job classes |
| `app/controllers/admin/posts_controller.rb:964-996` | `clear_stale_async_job!` | Refactor into shared concern |
| `app/javascript/controllers/poll_generation_controller.js` | Frontend polling with elapsed timer | Reuse for Story/XThread spinners |
| `app/views/admin/posts/_generation_spinner.html.erb` | Spinner partial with server start time | Share across admin views |

## Failure Modes Registry

```
FAILURE MODE                              | RESCUED? | TEST? | USER SEES?        | LOGGED?
──────────────────────────────────────────|──────────|───────|───────────────────|────────
Worker not running, job queued forever    | ✅ sweep | TODO  | "Timed out" + retry| ✅ WARN
Worker crashes mid-job                    | ✅ sweep | TODO  | "Timed out" + retry| ✅ WARN
Inner rescue swallows Timeout::Error      | ✅ ASSN  | exist | Auto-cleared      | ✅ WARN
Two polls fire simultaneously             | ✅ safe  | TODO  | Nothing (idem.)   | N/A
Job completes during stale clear          | ⚠️ race  | TODO  | "Failed" (wrong)  | ✅ WARN
Queue backs up, job starts late           | ✅ sweep | TODO  | "Timed out" + retry| ✅ WARN
```

## Test Requirements

### Unit tests for `GenerationStalenessDetector`
- Stale record detected → status cleared to "failed", message set, logged
- Not stale (within timeout) → no change
- Not generating (status is "ready"/"idle") → no change
- No timestamp (`generation_started_at` is nil) → no change
- Race condition: set timestamp 1s before threshold, poll twice → idempotent
- Custom `on_stale` callback fires

### Post refactor tests
- Existing `clear_stale_async_job!` behavior preserved:
  - Chaining detection: Part A → Part B with different `async_job_type` → skip
  - ProcessingRun marked as "timeout" with duration
  - Smart fallback: fact_check data → "edited", otherwise → "generated"
  - `async_job_type` and `async_job_started_at` cleared

### Integration tests per controller
- YSM: stuck "generating" 20 min → poll returns "failed" → page shows retry button
- Story: stuck "generating" 15 min → poll returns "failed"
- XThread: stuck "generating" 15 min → poll returns "failed"

## Expansion Features (Future)

### Elapsed time on all spinners
Post already shows "Generating... 2m 30s" via `poll_generation_controller.js` using
`async_job_started_at`. Extend to YSM/Story/XThread using `generation_started_at`.

### "Usually takes < X minutes" hint
Add hint text in spinner UI: "This usually takes less than 15 minutes."
Helps set expectations and makes timeouts less surprising.

### Admin stuck-jobs dashboard
Single page at `/admin/stuck_jobs` showing all currently-generating items across all models.
Columns: Model, ID, Name, Status, Started At, Elapsed, Actions (Clear/Retry).
Useful for ops monitoring without knowing which specific admin page to visit.

### Auto-retry
Instead of clearing to "failed", automatically re-enqueue the job once.
Add `retry_count` column to track retries. Only auto-retry once; after that, "failed".
Handles transient worker crashes without admin intervention.

### Proactive alerting
Periodic job (every 5 min) scanning for stuck generations across all models.
Sends Slack or email alert to admins with list of stuck items.
Don't wait for someone to view the admin page.

## Implementation Order

1. Migration: `generation_started_at` columns on events, stories, x_threads
2. Shared concern: `GenerationStalenessDetector`
3. Wire up YSM controller (replace inline `clear_stale_ysm_generation!`)
4. Wire up Story controller
5. Wire up XThread controller
6. Refactor Post controller (highest risk — do last, test thoroughly)
7. Set `generation_started_at` in all generate/regenerate controller actions
8. Tests for all of the above
9. Update CLAUDE.md with the pattern
