class ChatConversation < ApplicationRecord
  belongs_to :user
  has_many :chat_messages, dependent: :destroy

  scope :recent, -> { order(updated_at: :desc) }

  after_create :set_default_title

  def messages_for_context(limit: 15)
    chat_messages.order(created_at: :asc).last(limit)
  end

  def add_user_message(content)
    chat_messages.create!(role: "user", content: content)
  end

  def add_assistant_message(content, metadata: {})
    chat_messages.create!(role: "assistant", content: content, metadata: metadata)
  end

  def generate_title_from_first_message
    first_message = chat_messages.where(role: "user").first
    return unless first_message

    # Truncate to first 50 chars or first sentence
    content = first_message.content.to_s
    title = content.split(/[.!?]/).first&.strip || content
    title.truncate(50)
  end

  private

  def set_default_title
    update(title: "New conversation") if title.blank?
  end
end
