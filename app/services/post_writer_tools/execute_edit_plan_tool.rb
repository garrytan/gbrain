# frozen_string_literal: true

# Executes the current edit plan as a background job.
# Wraps EditPlanExecutor to provide the same execution ceremony
# (lock, version snapshot, job enqueue) available via the admin UI.
#
# Returns a job_id for polling via get_job_status.
#
module PostWriterTools
  class ExecuteEditPlanTool < BaseTool
    def self.terminal? = true
    def self.name = "execute_edit_plan"

    def self.description
      "Execute the current edit plan as a background job. Call this after create_edit_plan " \
      "when the user approves the plan. Returns a job_id for polling via get_job_status. " \
      "The job typically takes 1-5 minutes depending on the number of edits."
    end

    def self.input_schema
      { type: "object", properties: {}, required: [] }
    end

    def call(_input)
      return "Error: no conversation context." unless conversation

      plan = conversation.edit_plan
      return "Error: no edit plan found. Call create_edit_plan first." unless plan.present?

      result = EditPlanExecutor.new(post, conversation: conversation, initiated_by: user).execute!

      if result[:error]
        "Error: #{result[:error]}"
      else
        <<~RESULT
          ## Edit Plan Executing

          **Status:** #{result[:status]}
          **Edits:** #{result[:edits]}
          **Job ID:** #{result[:job_id]}

          Poll `get_job_status` with job_id `#{result[:job_id]}` every 5 seconds until complete.
          Jobs typically take 1-5 minutes depending on the number of edits.
        RESULT
      end
    rescue => e
      "Error executing edit plan: #{e.message}"
    end
  end
end
