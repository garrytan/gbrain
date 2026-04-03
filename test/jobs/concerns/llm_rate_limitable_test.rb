require "test_helper"

class LlmRateLimitableTest < ActiveSupport::TestCase
  # Test harness: a simple class that includes the concern
  class TestJob
    include LlmRateLimitable
    public :with_llm_slot
  end

  setup do
    @job = TestJob.new
    @namespace = "test_#{SecureRandom.hex(4)}"
    # Clean up any stale keys from prior runs
    cleanup_slots
  end

  teardown do
    cleanup_slots
  end

  test "acquires and releases a Redis slot" do
    skip "Redis not available" unless redis_available?

    executed = false
    @job.with_llm_slot(namespace: @namespace, concurrency: 2) do
      # Slot should be held during execution
      held = slot_count
      assert held > 0, "Should hold at least one slot during execution"
      executed = true
    end

    assert executed, "Block should have been executed"
    assert_equal 0, slot_count, "Slot should be released after block"
  end

  test "respects concurrency limit" do
    skip "Redis not available" unless redis_available?

    # Manually claim all slots
    REDIS_POOL.with do |redis|
      2.times { |i| redis.set("llm_slot:#{@namespace}:#{i}", "taken", nx: true, ex: 30) }
    end

    # Trying to get a slot should timeout quickly
    assert_raises(RuntimeError, /Timed out/) do
      @job.with_llm_slot(namespace: @namespace, concurrency: 2, wait_limit: 1) do
        flunk "Should not execute when all slots are taken"
      end
    end
  end

  test "times out after wait_limit" do
    skip "Redis not available" unless redis_available?

    # Claim all slots
    REDIS_POOL.with do |redis|
      redis.set("llm_slot:#{@namespace}:0", "taken", nx: true, ex: 30)
    end

    start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    assert_raises(RuntimeError, /Timed out/) do
      @job.with_llm_slot(namespace: @namespace, concurrency: 1, wait_limit: 1) do
        flunk "Should not execute"
      end
    end
    elapsed = Process.clock_gettime(Process::CLOCK_MONOTONIC) - start
    assert elapsed < 15, "Should timeout quickly, not wait forever"
  end

  test "auto-expires slot on crash via TTL" do
    skip "Redis not available" unless redis_available?

    # Simulate a crash: set a slot with very short TTL
    REDIS_POOL.with do |redis|
      redis.set("llm_slot:#{@namespace}:0", "crashed_job", nx: true, ex: 1)
    end

    # Wait for TTL to expire
    sleep 1.5

    # Should be able to acquire the slot now
    executed = false
    @job.with_llm_slot(namespace: @namespace, concurrency: 1) do
      executed = true
    end
    assert executed, "Should acquire slot after TTL expiry"
  end

  test "falls back to no-op when Redis unavailable" do
    # Temporarily replace REDIS_POOL with NullPool
    original_pool = REDIS_POOL
    silence_warnings { Object.const_set(:REDIS_POOL, NullPool.new) }

    executed = false
    @job.with_llm_slot(namespace: @namespace, concurrency: 1) do
      executed = true
    end
    assert executed, "Should execute without rate limiting when Redis unavailable"
  ensure
    silence_warnings { Object.const_set(:REDIS_POOL, original_pool) }
  end

  private

  def redis_available?
    REDIS_POOL.is_a?(ConnectionPool) &&
      REDIS_POOL.with { |r| r.ping == "PONG" }
  rescue
    false
  end

  def slot_count
    count = 0
    REDIS_POOL.with do |redis|
      10.times do |i|
        count += 1 if redis.exists?("llm_slot:#{@namespace}:#{i}")
      end
    end
    count
  end

  def cleanup_slots
    return unless redis_available?
    REDIS_POOL.with do |redis|
      10.times { |i| redis.del("llm_slot:#{@namespace}:#{i}") }
    end
  end
end
