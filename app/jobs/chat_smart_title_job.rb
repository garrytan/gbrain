class ChatSmartTitleJob < ApplicationJob
  self.priority = Priority::User::Waiting

  def perform(conversation_id)
    conversation = ChatConversation.find_by(id: conversation_id)
    return unless conversation

    conversation.generate_smart_title
  end
end
