class ApplicationJob < ActiveJob::Base
  # Automatically retry jobs that encounter a deadlock (concurrent writes)
  retry_on ActiveRecord::Deadlocked, wait: :polynomially_longer, attempts: 3

  # Thread-safe registry of active jobs for process title
  # Shows ALL concurrent jobs in ps output, not just the last one to set title
  @active_jobs = {}
  @active_jobs_mutex = Mutex.new

  class << self
    def register_active_job(thread_id, description)
      @active_jobs_mutex.synchronize do
        @active_jobs[thread_id] = description
        update_process_title
      end
    end

    def unregister_active_job(thread_id)
      @active_jobs_mutex.synchronize do
        @active_jobs.delete(thread_id)
        update_process_title
      end
    end

    def update_active_job(thread_id, description)
      @active_jobs_mutex.synchronize do
        @active_jobs[thread_id] = description if @active_jobs.key?(thread_id)
        update_process_title
      end
    end

    private

    def update_process_title
      if @active_jobs.empty?
        Process.setproctitle("worker: idle")
      else
        jobs_str = @active_jobs.values.join(" | ")
        Process.setproctitle("worker: #{jobs_str}")
      end
    end
  end

  # Show current job in process title (visible in `ps aux | grep ruby`)
  # Also stores job_id on Thread.current for ApiUsageLog correlation
  around_perform do |job, block|
    thread_id = Thread.current.object_id
    description = job.proctitle_description

    Thread.current[:active_job_id] = job.job_id
    ApplicationJob.register_active_job(thread_id, description)
    block.call
  ensure
    ApplicationJob.unregister_active_job(thread_id)
    Thread.current[:active_job_id] = nil
  end

  # Override in subclasses to provide model-specific proctitle
  # Format: "JobClass(ModelName#id)" e.g. "ProcessJob(XPost#1234)"
  def proctitle_description
    args_preview = arguments.first(2).map { |a| a.is_a?(Integer) ? "##{a}" : a.to_s.truncate(20) }.join(", ")
    "#{self.class.name}(#{args_preview})"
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
