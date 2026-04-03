# Limits concurrent LLM calls via Redis semaphore.
# Prevents Anthropic API rate limit exhaustion when many jobs
# run in parallel (e.g., 1200+ digest emails).
#
# Usage:
#   include LlmRateLimitable
#
#   def perform(...)
#     with_llm_slot(namespace: "digest", concurrency: 3) do
#       # your LLM call here
#     end
#   end
#
module LlmRateLimitable
  extend ActiveSupport::Concern

  private

  # Acquire one of N concurrent slots before yielding.
  # Uses Redis SET NX + TTL for distributed locking.
  # Falls back to no-op when Redis unavailable (NullPool).
  def with_llm_slot(namespace:, concurrency: 3, ttl: 300, wait_limit: 300)
    # Skip rate limiting when Redis isn't available (NullPool)
    unless REDIS_POOL.is_a?(ConnectionPool)
      return yield
    end

    slot_key = nil
    # Use a unique token so we only delete our own lock (compare-and-delete)
    slot_token = SecureRandom.uuid
    started_at = Process.clock_gettime(Process::CLOCK_MONOTONIC)

    loop do
      REDIS_POOL.with do |redis|
        concurrency.times do |i|
          key = "llm_slot:#{namespace}:#{i}"
          if redis.set(key, slot_token, nx: true, ex: ttl)
            slot_key = key
            break
          end
        end
      end

      break if slot_key

      elapsed = Process.clock_gettime(Process::CLOCK_MONOTONIC) - started_at
      raise "Timed out waiting for LLM slot (#{namespace})" if elapsed >= wait_limit
      sleep(2 + rand(3))
    end

    yield
  ensure
    if slot_key
      begin
        # Atomic compare-and-delete via Lua: only remove the key if we still own it.
        # Prevents deleting a slot that was re-acquired by another job
        # after our TTL expired (TOCTOU-safe, single round trip).
        REDIS_POOL.with do |redis|
          redis.eval(
            'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end',
            keys: [slot_key],
            argv: [slot_token]
          )
        end
      rescue => e
        Rails.logger.warn("[LlmRateLimitable] Failed to release slot #{slot_key}: #{e.class} - #{e.message}")
      end
    end
  end
end
