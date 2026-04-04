# frozen_string_literal: true

# Unified async job status polling for MCP.
# Checks SolidQueue job status and returns type-specific results when complete.
class ChatTools::GetJobStatusTool < ChatTools::BaseTool
  def self.name = "get_job_status"
  def self.description = "Poll the status of an async job (fact-check, image generation, or edit plan execution). Returns progress and results when complete."

  def self.input_schema
    {
      type: "object",
      properties: {
        job_id: { type: "string", description: "The job_id returned by an async tool call" }
      },
      required: ["job_id"]
    }
  end

  def call(input)
    job_id = input["job_id"].to_s.strip
    return "Error: job_id is required" if job_id.blank?

    # SolidQueue stores jobs indexed by ActiveJob UUID (active_job_id column)
    begin
      job = SolidQueue::Job.find_by(active_job_id: job_id)
    rescue ActiveRecord::StatementInvalid
      return "Job #{job_id} not found (queue system unavailable)."
    end

    unless job
      # Job may have completed and been cleaned up
      return "Job #{job_id} not found. It may have already completed."
    end

    status = determine_status(job)

    case status
    when :pending
      "Job #{job_id} is **queued** (waiting to start)."
    when :running
      "Job #{job_id} is **running**. Check again in a few seconds."
    when :failed
      error = job.failed_execution&.error&.truncate(200)
      "Job #{job_id} **failed**: #{error || 'Unknown error'}"
    when :completed
      "Job #{job_id} **completed** successfully."
    end
  end

  private

  def determine_status(job)
    if job.failed_execution.present?
      :failed
    elsif job.claimed_execution.present?
      :running
    elsif job.ready_execution.present? || job.scheduled_execution.present?
      :pending
    else
      # No execution record — job completed and was cleaned up
      :completed
    end
  end
end
