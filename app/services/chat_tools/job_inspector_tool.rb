module ChatTools
  class JobInspectorTool < BaseTool
    ACTIONS = %w[failed queue_depth workers recent job_detail].freeze

    def self.name
      "inspect_jobs"
    end

    def self.description
      "Inspect Solid Queue background job state: failed jobs with errors, queue depths, worker health, recent completions, or details of a specific job."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          action: { type: "string", description: "One of: #{ACTIONS.join(', ')}", enum: ACTIONS },
          queue: { type: "string", description: "Optional queue filter (high, default, low, bulk)" },
          limit: { type: "integer", description: "Max results (default: 10)" },
          job_id: { type: "integer", description: "Job ID for job_detail action" }
        },
        required: ["action"]
      }
    end

    def call(input)
      return "This tool is only available to admin users." unless user.admin? && user.blocked_at.nil?

      action = (input["action"] || input[:action]).to_s.strip
      queue = (input["queue"] || input[:queue]).to_s.strip.presence
      limit = (input["limit"] || input[:limit] || 10).to_i.clamp(1, 50)
      job_id = (input["job_id"] || input[:job_id]).to_i

      case action
      when "failed" then inspect_failed(limit)
      when "queue_depth" then inspect_queue_depth(queue)
      when "workers" then inspect_workers
      when "recent" then inspect_recent(queue, limit)
      when "job_detail" then inspect_job_detail(job_id)
      else
        "Error: Invalid action '#{action}'. Valid: #{ACTIONS.join(', ')}"
      end
    rescue => e
      Rails.logger.error("[JOB_INSPECTOR] error=#{e.class}: #{e.message}")
      "Error inspecting jobs: #{e.message}"
    end

    private

    def inspect_failed(limit)
      failed = SolidQueue::FailedExecution.order(created_at: :desc).limit(limit).includes(:job)
      return "No failed jobs." if failed.empty?

      output = "## Failed Jobs (#{SolidQueue::FailedExecution.count} total)\n\n"
      failed.each do |f|
        job = f.job
        output << "**Job ##{job&.id}** — #{job&.class_name}\n"
        output << "- Queue: #{job&.queue_name}\n"
        output << "- Failed at: #{f.created_at&.strftime('%Y-%m-%d %H:%M:%S')}\n"
        output << "- Error: #{f.error.to_s.truncate(200)}\n\n"
      end
      output
    end

    def inspect_queue_depth(queue_filter)
      queues = %w[high default low bulk]
      queues = [queue_filter] if queue_filter && queues.include?(queue_filter)

      output = "## Queue Depths\n\n| Queue | Ready | Last Completed |\n| --- | --- | --- |\n"
      queues.each do |q|
        ready = SolidQueue::ReadyExecution.where(queue_name: q).count
        last = SolidQueue::Job.where(queue_name: q).where.not(finished_at: nil).maximum(:finished_at)
        output << "| #{q} | #{ready} | #{last&.strftime('%Y-%m-%d %H:%M:%S') || 'never'} |\n"
      end
      output << "\n**Total failed:** #{SolidQueue::FailedExecution.count}\n"
      output
    end

    def inspect_workers
      workers = SolidQueue::Process.where(kind: "Worker")
      alive = workers.where("last_heartbeat_at >= ?", 5.minutes.ago)
      dead = workers.where("last_heartbeat_at < ?", 16.minutes.ago)

      output = "## Workers\n\n"
      output << "| Status | Count |\n| --- | --- |\n"
      output << "| Alive (heartbeat <5m) | #{alive.count} |\n"
      output << "| Dead (heartbeat >16m) | #{dead.count} |\n"
      output << "| Total | #{workers.count} |\n"
      output
    end

    def inspect_recent(queue_filter, limit)
      scope = SolidQueue::Job.where.not(finished_at: nil).order(finished_at: :desc)
      scope = scope.where(queue_name: queue_filter) if queue_filter
      recent = scope.limit(limit)

      return "No completed jobs found." if recent.empty?

      output = "## Recent Completions\n\n"
      recent.each do |job|
        output << "- **#{job.class_name}** (queue: #{job.queue_name}) — #{job.finished_at&.strftime('%Y-%m-%d %H:%M:%S')}\n"
      end
      output
    end

    def inspect_job_detail(job_id)
      return "Error: Please provide a job_id." if job_id == 0

      job = SolidQueue::Job.find_by(id: job_id)
      return "No job found with ID #{job_id}." unless job

      output = "## Job ##{job.id}\n\n"
      output << "| Field | Value |\n| --- | --- |\n"
      output << "| Class | #{job.class_name} |\n"
      output << "| Queue | #{job.queue_name} |\n"
      output << "| Created | #{job.created_at} |\n"
      output << "| Finished | #{job.finished_at || 'not yet'} |\n"
      output << "| Arguments | #{job.arguments.to_s.truncate(300)} |\n"

      failed = SolidQueue::FailedExecution.find_by(job_id: job.id)
      if failed
        output << "\n**Failed:** #{failed.error.to_s.truncate(500)}\n"
      end

      output
    end
  end
end
