require "test_helper"

class ApiUsageLogTest < ActiveSupport::TestCase
  setup do
    # Reset rate-limit state
    ApiUsageLog.instance_variable_set(:@last_track_error_at, nil)

    if redis_available?
      REDIS_POOL.with do |r|
        r.del(ApiUsageLog::BUFFER_KEY)
        r.del(ApiUsageLog::FLUSHING_KEY)
        r.del(ApiUsageLog::LOCK_KEY)
      end
    end
  end

  # ── track! (requires Redis) ──

  test "track! writes to Redis buffer and returns true" do
    skip "Redis not available" unless redis_available?

    result = ApiUsageLog.track!(
      service: "anthropic",
      operation: "chat",
      model: "claude-sonnet-4-6",
      input_tokens: 1000,
      output_tokens: 500,
      estimated_cost_cents: 1.05,
      duration_ms: 2000,
      caller_class: "ChatResponderService"
    )

    assert_equal true, result
    assert_equal 1, ApiUsageLog.buffer_depth
  end

  test "track! includes recorded_at in payload" do
    skip "Redis not available" unless redis_available?

    ApiUsageLog.track!(service: "anthropic", operation: "chat")

    raw = REDIS_POOL.with { |r| r.lrange(ApiUsageLog::BUFFER_KEY, 0, -1) }.first
    parsed = JSON.parse(raw)
    assert parsed["recorded_at"].present?
    assert Time.parse(parsed["recorded_at"]) # parseable timestamp
  end

  test "track! stores all passed attributes in Redis payload" do
    skip "Redis not available" unless redis_available?

    ApiUsageLog.track!(
      service: "anthropic",
      operation: "chat",
      model: "claude-sonnet-4-6",
      estimated_cost_cents: 1.05,
      correlation_id: "job-123",
      caller_class: "TestService",
      status: "error",
      error_class: "Timeout::Error",
      metadata: { tool_names: ["search"] }
    )

    raw = REDIS_POOL.with { |r| r.lrange(ApiUsageLog::BUFFER_KEY, 0, -1) }.first
    parsed = JSON.parse(raw)

    assert_equal "anthropic", parsed["service"]
    assert_equal "chat", parsed["operation"]
    assert_equal "claude-sonnet-4-6", parsed["model"]
    assert_equal 1.05, parsed["estimated_cost_cents"]
    assert_equal "job-123", parsed["correlation_id"]
    assert_equal "TestService", parsed["caller_class"]
    assert_equal "error", parsed["status"]
    assert_equal "Timeout::Error", parsed["error_class"]
    assert_equal({ "tool_names" => ["search"] }, parsed["metadata"])
  end

  test "track! drops entry when buffer exceeds cap" do
    skip "Redis not available" unless redis_available?

    # Stub llen to report over cap
    REDIS_POOL.with do |r|
      original_llen = r.method(:llen)
      r.define_singleton_method(:llen) { |key| ApiUsageLog::BUFFER_CAP + 1 }

      result = ApiUsageLog.track!(service: "anthropic", operation: "chat")
      assert_nil result

      # Restore original method
      r.define_singleton_method(:llen, original_llen)
    end
  end

  # ── track! with NullPool ──

  test "track! gracefully handles NullPool (no REDIS_URL)" do
    # NullPool returns nil for all operations — track! should not raise
    result = ApiUsageLog.track!(service: "anthropic", operation: "chat")
    # Returns true (lpush returns nil from NullPool, but no exception raised,
    # so the method completes normally) OR nil depending on NullPool behavior
    assert [true, nil].include?(result)
  end

  # ── flush! (requires Redis) ──

  test "flush! moves entries from Redis to PostgreSQL" do
    skip "Redis not available" unless redis_available?

    3.times do |i|
      ApiUsageLog.track!(
        service: "anthropic",
        operation: "chat",
        model: "claude-sonnet-4-6",
        input_tokens: 100 * (i + 1),
        output_tokens: 50 * (i + 1),
        estimated_cost_cents: 0.5 * (i + 1),
        duration_ms: 1000
      )
    end

    assert_equal 3, ApiUsageLog.buffer_depth

    count = ApiUsageLog.flush!

    assert_equal 3, count
    assert_equal 0, ApiUsageLog.buffer_depth
    assert_equal 3, ApiUsageLog.count

    log = ApiUsageLog.first
    assert log.recorded_at.present?
    assert_equal "anthropic", log.service
    assert_equal "chat", log.operation
  end

  test "flush! returns :locked when another flush is running" do
    skip "Redis not available" unless redis_available?

    REDIS_POOL.with { |r| r.set(ApiUsageLog::LOCK_KEY, "other_pid", nx: true, ex: 60) }

    result = ApiUsageLog.flush!
    assert_equal :locked, result
  end

  test "flush! returns 0 when buffer is empty" do
    skip "Redis not available" unless redis_available?

    result = ApiUsageLog.flush!
    assert_equal 0, result
  end

  test "flush! recovers leftovers from flushing key after crash" do
    skip "Redis not available" unless redis_available?

    payload = { service: "anthropic", operation: "chat", recorded_at: Time.current.iso8601(3) }.to_json
    REDIS_POOL.with { |r| r.lpush(ApiUsageLog::FLUSHING_KEY, payload) }

    count = ApiUsageLog.flush!

    assert_equal 1, count
    assert_equal 1, ApiUsageLog.count
  end

  test "flush! skips malformed JSON entries" do
    skip "Redis not available" unless redis_available?

    REDIS_POOL.with do |r|
      r.lpush(ApiUsageLog::BUFFER_KEY, "not valid json")
      r.lpush(ApiUsageLog::BUFFER_KEY, { service: "anthropic", operation: "chat", recorded_at: Time.current.iso8601(3) }.to_json)
    end

    count = ApiUsageLog.flush!

    assert_equal 1, count
    assert_equal 1, ApiUsageLog.count
  end

  test "flush! skips entries missing required fields" do
    skip "Redis not available" unless redis_available?

    REDIS_POOL.with do |r|
      r.lpush(ApiUsageLog::BUFFER_KEY, { operation: "chat", recorded_at: Time.current.iso8601(3) }.to_json)
      r.lpush(ApiUsageLog::BUFFER_KEY, { service: "anthropic", operation: "chat", recorded_at: Time.current.iso8601(3) }.to_json)
    end

    count = ApiUsageLog.flush!

    assert_equal 1, count
    assert_equal 1, ApiUsageLog.count
  end

  test "flush! preserves entries in flushing key on PG failure" do
    skip "Redis not available" unless redis_available?

    ApiUsageLog.track!(service: "anthropic", operation: "chat")

    ApiUsageLog.stubs(:insert_all).raises(ActiveRecord::StatementInvalid.new("PG down"))

    assert_raises(ActiveRecord::StatementInvalid) { ApiUsageLog.flush! }

    flushing_count = REDIS_POOL.with { |r| r.llen(ApiUsageLog::FLUSHING_KEY) }
    assert_equal 1, flushing_count

    lock_exists = REDIS_POOL.with { |r| r.exists?(ApiUsageLog::LOCK_KEY) }
    refute lock_exists
  end

  test "flush! releases lock after successful flush" do
    skip "Redis not available" unless redis_available?

    ApiUsageLog.track!(service: "anthropic", operation: "chat")
    ApiUsageLog.flush!

    lock_exists = REDIS_POOL.with { |r| r.exists?(ApiUsageLog::LOCK_KEY) }
    refute lock_exists
  end

  test "flush! succeeds after lock TTL expires" do
    skip "Redis not available" unless redis_available?

    REDIS_POOL.with { |r| r.set(ApiUsageLog::LOCK_KEY, "old_pid", ex: 1) }
    sleep 1.1

    ApiUsageLog.track!(service: "anthropic", operation: "chat")

    count = ApiUsageLog.flush!
    assert_equal 1, count
  end

  # ── buffer_depth ──

  test "buffer_depth returns count of buffered items" do
    skip "Redis not available" unless redis_available?

    assert_equal 0, ApiUsageLog.buffer_depth
    3.times { ApiUsageLog.track!(service: "exa", operation: "search") }
    assert_equal 3, ApiUsageLog.buffer_depth
  end

  test "buffer_depth returns 0 when Redis unavailable" do
    # NullPool returns nil for llen — buffer_depth should return 0
    assert_equal 0, ApiUsageLog.buffer_depth
  end

  # ── PG model scopes ──

  test "by_service filters by service" do
    ApiUsageLog.create!(service: "anthropic", operation: "chat", recorded_at: Time.current)
    ApiUsageLog.create!(service: "exa", operation: "search", recorded_at: Time.current)

    assert_equal 1, ApiUsageLog.by_service("anthropic").count
    assert_equal 1, ApiUsageLog.by_service("exa").count
  end

  test "by_status filters by status" do
    ApiUsageLog.create!(service: "anthropic", operation: "chat", status: "success", recorded_at: Time.current)
    ApiUsageLog.create!(service: "anthropic", operation: "chat", status: "error", recorded_at: Time.current)

    assert_equal 1, ApiUsageLog.errors.count
    assert_equal 1, ApiUsageLog.by_status("success").count
  end

  test "llm_calls scope returns only anthropic calls" do
    ApiUsageLog.create!(service: "anthropic", operation: "chat", recorded_at: Time.current)
    ApiUsageLog.create!(service: "exa", operation: "search", recorded_at: Time.current)

    assert_equal 1, ApiUsageLog.llm_calls.count
  end

  test "daily_cost_by_model groups by date and model" do
    ApiUsageLog.create!(service: "anthropic", operation: "chat", model: "claude-sonnet-4-6", estimated_cost_cents: 1.5, recorded_at: Time.current)
    ApiUsageLog.create!(service: "anthropic", operation: "chat", model: "claude-haiku-4-5-20251001", estimated_cost_cents: 0.3, recorded_at: Time.current)

    result = ApiUsageLog.daily_cost_by_model(since: 1.day.ago)
    assert result.is_a?(Hash)
    assert result.values.any? { |v| v > 0 }
  end

  test "daily_cost_by_service groups by date and service" do
    ApiUsageLog.create!(service: "anthropic", operation: "chat", estimated_cost_cents: 1.5, recorded_at: Time.current)
    ApiUsageLog.create!(service: "exa", operation: "search", estimated_cost_cents: nil, recorded_at: Time.current)

    result = ApiUsageLog.daily_cost_by_service(since: 1.day.ago)
    assert result.is_a?(Hash)
  end

  test "total_cost sums estimated_cost_cents" do
    ApiUsageLog.create!(service: "anthropic", operation: "chat", estimated_cost_cents: 1.5, recorded_at: Time.current)
    ApiUsageLog.create!(service: "anthropic", operation: "chat", estimated_cost_cents: 2.5, recorded_at: Time.current)

    assert_equal 4.0, ApiUsageLog.total_cost(since: 1.day.ago).to_f
  end

  test "error_rate_by_service computes correct rates" do
    ApiUsageLog.create!(service: "anthropic", operation: "chat", status: "success", recorded_at: Time.current)
    ApiUsageLog.create!(service: "anthropic", operation: "chat", status: "success", recorded_at: Time.current)
    ApiUsageLog.create!(service: "anthropic", operation: "chat", status: "error", recorded_at: Time.current)

    result = ApiUsageLog.error_rate_by_service(since: 1.day.ago)
    assert_equal 3, result["anthropic"][:total]
    assert_equal 1, result["anthropic"][:errors]
    assert_in_delta 33.3, result["anthropic"][:rate], 0.1
  end

  test "rate_limited scope returns rate_limited entries" do
    ApiUsageLog.create!(service: "exa", operation: "search", status: "rate_limited", recorded_at: Time.current)
    ApiUsageLog.create!(service: "exa", operation: "search", status: "success", recorded_at: Time.current)

    assert_equal 1, ApiUsageLog.rate_limited.count
  end

  # ── end-to-end: track! → flush! → PG ──

  test "end-to-end: track multiple entries then flush to PG" do
    skip "Redis not available" unless redis_available?

    5.times do |i|
      ApiUsageLog.track!(
        service: i.even? ? "anthropic" : "exa",
        operation: i.even? ? "chat" : "search",
        model: i.even? ? "claude-sonnet-4-6" : nil,
        input_tokens: i.even? ? 100 : nil,
        estimated_cost_cents: i.even? ? 0.5 : nil,
        duration_ms: 1000 + i * 100,
        caller_class: "TestService",
        correlation_id: "job-#{i}"
      )
    end

    assert_equal 5, ApiUsageLog.buffer_depth
    assert_equal 0, ApiUsageLog.count

    count = ApiUsageLog.flush!

    assert_equal 5, count
    assert_equal 0, ApiUsageLog.buffer_depth
    assert_equal 5, ApiUsageLog.count
    assert_equal 3, ApiUsageLog.llm_calls.count
    assert_equal 2, ApiUsageLog.by_service("exa").count
  end

  private

  def redis_available?
    REDIS_POOL.with { |r| r.respond_to?(:ping) && r.ping == "PONG" }
  rescue
    false
  end
end
