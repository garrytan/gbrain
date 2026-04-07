# frozen_string_literal: true

# Async image generation for MCP clients.
# Delegates to WorkshopImageTool#generate_images which already handles:
# - DB record creation (ContentSource, ContentMedia)
# - Parallel image generation via Concurrent::Future
# - Writing results to conversation.working_draft["image_workshop"]
#
# The synchronous tool already writes to conversation.working_draft on completion,
# so this job just wraps it in a background context.
class ImageWorkshopJob < ApplicationJob
  self.priority = Priority::Admin::Waiting
  limits_concurrency to: 1, key: ->(post_id, **) { "post_generation_#{post_id}" }, group: "PostContentJob"

  def perform(post_id, conversation_id:, concepts: nil)
    post = Post.find(post_id)
    conversation = ChatConversation.find_by(id: conversation_id)
    return unless conversation

    user = conversation.user

    tool = PostWriterTools::WorkshopImageTool.new(
      user: user,
      post: post,
      conversation: conversation
    )

    input = { "action" => "generate_images" }
    input["concepts"] = concepts if concepts.present?

    tool.call(input)
    # WorkshopImageTool#generate_images writes results to conversation.working_draft automatically
  end
end
