class ChatMessage < ApplicationRecord
  belongs_to :chat_conversation, touch: true, counter_cache: :message_count

  ROLES = %w[user assistant system].freeze

  validates :role, presence: true, inclusion: { in: ROLES }
  validates :content, presence: true

  scope :by_created, -> { order(created_at: :asc) }
  scope :user_messages, -> { where(role: "user") }
  scope :assistant_messages, -> { where(role: "assistant") }

  def user?
    role == "user"
  end

  def assistant?
    role == "assistant"
  end

  def to_api_format
    { role: role, content: content }
  end
end
