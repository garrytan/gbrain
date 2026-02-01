class ApplicationJob < ActiveJob::Base
  # Automatically retry jobs that encounter a deadlock (concurrent writes)
  retry_on ActiveRecord::Deadlocked, wait: :polynomially_longer, attempts: 3

  # Show current job in process title (visible in `ps aux | grep ruby`)
  around_perform do |job, block|
    original_title = $PROGRAM_NAME
    args_preview = job.arguments.first(2).map { |a| a.is_a?(Integer) ? "##{a}" : a.to_s.truncate(20) }.join(", ")
    Process.setproctitle("worker: #{job.class.name}(#{args_preview})")
    block.call
  ensure
    Process.setproctitle(original_title)
  end

  # Set Sentry context before each job so errors include useful metadata
  before_perform do |job|
    Sentry.set_tags(
      job_class: job.class.name,
      job_queue: job.queue_name,
      job_id: job.job_id
    )
    Sentry.set_extras(
      job_arguments: job.arguments.inspect.truncate(500),
      executions: job.executions
    )
  end

  # Log queue depth after each job so you can see progress in bin/dev
  after_perform do |job|
    if Rails.env.development?
      ready = SolidQueue::ReadyExecution.count
      scheduled = SolidQueue::ScheduledExecution.count
      claimed = SolidQueue::ClaimedExecution.count
      blocked = SolidQueue::BlockedExecution.count

      parts = []
      parts << "#{claimed} running" if claimed > 0
      parts << "#{ready} ready" if ready > 0
      parts << "#{scheduled} scheduled" if scheduled > 0
      parts << "#{blocked} blocked" if blocked > 0

      status = parts.any? ? parts.join(", ") : "queue empty"
      ts = Time.current.strftime("%H:%M:%S")
      puts "[#{ts}] [#{job.class.name}] Done. Queue: #{status}"
      $stdout.flush
    end
  end
end
