# Tracks individual work items within a ProcessJob/PostReingestJob run
# Used for debugging specific failures and gathering timing statistics
class ProcessingOutcome < ApplicationRecord
  # == Data Documentation ==
  # Result of a processing step within a ProcessingRun.
  #
  # == Status Lifecycle ==
  # running | success | failed
  #
  # == Key Columns ==
  # processing_run_id: integer.
  # operation_type: string.
  # service_name: string (nullable).
  # content_source_id: integer (nullable).
  # content_media_id: integer (nullable).
  # thread_id: string (nullable).
  # batch_number: integer (nullable).
  # pass_number: integer (nullable).
  # outcome: string.
  # duration_ms: float (nullable).
  # error_class: string (nullable).
  # error_message: text (nullable).
  # error_backtrace: text (nullable).
  # error_context: jsonb (nullable).
  # attempt_number: integer (nullable).
  # will_retry: boolean (nullable).
  # started_at: datetime (nullable).
  # completed_at: datetime (nullable).
  # status: string (nullable).
  # target_url: string (nullable).

  belongs_to :processing_run
  belongs_to :content_source, optional: true
  belongs_to :content_media, optional: true

  OUTCOMES = %w[success api_error timeout code_error rate_limited client_error server_error auth_error unknown_failure].freeze
  OPERATION_TYPES = %w[crawl youtube_transcript video_transcribe image_ocr llm_call x_api classify linkedin_enrichment block_list_check url_fetch media_processing analysis].freeze
  STATUSES = %w[running success failed].freeze

  validates :outcome, inclusion: { in: OUTCOMES }
  validates :operation_type, presence: true
  validates :status, inclusion: { in: STATUSES }, allow_nil: true

  # Legacy scopes (by outcome field)
  scope :successes, -> { where(outcome: "success") }
  scope :failures, -> { where.not(outcome: "success") }
  scope :code_errors, -> { where(outcome: "code_error") }
  scope :recent, ->(since = 7.days.ago) { where("started_at > ?", since) }
  scope :for_run, ->(run) { where(processing_run: run).order(:started_at) }

  # New real-time status scopes
  scope :status_running, -> { where(status: "running") }
  scope :status_success, -> { where(status: "success") }
  scope :status_failed, -> { where(status: "failed") }
  scope :in_progress, -> { status_running }
  scope :done, -> { status_success }

  def self.record_success(processing_run:, operation_type:, duration_ms:, service_name: nil, **opts)
    processing_run.outcomes.create!(
      operation_type: operation_type.to_s,
      service_name: service_name,
      outcome: "success",
      duration_ms: duration_ms,
      started_at: Time.current - (duration_ms / 1000.0).seconds,
      completed_at: Time.current,
      thread_id: Thread.current.object_id.to_s,
      **opts.slice(:content_source, :content_media, :batch_number, :pass_number, :attempt_number, :error_context)
    )
  end

  def self.record_failure(processing_run:, operation_type:, error:, duration_ms: nil, service_name: nil, **opts)
    outcome = classify_error(error)
    record = opts[:content_source] || opts[:content_media]

    processing_run.outcomes.create!(
      operation_type: operation_type.to_s,
      service_name: service_name,
      outcome: outcome,
      duration_ms: duration_ms,
      error_class: error.class.name,
      error_message: error.message.truncate(1000),
      error_backtrace: error.backtrace&.first(20)&.join("\n"),
      error_context: opts[:error_context] || {},
      will_retry: should_retry?(outcome, record),
      started_at: Time.current - ((duration_ms || 0) / 1000.0).seconds,
      completed_at: Time.current,
      thread_id: Thread.current.object_id.to_s,
      **opts.slice(:content_source, :content_media, :batch_number, :pass_number, :attempt_number)
    )
  end

  def self.classify_error(error)
    case error
    # Timeouts
    when Timeout::Error
      "timeout"

    # Code errors (bugs in our code)
    when NoMethodError, NameError, TypeError, ArgumentError
      "code_error"

    # Firecrawl specific errors
    when FirecrawlService::RateLimitError
      "rate_limited"
    when FirecrawlService::ClientError
      "client_error"  # 4xx - permanent (404, 403, etc)
    when FirecrawlService::ServerError
      "server_error"  # 5xx - transient (502, 503, etc)

    # OpenAI errors (via message patterns)
    when Faraday::TooManyRequestsError
      "rate_limited"
    when Faraday::UnauthorizedError, Faraday::ForbiddenError
      "auth_error"

    # Generic HTTP errors
    when Faraday::ClientError
      "client_error"
    when Faraday::ServerError
      "server_error"

    else
      # Fall back to message-based classification
      msg = error.message.to_s.downcase
      if msg =~ /429|rate.?limit|too.?many|quota/i
        "rate_limited"
      elsif msg =~ /401|403|unauthorized|forbidden|auth/i
        "auth_error"
      elsif msg =~ /404|not.?found/i
        "client_error"
      elsif msg =~ /500|502|503|504|server.?error|bad.?gateway|service.?unavailable/i
        "server_error"
      else
        "api_error"
      end
    end
  end

  def self.should_retry?(outcome, record)
    return false if outcome == "code_error"
    return false unless record
    (record.error_count || 0) < AppConstants.max_retry_count
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STATISTICS (for time estimation)
  # ═══════════════════════════════════════════════════════════════════════════

  def self.stats_for(operation_type, since: 7.days.ago)
    outcomes = where(operation_type: operation_type.to_s)
                 .where("started_at > ?", since)

    successes = outcomes.successes
    durations = successes.pluck(:duration_ms).compact.sort

    {
      operation_type: operation_type,
      total_calls: outcomes.count,
      success_count: successes.count,
      error_rate: outcomes.count.positive? ? (outcomes.failures.count.to_f / outcomes.count * 100).round(1) : 0,
      avg_duration_ms: durations.any? ? (durations.sum / durations.count).round(1) : nil,
      p50_duration_ms: percentile(durations, 50),
      p95_duration_ms: percentile(durations, 95)
    }
  end

  def self.all_stats(since: 7.days.ago)
    OPERATION_TYPES.map { |op| stats_for(op, since: since) }
  end

  private_class_method def self.percentile(arr, p)
    return nil if arr.empty?
    arr[(p / 100.0 * (arr.length - 1)).floor]
  end

  # Human-readable status for admin UI
  def status_badge_class
    case outcome
    when "success" then "bg-green-100 text-green-800"
    when "api_error" then "bg-yellow-100 text-yellow-800"
    when "timeout" then "bg-orange-100 text-orange-800"
    when "code_error" then "bg-red-100 text-red-800"
    when "rate_limited" then "bg-purple-100 text-purple-800"
    when "client_error" then "bg-amber-100 text-amber-800"  # Permanent failures (4xx)
    when "server_error" then "bg-orange-100 text-orange-800"  # Transient failures (5xx)
    when "auth_error" then "bg-pink-100 text-pink-800"
    else "bg-gray-100 text-gray-800"
    end
  end
end
