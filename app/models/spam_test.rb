# Tracks a MailReach inbox placement test.
#
# State machine:
#
#   ┌─────────┐
#   │ pending  │──── cancel ────┐
#   └────┬─────┘                │
#        │ CreateSpamTestJob     │
#        ▼                      ▼
#   ┌──────────┐         ┌───────────┐
#   │processing├─cancel─►│ cancelled  │
#   └──┬───┬───┘         └───────────┘
#      │   │
#      │   │ timeout/error
#      ▼   ▼
# ┌─────────┐  ┌────────┐
# │completed│  │ failed │
# └─────────┘  └────────┘
#
class SpamTest < ApplicationRecord
  STATUSES = %w[pending processing completed failed cancelled].freeze

  belongs_to :triggered_by, class_name: "User", optional: true

  validates :status, inclusion: { in: STATUSES }
  validates :mailreach_test_id, uniqueness: true, allow_nil: true

  scope :recent, -> { order(created_at: :desc) }
  scope :processing, -> { where(status: "processing") }

  def completed?
    status == "completed"
  end

  def failed?
    status == "failed"
  end

  def cancelled?
    status == "cancelled"
  end

  def processing?
    status == "processing"
  end

  def terminal?
    completed? || failed? || cancelled?
  end

  # Compute inbox/spam/missing rates from a MailReach results array.
  # Each entry has "received_in" => "inbox"|"INBOX"|"spam"|"SPAM"|nil.
  # Returns nil if seeds is blank (caller should handle as failure).
  def self.rates_from_results(seeds)
    return nil if seeds.blank?

    inbox_count = seeds.count { |s| s["received_in"]&.downcase == "inbox" }
    spam_count = seeds.count { |s| s["received_in"]&.downcase == "spam" }
    missing_count = seeds.size - inbox_count - spam_count
    total = seeds.size.to_f

    {
      inbox_rate: (inbox_count / total * 100).round(1),
      spam_rate: (spam_count / total * 100).round(1),
      missing_rate: (missing_count / total * 100).round(1)
    }
  end

  def mark_completed!(inbox_rate:, spam_rate:, missing_rate:, results_json:)
    update!(
      status: "completed",
      inbox_rate: inbox_rate,
      spam_rate: spam_rate,
      missing_rate: missing_rate,
      results_json: results_json,
      tested_at: Time.current
    )
  end

  def mark_failed!(message)
    update!(status: "failed", error_message: message)
  end

  def mark_cancelled!
    update!(status: "cancelled")
  end
end
