class ApplicationJob < ActiveJob::Base
  # Queue is derived from priority — one source of truth.
  # Priority 0 (user waiting) gets the dedicated realtime pool.
  # Everything else goes to the default queue, ordered by priority ASC.
  queue_as do
    self.class.priority == Priority::User::Waiting ? :realtime : :default
  end

  # Timeout for critical-queue jobs (Priority::User::Waiting).
  # These should be sub-second; 30s is a generous safety net.
  # If a critical job hangs on an LLM API call, it holds 1 of 5 dedicated
  # slots — three hangs = 60% capacity gone, magic links queue up.
  CRITICAL_TIMEOUT = 30

  # Headroom between the kernel-enforced TCP_USER_TIMEOUT we set on each
  # outbound socket and the job's max_execution_time. Lets the rescue path
  # do a small amount of cleanup work after the kernel raises ETIMEDOUT.
  TCP_TIMEOUT_HEADROOM = 5

  # Per-job maximum execution time for the watchdog reaper.
  # When a claimed execution exceeds this duration, the watchdog releases it
  # back to ready_executions so a fresh fiber can retry.
  #
  # Jobs opting in MUST be idempotent on re-entry — a released job may execute
  # concurrently with the still-running original (the hung fiber isn't killed,
  # only the queue row is moved). Check status guards before doing work.
  #
  # Set in subclasses: self.max_execution_time = 2.minutes
  class_attribute :max_execution_time, default: nil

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
  # Critical-queue jobs get a hard timeout to prevent slot exhaustion.
  around_perform do |job, block|
    thread_id = Thread.current.object_id
    description = job.proctitle_description

    Thread.current[:active_job_id] = job.job_id
    ApplicationJob.register_active_job(thread_id, description)

    if job.class.priority == Priority::User::Waiting
      # Critical jobs get BOTH layers: the userspace Timeout.timeout discards
      # the slot at CRITICAL_TIMEOUT (works for non-syscall hangs), AND
      # TcpConnection.with_timeout puts a tighter kernel bound on every
      # outbound TCP socket created during the job (works for ppoll-blocked
      # syscalls, where Timeout.timeout is silently ignored). Without the
      # kernel layer, a wedged realtime job pins its critical slot until the
      # global default (600s) — defeating the discard semantic.
      begin
        TcpConnection.with_timeout(CRITICAL_TIMEOUT - 1) do
          Timeout.timeout(CRITICAL_TIMEOUT) { block.call }
        end
      rescue Timeout::Error
        Rails.logger.error "[CriticalTimeout] #{job.class.name} exceeded #{CRITICAL_TIMEOUT}s — discarding to free slot"
        Sentry.capture_message(
          "Critical job timeout: #{job.class.name} exceeded #{CRITICAL_TIMEOUT}s",
          level: :error,
          extra: { job_class: job.class.name, job_id: job.job_id, timeout: CRITICAL_TIMEOUT }
        ) if defined?(Sentry)
        # Don't re-raise — job is discarded, critical slot freed immediately
      end
    elsif job.class.max_execution_time
      # Per-socket TCP_USER_TIMEOUT for every outbound TCP connection opened
      # during this perform. Each NEW socket gets max_execution_time - 5s as
      # its kernel bound. This is a per-socket limit, not a wall-clock
      # deadline — see docs/JOBS.md "TCP_USER_TIMEOUT enforcement". When the
      # kernel raises Errno::ETIMEDOUT (interruptible, unlike ppoll), the
      # job's existing rescue path catches it. See issue #943.
      seconds = [job.class.max_execution_time.to_i - TCP_TIMEOUT_HEADROOM, 1].max
      TcpConnection.with_timeout(seconds) { block.call }
    else
      block.call
    end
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
