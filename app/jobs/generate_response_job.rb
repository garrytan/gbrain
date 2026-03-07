# Generates an AI response to a user's reply.
# Queued after ProcessUserReplyJob extracts memories.
class GenerateResponseJob < ApplicationJob
  queue_as :low

  def perform(reply_id, instructions: nil)
    reply = UserReply.find(reply_id)
    reply.update!(inbox_status: "generating") unless reply.inbox_status == "generating"
    ResponseGenerationService.new(reply).generate!(instructions: instructions)
  rescue ActiveRecord::RecordNotFound
    Rails.logger.warn "[GenerateResponseJob] Reply #{reply_id} not found"
  end
end
