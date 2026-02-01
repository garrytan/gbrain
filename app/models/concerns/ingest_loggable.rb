# Include in ProcessTweetJob and any service that needs structured logging
module IngestLoggable
  extend ActiveSupport::Concern

  def ilog(message, level: :info, **opts)
    IngestLog.public_send(
      level,
      message,
      step: @current_step,
      job_id: @job_id,
      x_post: @xpost,
      content_bundle: @xpost&.content_bundle,
      **opts
    )
  end

  def with_timing(message, **opts)
    start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    result = yield
    duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start) * 1000).round(1)
    ilog("#{message} (#{duration_ms}ms)", duration_ms: duration_ms, **opts)
    result
  end
end
