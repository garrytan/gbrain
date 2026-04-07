# Generates an AI response to a user's reply.
# Queued after ProcessUserReplyJob extracts memories.
class GenerateResponseJob < ApplicationJob
  self.priority = Priority::Admin::Waiting

  def perform(reply_id, instructions: nil)
    reply = UserReply.find(reply_id)

    # Guard: skip if draft already exists (prevents duplicate generation on retry/race)
    if reply.response_email.present?
      Rails.logger.info "[GenerateResponseJob] Draft already exists for reply #{reply_id}, skipping"
      return
    end

    reply.update!(inbox_status: "generating") unless reply.inbox_status == "generating"
    ResponseGenerationService.new(reply).generate!(instructions: instructions)
  rescue ActiveRecord::RecordNotFound
    Rails.logger.warn "[GenerateResponseJob] Reply #{reply_id} not found"
  end
end
