# Tracks external API usage across all services with Redis-buffered writes.
#
# ═══ Write path ═══
#
#   Service (Anthropic, Firecrawl, X API, ...)
#       │
#       ▼
#   ApiUsageLog.track!(service:, operation:, ...)
#       │
#       ▼
#   REDIS LPUSH (capped at 10K, ~0.1ms, non-blocking)
#       + Sentry breadcrumb
#
# ═══ Flush path (every 5 min) ═══
#
#   ApiUsageLogFlushJob
#       │
#       ▼
#   ApiUsageLog.flush!
#       │
#       ▼
#   SETNX lock → RENAME buffer→flushing → LRANGE → validate → insert_all → DEL
#
# metadata must NEVER contain prompt text, user messages, or PII.
# Allowed: tool_names, stop_reason, retry_count, cache_hit, thinking_enabled,
# rate_limit_remaining, result_count, account, requests.
#
class ApiUsageLog < ApplicationRecord
  # == Data Documentation ==
  # Tracks LLM API usage (model, tokens, cost, duration) per request.
  #
  # == Key Columns ==
  # service: string.
  # operation: string.
  # model: string (nullable).
  # input_tokens: integer (nullable).
  # output_tokens: integer (nullable).
  # estimated_cost_cents: decimal (nullable).
  # duration_ms: integer (nullable).
  # status: string (nullable).
  # error_class: string (nullable).
  # caller_class: string (nullable).
  # correlation_id: string (nullable).
  # user_id: integer (nullable).
  # metadata: jsonb (nullable).
  # recorded_at: datetime.

  BUFFER_KEY = "api_usage_logs:buffer"
  FLUSHING_KEY = "api_usage_logs:flushing"
  LOCK_KEY = "api_usage_logs:lock"
  LOCK_TTL = 60 # seconds
  BUFFER_CAP = 10_000
  REQUIRED_FIELDS = %w[service operation recorded_at].freeze

  SERVICES = %w[anthropic firecrawl exa x_api embedding vision ocr].freeze

  belongs_to :user, optional: true

  # ── Scopes (follow CaptainApiLog pattern) ──

  scope :by_service, ->(service) { where(service: service) }
  scope :by_status, ->(status) { where(status: status) }
  scope :by_date_range, ->(start_time, end_time) { where(created_at: start_time..end_time) }
  scope :llm_calls, -> { where(service: "anthropic") }
  scope :errors, -> { where(status: "error") }
  scope :rate_limited, -> { where(status: "rate_limited") }
  scope :since, ->(time) { where(created_at: time..) }
  scope :today, -> { where(created_at: Time.current.beginning_of_day..) }

  # ── Aggregation scopes ──

  def self.daily_cost_by_model(since: 7.days.ago)
    where(created_at: since..)
      .where.not(model: nil)
      .group("DATE(created_at)", :model)
      .sum(:estimated_cost_cents)
  end

  def self.daily_cost_by_service(since: 7.days.ago)
    where(created_at: since..)
      .group("DATE(created_at)", :service)
      .sum(:estimated_cost_cents)
  end

  def self.daily_cost_by_caller(since: 7.days.ago)
    where(created_at: since..)
      .group(:caller_class)
      .order("sum_estimated_cost_cents DESC")
      .limit(10)
      .sum(:estimated_cost_cents)
  end

  def self.total_cost(since: 7.days.ago)
    where(created_at: since..).sum(:estimated_cost_cents)
  end

  def self.error_rate_by_service(since: 7.days.ago)
    logs = where(created_at: since..)
    totals = logs.group(:service).count
    error_counts = logs.errors.group(:service).count

    totals.map do |service, total|
      errors = error_counts[service] || 0
      [service, { total: total, errors: errors, rate: total > 0 ? (errors.to_f / total * 100).round(1) : 0.0 }]
    end.to_h
  end

  # ── Redis-buffered write (non-blocking, ~0.1ms) ──

  # Track an API call. Callers pass estimated_cost_cents pre-computed.
  # Returns true on success, nil on failure. Never raises.
  def self.track!(service:, operation:, **attrs)
    payload = attrs.merge(
      service: service,
      operation: operation,
      recorded_at: Time.current.iso8601(3)
    )

    REDIS_POOL.with do |r|
      # Buffer cap check
      if r.llen(BUFFER_KEY).to_i >= BUFFER_CAP
        warn_rate_limited("Buffer cap reached (#{BUFFER_CAP}), dropping entry")
        return nil
      end

      r.lpush(BUFFER_KEY, payload.to_json)
    end

    # Add Sentry breadcrumb for tracing
    if defined?(Sentry)
      Sentry.add_breadcrumb(Sentry::Breadcrumb.new(
        category: service,
        message: "#{operation} #{attrs[:status] || 'success'}",
        data: {
          model: attrs[:model],
          duration_ms: attrs[:duration_ms],
          tokens: [attrs[:input_tokens].to_i, attrs[:output_tokens].to_i].sum
        }.compact.transform_values(&:to_s)
      ))
    end

    true
  rescue => e
    warn_rate_limited("track! failed: #{e.class}: #{e.message}")
    nil
  end

  # ── Redis → PostgreSQL flush (periodic batch INSERT) ──

  # Flush buffered entries to PostgreSQL. Returns count of inserted rows,
  # :locked if another flush is running, or 0 if nothing to flush.
  def self.flush!
    # Acquire lock (prevents concurrent flush race condition)
    locked = REDIS_POOL.with { |r| r.set(LOCK_KEY, Process.pid.to_s, nx: true, ex: LOCK_TTL) }
    return :locked unless locked

    entries = nil

    REDIS_POOL.with do |r|
      # Merge strategy: if a previous flush left items in FLUSHING_KEY (failed insert),
      # append new buffer entries to it rather than overwriting (RENAME silently replaces)
      if r.exists?(FLUSHING_KEY) && r.llen(FLUSHING_KEY) > 0
        pending = r.lrange(BUFFER_KEY, 0, -1)
        r.del(BUFFER_KEY)
        r.rpush(FLUSHING_KEY, pending) if pending.any?
      else
        begin
          r.rename(BUFFER_KEY, FLUSHING_KEY)
        rescue Redis::CommandError
          r.del(LOCK_KEY)
          return 0
        end
      end

      # Read all buffered items
      raw_entries = r.lrange(FLUSHING_KEY, 0, -1)
      return release_lock_and_return(r, 0) if raw_entries.blank?

      # Parse and validate
      entries = parse_and_validate(raw_entries)
      return release_lock_and_return(r, 0) if entries.blank?

      # Bulk insert to PG
      inserted = false
      begin
        insert_all(entries)
        inserted = true
        r.del(FLUSHING_KEY)
      rescue => e
        if inserted
          # insert succeeded but del(FLUSHING_KEY) failed — data is safe in PG, don't re-queue
          Rails.logger.error("[ApiUsageLog] flush! del(FLUSHING_KEY) failed after successful insert: #{e.class}: #{e.message}")
          r.del(FLUSHING_KEY) rescue nil
          r.del(LOCK_KEY)
          # Don't raise — entries are persisted
        else
          # insert failed — items stay in flushing key for retry
          Sentry.capture_message("ApiUsageLog flush PG insert failed: #{e.message}", level: :error) if defined?(Sentry)
          Rails.logger.error("[ApiUsageLog] flush! PG insert failed: #{e.class}: #{e.message}")
          r.del(LOCK_KEY)
          raise
        end
      end

      r.del(LOCK_KEY)
    end

    entries&.size || 0
  rescue => e
    # Ensure lock is released on unexpected errors
    REDIS_POOL.with { |r| r.del(LOCK_KEY) } rescue nil
    raise unless e.is_a?(Redis::BaseError)
    Rails.logger.error("[ApiUsageLog] flush! Redis error: #{e.class}: #{e.message}")
    0
  end

  # ── Buffer monitoring ──

  def self.buffer_depth
    REDIS_POOL.with { |r| r.llen(BUFFER_KEY).to_i }
  rescue => e
    Rails.logger.error("[ApiUsageLog] buffer_depth failed: #{e.class}: #{e.message}")
    0
  end

  private_class_method def self.parse_and_validate(raw_entries)
    valid = []

    raw_entries.each do |raw|
      parsed = JSON.parse(raw)

      # Validate required fields
      missing = REQUIRED_FIELDS.select { |f| parsed[f].blank? }
      if missing.any?
        warn_rate_limited("Skipping entry missing fields: #{missing.join(', ')}")
        next
      end

      valid << {
        service: parsed["service"],
        operation: parsed["operation"],
        model: parsed["model"],
        input_tokens: parsed["input_tokens"],
        output_tokens: parsed["output_tokens"],
        estimated_cost_cents: parsed["estimated_cost_cents"],
        duration_ms: parsed["duration_ms"],
        status: parsed["status"] || "success",
        error_class: parsed["error_class"],
        caller_class: parsed["caller_class"],
        correlation_id: parsed["correlation_id"],
        user_id: parsed["user_id"],
        metadata: parsed["metadata"] || {},
        recorded_at: parsed["recorded_at"],
        created_at: Time.current,
        updated_at: Time.current
      }
    rescue JSON::ParserError => e
      warn_rate_limited("Skipping malformed JSON: #{e.message}")
    end

    valid
  end

  private_class_method def self.release_lock_and_return(redis, value)
    redis.del(LOCK_KEY)
    value
  end

  # Rate-limited Sentry warning — max once per hour to avoid noise.
  @last_track_error_at = nil

  private_class_method def self.warn_rate_limited(message)
    Rails.logger.warn("[ApiUsageLog] #{message}")

    if defined?(Sentry) && (@last_track_error_at.nil? || @last_track_error_at < 1.hour.ago)
      @last_track_error_at = Time.current
      Sentry.capture_message("ApiUsageLog: #{message}", level: :warning)
    end
  end
end
