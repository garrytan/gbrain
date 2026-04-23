# Runs the Writer Chat tool-calling loop in the background.
#
# Controller persists the user message synchronously (so the writer sees their
# own message morph in immediately), then enqueues this job. The job invokes
# ChatResponderService#call with skip_user_message: true, which handles the
# tool loop and persists the single assistant message (with tool_calls in
# metadata) at the end.
#
# Broadcasts a Turbo Stream refresh on completion and on failure so the open
# editor tab morphs in the new assistant message / error state.
#
# Idempotent on SolidQueue retry: if an assistant message already exists for
# the given user_message_id, the job returns without re-running.
class ChatResponderJob < ApplicationJob
  # No explicit priority: ai_chat has a dedicated worker pool (config/queue.yml),
  # so priority ordering within the wildcard pool doesn't apply. Setting
  # Priority::User::Waiting here would activate the 30s critical timeout wrap
  # in ApplicationJob — chat tool loops routinely take 10-30s.
  queue_as :ai_chat

  def perform(conversation_id:, user_message_id:)
    conversation = ChatConversation.find(conversation_id)
    user_message = ChatMessage.find(user_message_id)
    post = conversation.post_context

    return if already_responded?(conversation, user_message)

    begin
      ChatResponderService.new(
        conversation: conversation,
        user_message: user_message.content,
        skip_user_message: true,
      ).call
    rescue => e
      Rails.logger.error("[ChatResponderJob] #{e.class}: #{e.message}")
      Sentry.capture_exception(e, extras: { conversation_id: conversation_id, user_message_id: user_message_id }) if defined?(Sentry)
      conversation.add_assistant_message(
        "Writer Chat hit an error... please try again.",
        metadata: { "error" => e.class.name, "error_message" => e.message.to_s.truncate(500) },
      )
      raise
    ensure
      post&.broadcast_refresh_later_to(post, :editor)
    end
  end

  private

  # Id-based (not time-based) so two messages created in the same tick can't
  # collide. If any assistant message with id > user_message.id exists, some
  # run has already covered this (or a later) user turn.
  def already_responded?(conversation, user_message)
    conversation.chat_messages
      .where(role: "assistant")
      .where("id > ?", user_message.id)
      .exists?
  end
end
