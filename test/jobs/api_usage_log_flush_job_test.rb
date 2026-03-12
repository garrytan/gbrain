require "test_helper"

class ApiUsageLogFlushJobTest < ActiveSupport::TestCase
  setup do
    if redis_available?
      REDIS_POOL.with do |r|
        r.del(ApiUsageLog::BUFFER_KEY)
        r.del(ApiUsageLog::FLUSHING_KEY)
        r.del(ApiUsageLog::LOCK_KEY)
      end
    end
  end

  test "calls flush! and logs count" do
    skip "Redis not available" unless redis_available?

    ApiUsageLog.track!(service: "anthropic", operation: "chat")
    ApiUsageLog.track!(service: "exa", operation: "search")

    job = ApiUsageLogFlushJob.new
    # Stub CronLog to avoid fixture dependency
    CronLog.stubs(:create!).returns(CronLog.new(task_key: "api-usage-log-flush", started_at: Time.current, status: "running"))

    job.perform_cron

    assert_equal 2, ApiUsageLog.count
    assert_equal 0, ApiUsageLog.buffer_depth
  end

  test "updates Post cached_cost_cents for posts with nil cost" do
    skip "Redis not available" unless redis_available?

    post = posts(:published_post)
    post.update_column(:cached_cost_cents, nil)

    # Stub the actual flush (tested separately in model test)
    ApiUsageLog.stubs(:flush!).returns(0)

    job = ApiUsageLogFlushJob.new
    job.perform_cron

    post.reload
    # Should have been set to 0 (no api usage logs for this post)
    assert_equal 0, post.cached_cost_cents.to_f
  end

  test "retention cleanup deletes old records" do
    skip "Redis not available" unless redis_available?

    # Create an old record directly in PG
    ApiUsageLog.create!(
      service: "anthropic", operation: "chat",
      recorded_at: 91.days.ago, created_at: 91.days.ago, updated_at: 91.days.ago
    )
    # Create a recent record
    ApiUsageLog.create!(
      service: "anthropic", operation: "chat",
      recorded_at: 1.day.ago
    )

    ApiUsageLog.stubs(:flush!).returns(0)

    job = ApiUsageLogFlushJob.new
    job.perform_cron

    assert_equal 1, ApiUsageLog.count # only recent record remains
  end

  test "handles locked flush gracefully" do
    skip "Redis not available" unless redis_available?

    REDIS_POOL.with { |r| r.set(ApiUsageLog::LOCK_KEY, "other", nx: true, ex: 60) }

    job = ApiUsageLogFlushJob.new
    # Should not raise — locked flush is handled gracefully
    job.perform_cron
    assert_equal 0, ApiUsageLog.count # nothing flushed
  end

  private

  def redis_available?
    REDIS_POOL.with { |r| r.respond_to?(:ping) && r.ping == "PONG" }
  rescue
    false
  end
end
