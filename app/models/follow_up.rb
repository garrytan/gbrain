# Follow-up prompts for re-engaging users across chat and digest.
#
# State Machine:
#
#                         ┌─ surfaced_in_chat ──┐
#     pending ────────────┤                     ├──→ resolved
#                         └─ surfaced_in_digest ┘
#                                 │
#                                 └──────────────→ expired
#
class FollowUp < ApplicationRecord
  # == Data Documentation ==
  # FollowUp.
  #
  # == Status Lifecycle ==
  # pending | surfaced_in_chat | surfaced_in_digest | resolved | expired
  #
  # == Key Columns ==
  # user_id: integer.
  # chat_conversation_id: integer (nullable).
  # user_reply_id: integer (nullable).
  # status: string.
  # prompt: text.
  # context: text (nullable).
  # topic_category: string (nullable).
  # priority: integer (nullable).
  # surfaced_at: datetime (nullable).
  # resolved_at: datetime (nullable).
  # expires_at: datetime (nullable).
  # resolved_by_memory_id: integer (nullable).

  STATUSES = %w[pending surfaced_in_chat surfaced_in_digest resolved expired].freeze
  TOPIC_CATEGORIES = %w[issue politician commitment relationship personal civic product].freeze

  belongs_to :user
  belongs_to :chat_conversation, optional: true
  belongs_to :user_reply, class_name: "UserReply", optional: true
  belongs_to :resolved_by_memory, class_name: "UserMemory", optional: true

  validates :status, presence: true, inclusion: { in: STATUSES }
  validates :prompt, presence: true
  validates :topic_category, inclusion: { in: TOPIC_CATEGORIES }, allow_nil: true

  scope :pending, -> { where(status: "pending") }
  scope :active, -> { where(status: %w[pending surfaced_in_chat surfaced_in_digest]) }
  scope :not_expired, -> { where("expires_at IS NULL OR expires_at > ?", Time.current) }
  scope :by_priority, -> { order(priority: :desc, created_at: :desc) }
  scope :for_chat, -> { pending.not_expired.by_priority }
  scope :for_digest, -> { pending.not_expired.by_priority }

  def surface_in_chat!
    update!(status: "surfaced_in_chat", surfaced_at: Time.current)
  end

  def surface_in_digest!
    update!(status: "surfaced_in_digest", surfaced_at: Time.current)
  end

  def resolve!(memory: nil)
    update!(
      status: "resolved",
      resolved_at: Time.current,
      resolved_by_memory: memory
    )
  end

  def expired?
    expires_at.present? && expires_at < Time.current
  end

  def to_context_string
    prefix = topic_category ? "[#{topic_category}] " : ""
    "#{prefix}#{prompt}"
  end
end
