class ChatConversation < ApplicationRecord
  belongs_to :user
  has_many :chat_messages, dependent: :destroy

  scope :recent, -> { order(updated_at: :desc) }
  scope :visible, -> { where(user_deleted_at: nil) }
  scope :user_deleted, -> { where.not(user_deleted_at: nil) }

  def soft_delete!
    update!(user_deleted_at: Time.current)
  end

  def user_deleted?
    user_deleted_at.present?
  end

  after_create :set_default_title

  def messages_for_context(limit: 15)
    chat_messages.order(created_at: :asc).last(limit)
  end

  def add_user_message(content)
    chat_messages.create!(role: "user", content: content)
  end

  def add_assistant_message(content, metadata: {}, cited_source_ids: [])
    chat_messages.create!(
      role: "assistant",
      content: content,
      metadata: metadata,
      cited_source_ids: cited_source_ids
    )
  end

  def generate_title_from_first_message
    first_message = chat_messages.where(role: "user").first
    return unless first_message

    # Truncate to first 50 chars or first sentence
    content = first_message.content.to_s
    title = content.split(/[.!?]/).first&.strip || content
    title.truncate(50)
  end

  # Generate a smart title based on conversation content using LLM
  def generate_smart_title
    messages = chat_messages.where(role: "user").limit(5).pluck(:content)
    return if messages.empty?

    conversation_sample = messages.join("\n").truncate(500)

    client = Anthropic::Client.new(api_key: Rails.application.credentials.dig(:anthropic, :api_key))
    response = client.messages.create(
      model: "claude-3-5-haiku-20241022",
      max_tokens: 30,
      system: "You generate short titles for conversations. Output ONLY the title, nothing else. No quotes, no explanation.",
      messages: [
        {
          role: "user",
          content: "Generate a 3-6 word title for this conversation:\n\n#{conversation_sample}"
        }
      ]
    )

    new_title = response.content.first.text.strip.truncate(50)
    update(title: new_title) if new_title.present?
    new_title
  rescue => e
    Rails.logger.error("Failed to generate smart title: #{e.message}")
    nil
  end

  private

  def set_default_title
    update(title: "New conversation") if title.blank?
  end
end
