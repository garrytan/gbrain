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

  # Get cited ContentSource records, preserving the order they were cited
  def cited_sources
    return ContentSource.none if cited_source_ids.blank?
    # Preserve order by fetching and sorting by the original array order
    sources = ContentSource.where(id: cited_source_ids).index_by(&:id)
    cited_source_ids.map { |id| sources[id] }.compact
  end

  def has_citations?
    cited_source_ids.present? && cited_source_ids.any?
  end
end
