# Represents a batch email digest generation run.
#
#   Status flow:
#   ┌─────────┐    ┌────────────┐    ┌──────────────────┐    ┌─────────┐    ┌──────┐
#   │ pending │───▶│ generating │───▶│ ready_for_review  │───▶│ sending │───▶│ sent │
#   └─────────┘    └────────────┘    └──────────────────┘    └─────────┘    └──────┘
#                        │                                         │
#                        └─────────────▶ failed ◀─────────────────┘
#
class DigestRun < ApplicationRecord
  STATUSES = %w[pending generating ready_for_review sending sent failed].freeze
  FREQUENCIES = %w[daily weekly].freeze
  AUDIENCES = %w[active all sample].freeze

  has_many :user_emails, -> { where(email_type: "digest") }, dependent: :destroy
  # Backward-compatible alias
  alias_method :digest_emails, :user_emails

  validates :frequency, inclusion: { in: FREQUENCIES }
  validates :status, inclusion: { in: STATUSES }
  validates :audience, inclusion: { in: AUDIENCES }

  scope :recent, -> { order(created_at: :desc) }
  scope :by_status, ->(status) { where(status: status) }

  def generation_progress
    return 0 if total_count.zero?
    ((generated_count + skipped_count).to_f / total_count * 100).round(1)
  end

  def approval_progress
    return 0 if total_count.zero?
    (approved_count.to_f / total_count * 100).round(1)
  end

  def generation_complete?
    generated_count + skipped_count >= total_count && total_count > 0
  end

  def mark_generating!
    update!(status: "generating", generation_started_at: Time.current)
  end

  def mark_ready_for_review!
    update!(status: "ready_for_review", generation_completed_at: Time.current)
  end

  def mark_sending!
    update!(status: "sending")
  end

  def mark_sent!
    update!(status: "sent", sent_at: Time.current)
  end

  def mark_failed!(error = nil)
    attrs = { status: "failed" }
    # Store error in special_instructions if needed for debugging
    attrs[:special_instructions] = "FAILED: #{error}" if error && special_instructions.blank?
    update!(attrs)
  end
end
