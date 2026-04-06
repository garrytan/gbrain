# A proposed write action from an admin chat tool, awaiting human confirmation.
#
# The LLM can propose writes but cannot execute them. The proposal is saved here,
# a server-rendered confirmation card appears in chat, and the admin clicks
# Confirm or Reject. Only the confirm controller endpoint can execute the write.
#
# == Status Lifecycle ==
# pending → confirmed (admin clicked Confirm)
#         → rejected  (admin clicked Reject)
#         → expired   (expires_at passed without action)
#
# == Key Columns ==
# chat_conversation_id: integer.
# chat_message_id: integer (nullable). The message that proposed this action.
# user_id: integer. Admin who initiated the request.
# confirmed_by_id: integer (nullable). Admin who clicked Confirm.
# tool_name: string. Identifies which executor to use.
# status: string. pending | confirmed | rejected | expired.
# proposal_data: jsonb. Normalized args for execution (what gets written).
# preview_data: jsonb. Human-readable preview (what the admin sees).
#   preview_data.summary: plain English description
#   preview_data.changes: [{action: "CREATE", table: "offices", fields: {...}}, ...]
# result_message: text. What happened after execution.
# expires_at: datetime. Auto-expire if not confirmed.
# lock_version: integer. Optimistic locking for double-click prevention.
#
class PendingToolAction < ApplicationRecord
  # == Data Documentation ==
  # A proposed write action from an admin chat tool, awaiting human confirmation.
  #
  # == Status Lifecycle ==
  # pending → confirmed (admin clicked Confirm)
  #         → rejected  (admin clicked Reject)
  #         → expired   (expires_at passed without action)
  #
  # == Key Columns ==
  # chat_conversation_id: integer. Required.
  # chat_message_id: integer (nullable). The message that proposed this action.
  # user_id: integer. Admin who initiated the request.
  # confirmed_by_id: integer (nullable). Admin who clicked Confirm.
  # tool_name: string. Identifies which executor to use.
  # status: string. pending | confirmed | rejected | expired.
  # proposal_data: jsonb. Normalized args for execution.
  #   For meeting_tracking: { jurisdiction_name:, slug:, office_title:, level:, meeting_ingestion_sources: }
  # preview_data: jsonb. Human-readable preview.
  #   { summary: "...", changes: [{ action:, table:, fields: {} }] }
  # result_message: text (nullable). What happened after execution.
  # expires_at: datetime (nullable). Auto-expire if not confirmed.
  # lock_version: integer. Optimistic locking for double-click prevention.
  belongs_to :chat_conversation
  belongs_to :chat_message, optional: true
  belongs_to :user
  belongs_to :confirmed_by, class_name: "User", optional: true

  STATUSES = %w[pending confirmed rejected expired].freeze

  validates :tool_name, presence: true
  validates :status, inclusion: { in: STATUSES }
  validates :proposal_data, presence: true
  validates :preview_data, presence: true
  validate :validate_proposal_data_keys

  def validate_proposal_data_keys
    return unless tool_name == "meeting_tracking" && proposal_data.present?
    required = %w[jurisdiction_name slug office_title]
    missing = required - proposal_data.keys.map(&:to_s)
    errors.add(:proposal_data, "missing required keys: #{missing.join(', ')}") if missing.any?
  end

  scope :pending, -> { where(status: "pending") }
  scope :confirmed, -> { where(status: "confirmed") }

  def pending?
    status == "pending"
  end

  def confirmable?
    pending? && !expired?
  end

  def expired?
    expires_at.present? && expires_at.past?
  end

  def confirm!(confirmed_by:)
    with_lock do
      raise "Action is not confirmable" unless confirmable?

      result = PendingToolActionExecutor.execute!(self, confirmed_by: confirmed_by)

      update!(
        status: "confirmed",
        confirmed_by: confirmed_by,
        confirmed_at: Time.current,
        result_message: result.to_s
      )
    end
  end

  def reject!
    with_lock do
      raise "Action is not rejectable" unless pending?
      update!(status: "rejected")
    end
  end
end
