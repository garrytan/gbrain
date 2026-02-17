class HealthController < ApplicationController
  allow_unauthenticated_access

  def show
    checks = {
      status: "ok",
      timestamp: Time.current.iso8601,
      checks: {
        database: database_check,
        redis: redis_check,
        solid_queue: solid_queue_check
      }
    }

    # Only database and redis are critical for web process health.
    # SQ is informational — web doesn't depend on workers being alive.
    critical_ok = [ checks[:checks][:database], checks[:checks][:redis] ].all? { |c| c[:status] == "ok" }
    checks[:status] = critical_ok ? "ok" : "degraded"

    render json: checks, status: critical_ok ? :ok : :service_unavailable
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

  def solid_queue_check
    queues = %w[high default low bulk]
    queue_stats = {}
    status = "ok"

    queues.each do |queue|
      ready = SolidQueue::ReadyExecution.where(queue_name: queue).count
      last_completed = SolidQueue::Job
        .where(queue_name: queue)
        .where.not(finished_at: nil)
        .maximum(:finished_at)

      queue_stats[queue] = {
        ready: ready,
        last_completed: last_completed&.iso8601
      }

      # Flag degraded: jobs waiting 10+ min with no completions and nothing claimed
      if ready > 0 && (last_completed.nil? || last_completed < 10.minutes.ago)
        claimed = SolidQueue::ClaimedExecution
          .joins("INNER JOIN solid_queue_jobs ON solid_queue_jobs.id = solid_queue_claimed_executions.job_id")
          .where("solid_queue_jobs.queue_name = ?", queue)
          .count
        status = "degraded" if claimed == 0
      end
    end

    workers = SolidQueue::Process.where(kind: "Worker")
    {
      status: status,
      workers: {
        alive: workers.where("last_heartbeat_at >= ?", 5.minutes.ago).count,
        dead: workers.where("last_heartbeat_at < ?", 16.minutes.ago).count
      },
      queues: queue_stats,
      failed: SolidQueue::FailedExecution.count
    }
  rescue StandardError => e
    { status: "error", message: e.message }
  end
end
