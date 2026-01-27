class HealthController < ApplicationController
  allow_unauthenticated_access

  def show
    checks = {
      status: "ok",
      timestamp: Time.current.iso8601,
      checks: {
        database: database_check,
        redis: redis_check
      }
    }

    all_ok = checks[:checks].values.all? { |c| c[:status] == "ok" }
    checks[:status] = all_ok ? "ok" : "degraded"

    render json: checks, status: all_ok ? :ok : :service_unavailable
  end

  private

  def database_check
    ActiveRecord::Base.connection.execute("SELECT 1")
    { status: "ok" }
  rescue StandardError => e
    { status: "error", message: e.message }
  end

  def redis_check
    # Check Solid Cache connection if configured
    if defined?(SolidCache) && Rails.cache.respond_to?(:redis)
      Rails.cache.redis.ping
      { status: "ok" }
    else
      { status: "ok", message: "not configured" }
    end
  rescue StandardError => e
    { status: "error", message: e.message }
  end
end
