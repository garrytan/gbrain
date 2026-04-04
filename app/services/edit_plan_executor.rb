# frozen_string_literal: true

# Executes a Writer Chat edit plan on a post.
# Handles locking, double-execution prevention, version snapshot, and job enqueue.
# Called by both PostsController#execute_writer_plan (web UI) and MCP execute_edit_plan tool.
#
#   result = EditPlanExecutor.new(post, conversation:, initiated_by:).execute!
#   result # => { status: "executing", edits: 3, job_id: "..." }
#          # or { error: "...", code: :conflict }
class EditPlanExecutor
  attr_reader :post, :conversation, :initiated_by

  def initialize(post, conversation:, initiated_by:)
    @post = post
    @conversation = conversation
    @initiated_by = initiated_by
  end

  def execute!
    plan = conversation.edit_plan
    return { error: "No edit plan found.", code: :unprocessable_entity } unless plan.present?

    post.with_lock do
      if post.content_locked?
        return { error: "Post is already being processed.", code: :conflict }
      end

      # Snapshot before changes
      if post.generated_at.present?
        PostVersion.snapshot!(
          post,
          trigger: "writer_chat",
          initiated_by_user: initiated_by,
          edit_plan: plan
        )
      end

      # Stamp the plan with the initiating user and queue the job
      plan["user_id"] = initiated_by.id
      post.update!(
        generation_status: :generating,
        async_job_type: "writer_edit",
        async_job_started_at: Time.current
      )
    end

    begin
      job = PostWriterJob.perform_later(
        post.id,
        plan.to_json,
        conversation_id: conversation.id
      )
    rescue => e
      # Rollback generation status if enqueue fails — prevents stuck "generating" state
      post.update!(generation_status: :generated, async_job_type: nil, async_job_started_at: nil)
      raise
    end

    # Return ActiveJob UUID (job_id), not SolidQueue integer PK (provider_job_id).
    # get_job_status_tool queries SolidQueue::Job.find_by(active_job_id:).
    { status: "executing", edits: plan["edits"]&.length || 0, job_id: job.job_id }
  end
end
