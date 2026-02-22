class ChatMessageClassificationJob < ApplicationJob
  queue_as :low

  def perform(conversation_id)
    conversation = ChatConversation.find_by(id: conversation_id)
    return unless conversation

    ChatMessageClassifierService.new.classify_conversation(conversation)
  end
end
