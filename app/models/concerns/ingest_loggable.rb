# Include in ProcessJob and any service that needs structured logging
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
    # Update process title to show current step (for multi-threaded visibility)
    update_process_title_step(message)

    start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    result = yield
    duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start) * 1000).round(1)
    ilog("#{message} (#{duration_ms}ms)", duration_ms: duration_ms, **opts)
    result
  end

  private

  def update_process_title_step(step_message)
    return unless defined?(ApplicationJob)

    # Extract short step name like "INGEST" from "Step 1: Ingest tweet"
    short_step = step_message.gsub(/Step \d+:\s*/i, "").split.first&.upcase || "WORKING"
    xpost_id = @xpost&.id || "?"

    description = "ProcessJob(##{xpost_id}) #{short_step}"
    ApplicationJob.update_active_job(Thread.current.object_id, description)
  end
end
