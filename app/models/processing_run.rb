# Tracks overall ProcessJob executions - one row per job run
# Used for observability, debugging, and estimating job completion times
class ProcessingRun < ApplicationRecord
  # == Data Documentation ==
  # Tracks a content processing pipeline run with timing metadata JSONB.
  #
  # == Status Lifecycle ==
  # running | complete | failed | degraded | timeout
  #
  # == Key Columns ==
  # job_id: string.
  # job_type: string (nullable).
  # x_post_id: integer (nullable).
  # content_bundle_id: integer (nullable).
  # status: string (nullable).
  # final_step: string (nullable).
  # started_at: datetime (nullable).
  # completed_at: datetime (nullable).
  # duration_ms: float (nullable).
  # estimated_duration_ms: float (nullable).
  # work_items_total: integer (nullable).
  # work_items_success: integer (nullable).
  # work_items_failed: integer (nullable).
  # error_class: string (nullable).
  # error_message: text (nullable).
  # error_backtrace: text (nullable).
  # degraded_reason: string (nullable).
  # degraded_details: jsonb (nullable).
  # post_id: integer (nullable).
  # current_step_detail: jsonb (nullable).
  # phase_1_started_at: datetime (nullable).
  # phase_1_completed_at: datetime (nullable).
  # phase_2_started_at: datetime (nullable).
  # phase_2_completed_at: datetime (nullable).
  # research_prompt: text (nullable).
  # research_response: text (nullable).
  # generation_prompt: text (nullable).
  # generation_response: text (nullable).
  # user_id: integer (nullable).
  # phase_3_started_at: datetime (nullable).
  # phase_3_completed_at: datetime (nullable).
  # metadata: jsonb (nullable).
  # content_source_id: integer (nullable).

  belongs_to :x_post, optional: true
  belongs_to :post, optional: true
  belongs_to :content_bundle, optional: true
  belongs_to :user, optional: true
  belongs_to :content_source, optional: true
  has_many :outcomes, class_name: "ProcessingOutcome", dependent: :delete_all
  has_many :superseded_versions, class_name: "PostVersion",
           foreign_key: :superseded_by_processing_run_id, dependent: :nullify

  STATUSES = %w[running complete failed degraded timeout].freeze

  validates :job_id, presence: true, uniqueness: true
  validates :status, inclusion: { in: STATUSES }

  # Diagnostic: log all timeout transitions with caller trace to identify
  # the source of mystery 202-second timeouts.
  before_save :log_timeout_transition, if: -> { status_changed? && status == "timeout" }

  # Live-update the per-newsroom Sync status pages when an XIngestionJob
  # run is created or transitions. Each subscribing newsroom's page (Recent
  # ingestion runs panel + queue depth) morphs without a manual refresh.
  after_save_commit :broadcast_sync_refresh, if: :sync_broadcastable?

  scope :recent, ->(since = 24.hours.ago) { where("started_at > ?", since).order(started_at: :desc) }
  scope :running, -> { where(status: "running") }
  scope :failed, -> { where(status: "failed") }
  scope :degraded, -> { where(status: "degraded") }
  scope :successful, -> { where(status: "complete") }

  # Create a new run tracking record
  def self.start!(job_id:, x_post: nil, post: nil, content_bundle: nil, user: nil, content_source: nil, estimated_duration_ms: nil, job_type: "ProcessJob", metadata: nil)
    create!(
      job_id: job_id,
      job_type: job_type,
      x_post: x_post,
      post: post,
      content_bundle: content_bundle,
      user: user,
      content_source: content_source,
      status: "running",
      started_at: Time.current,
      estimated_duration_ms: estimated_duration_ms,
      metadata: metadata || {}
    )
  end

  def complete!(final_step:)
    update!(
      status: "complete",
      final_step: final_step,
      completed_at: Time.current,
      duration_ms: calculate_duration_ms
    )
    update_outcome_counts!
    # Invalidate cached cost so flush job recalculates from ApiUsageLogs
    post&.update_column(:cached_cost_cents, nil) if post_id.present?
  end

  def fail!(error:, final_step: nil)
    update!(
      status: "failed",
      final_step: final_step,
      completed_at: Time.current,
      duration_ms: calculate_duration_ms,
      error_class: error.class.name,
      error_message: error.message.truncate(1000),
      error_backtrace: error.backtrace&.first(20)&.join("\n")
    )
    update_outcome_counts!
  end

  def degrade!(reason:, details: {}, final_step: nil)
    update!(
      status: "degraded",
      final_step: final_step,
      completed_at: Time.current,
      duration_ms: calculate_duration_ms,
      degraded_reason: reason,
      degraded_details: details
    )
    update_outcome_counts!
  end

  def timeout!(final_step: nil)
    update!(
      status: "timeout",
      final_step: final_step,
      completed_at: Time.current,
      duration_ms: calculate_duration_ms,
      degraded_reason: "timeout"
    )
    update_outcome_counts!
  end

  def update_outcome_counts!
    update!(
      work_items_total: outcomes.count,
      work_items_success: outcomes.successes.count,
      work_items_failed: outcomes.failures.count
    )
  end

  def success_rate
    return 0 if work_items_total.zero?
    (work_items_success.to_f / work_items_total * 100).round(1)
  end

  def duration_seconds
    return nil unless duration_ms
    (duration_ms / 1000.0).round(1)
  end

  # Get the primary target (XPost or Post) for this run
  def target
    x_post || post || content_source || user
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # REAL-TIME TELEMETRY (for agentic tool calls)
  # ═══════════════════════════════════════════════════════════════════════════

  # Update step detail (reads fresh from DB, merges, writes back)
  def update_step_detail(updates)
    reload  # Get fresh state from DB
    current = current_step_detail || {}
    update_columns(current_step_detail: current.merge(updates.stringify_keys))
  end

  # Record a tool call (atomic increment to avoid race conditions)
  def record_tool_call(tool_name)
    # Do everything in a single atomic SQL update to avoid race conditions
    timestamp = Time.current.iso8601
    ProcessingRun.where(id: id).update_all(<<~SQL)
      current_step_detail = jsonb_set(
        jsonb_set(
          jsonb_set(
            COALESCE(current_step_detail, '{}'),
            '{tool_call_count}',
            (COALESCE(current_step_detail->>'tool_call_count', '0')::int + 1)::text::jsonb
          ),
          '{last_tool}',
          #{ProcessingRun.connection.quote(tool_name.to_json)}::jsonb
        ),
        '{last_tool_at}',
        #{ProcessingRun.connection.quote(timestamp.to_json)}::jsonb
      )
    SQL
  end

  # Record a tool error (for display in queue:doing)
  def record_tool_error(error_message)
    update_step_detail(last_error: error_message.to_s.truncate(255))
  end

  # Record failure with full error details
  def record_failure(error)
    update!(
      status: "failed",
      completed_at: Time.current,
      duration_ms: calculate_duration_ms,
      error_class: error.class.name,
      error_message: error.message.truncate(1000),
      error_backtrace: error.backtrace&.first(10)&.join("\n")
    )
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # PHASE TIMING
  # ═══════════════════════════════════════════════════════════════════════════

  def start_phase_1!
    update_columns(phase_1_started_at: Time.current)
  end

  def complete_phase_1!(research_prompt: nil, research_response: nil)
    attrs = { phase_1_completed_at: Time.current }
    attrs[:research_prompt] = research_prompt if research_prompt.present?
    attrs[:research_response] = research_response if research_response.present?
    update_columns(attrs)
  end

  def start_phase_2!
    update_columns(phase_2_started_at: Time.current)
  end

  def complete_phase_2!(generation_prompt: nil, generation_response: nil)
    attrs = { phase_2_completed_at: Time.current }
    attrs[:generation_prompt] = generation_prompt if generation_prompt.present?
    attrs[:generation_response] = generation_response if generation_response.present?
    update_columns(attrs)
  end

  def start_phase_3!
    update_columns(phase_3_started_at: Time.current)
  end

  def complete_phase_3!
    update_columns(phase_3_completed_at: Time.current)
  end

  # Phase durations in seconds
  def phase_1_duration
    return nil unless phase_1_started_at && phase_1_completed_at
    (phase_1_completed_at - phase_1_started_at).round(1)
  end

  def phase_2_duration
    return nil unless phase_2_started_at && phase_2_completed_at
    (phase_2_completed_at - phase_2_started_at).round(1)
  end

  def phase_3_duration
    return nil unless phase_3_started_at && phase_3_completed_at
    (phase_3_completed_at - phase_3_started_at).round(1)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # SUB-STEP TIMING (from metadata["timings"])
  # ═══════════════════════════════════════════════════════════════════════════

  # Returns an array of { name:, duration_ms:, percentage: } for admin UI.
  # Handles missing/partial timing data gracefully (crash recovery scenario).
  TIMING_STEP_ORDER = %w[
    rag_materialization phase_1b_briefing phase_2_prompt_build
    phase_2_llm_call post_process_body phase_3_source_audit
  ].freeze

  def timing_waterfall
    timings = metadata&.dig("timings")
    return [] unless timings.is_a?(Hash) && timings.any?

    total_ms = timings.sum { |_, v| v.is_a?(Hash) ? (v["duration_ms"] || 0) : 0 }
    return [] if total_ms.zero?

    TIMING_STEP_ORDER.filter_map do |step|
      data = timings[step]
      next unless data.is_a?(Hash) && data["duration_ms"]
      {
        name: step.titleize,
        duration_ms: data["duration_ms"],
        percentage: (data["duration_ms"].to_f / total_ms * 100).round(1)
      }
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # COST CORRELATION (via ApiUsageLog)
  # ═══════════════════════════════════════════════════════════════════════════

  def api_usage_logs
    ApiUsageLog.where(correlation_id: job_id)
  end

  def total_cost_cents
    api_usage_logs.sum(:estimated_cost_cents)
  end

  def cost_by_model
    api_usage_logs.group(:model).sum(:estimated_cost_cents)
  end

  private

  def calculate_duration_ms
    return nil unless started_at
    ((Time.current - started_at) * 1000).round(1)
  end

  def log_timeout_transition
    elapsed = started_at ? ((Time.current - started_at).round(1)) : "unknown"
    Rails.logger.warn "[ProcessingRun##{id}] status → timeout " \
      "(elapsed: #{elapsed}s, final_step: #{final_step.inspect}, " \
      "degraded_reason: #{degraded_reason.inspect})"
    Sentry.capture_message("ProcessingRun timeout transition",
      level: :info, extra: { run_id: id, elapsed_seconds: elapsed,
        final_step: final_step, degraded_reason: degraded_reason,
        caller_trace: caller.first(10) }) if defined?(Sentry)
  end

  def sync_broadcastable?
    job_type == "XIngestionJob" && metadata.present? && metadata["x_account_id"].present?
  end

  def broadcast_sync_refresh
    account_id = metadata["x_account_id"]
    NewsroomXAccount.where(x_account_id: account_id).find_each do |join|
      Turbo::StreamsChannel.broadcast_refresh_later_to([join, :sync])
    end
  rescue => e
    Rails.logger.warn "[ProcessingRun##{id}] sync broadcast failed: #{e.class}: #{e.message}"
  end
end
