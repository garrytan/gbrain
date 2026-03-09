# Redis connection pool for IP block hit counters and throttle tracking.
#
# ═══ Connection strategy ═══
#
#   REDIS_URL present? ──▶ ConnectionPool (5 connections, 3s timeout)
#                     │
#   REDIS_URL absent?  ──▶ NullPool (all operations silently no-op)
#
# Deploy-safe: code deploys before Redis is provisioned won't crash.
# Counters automatically start working once REDIS_URL is set.

require "connection_pool"

# NullPool — deploy-safe fallback when Redis isn't provisioned yet.
class NullPool
  def with
    yield NullRedis.new
  end

  class NullRedis
    def method_missing(*) = nil
    def respond_to_missing?(*) = true
  end
end

if ENV["REDIS_URL"].present?
  REDIS_POOL = ConnectionPool.new(size: 5, timeout: 3) do
    Redis.new(url: ENV["REDIS_URL"])
  end
else
  REDIS_POOL = NullPool.new
  Rails.logger.info("[Redis] REDIS_URL not set — using NullPool (counters disabled)") if defined?(Rails.logger) && Rails.logger
end
