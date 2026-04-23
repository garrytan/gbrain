# Starts a fact-check run for a post. Handles the state transition, chat
# message bookkeeping, job enqueue (with compensating rollback), and the
# editor broadcast. Extracted from Newsrooms::Posts::FactChecksController#create
# so the controller stays focused on HTTP concerns.
#
# Usage:
#   FactCheckStarter.new(post, conversation: conversation).start
#
# Raises domain errors the controller translates into HTTP responses:
#   NoBodyError         — post has no body text to check
#   ContentLockedError  — post is being edited by another job
class FactCheckStarter
  NoBodyError = Class.new(StandardError)
  ContentLockedError = Class.new(StandardError)

  def initialize(post, conversation:)
    @post = post
    @conversation = conversation
  end

  def start
    raise NoBodyError if body.blank?
    raise ContentLockedError if @post.content_locked?

    @previous_status = @post.generation_status
    transition_post_to_fact_checking!
    @chat_message = create_running_message

    enqueue_job

    @post.broadcast_refresh_later_to(@post, :editor)
    self
  end

  attr_reader :chat_message

  private

  def body
    @post.structured_content&.dig("body")
  end

  def transition_post_to_fact_checking!
    @post.update!(
      generation_status: "fact_checking",
      async_job_type: "fact_checking",
      async_job_started_at: Time.current
    )
  end

  def create_running_message
    @conversation.add_assistant_message(
      "Running fact check…",
      metadata: {
        "tool_calls" => [{
          "name" => "run_fact_check",
          "input" => { "trigger" => "manual" },
          "status" => "running"
        }]
      }
    )
  end

  def enqueue_job
    FactCheckJob.perform_later(
      @post.id,
      previous_status: @previous_status,
      conversation_id: @conversation.id,
      chat_message_id: @chat_message.id
    )
  rescue StandardError
    @post.update!(generation_status: @previous_status, async_job_type: nil, async_job_started_at: nil)
    @chat_message.destroy
    raise
  end
end
