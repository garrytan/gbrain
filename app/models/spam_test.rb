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
  # == Data Documentation ==
  # Spam detection test result for a user signup or action.
  #
  # == Status Lifecycle ==
  # pending → processing → completed | failed
  # cancelled (admin cancelled)
  #
  # == Key Columns ==
  # mailreach_test_id: string (nullable).
  # status: string (nullable).
  # inbox_rate: decimal (nullable).
  # spam_rate: decimal (nullable).
  # missing_rate: decimal (nullable).
  # results_json: jsonb (nullable).
  # error_message: text (nullable).
  # triggered_by_id: integer (nullable).
  # tested_at: datetime (nullable).
  # seeds_total: integer (nullable).
  # seeds_sent: integer (nullable).
  # seeds_failed: integer (nullable).
  # email_type: string (nullable).
  # rendered_html: text (nullable).

  STATUSES = %w[pending processing completed failed cancelled].freeze
  EMAIL_TYPES = %w[digest event_initial_invite event_follow_up event_you_should_meet].freeze

  belongs_to :triggered_by, class_name: "User", optional: true

  validates :status, inclusion: { in: STATUSES }
  validates :email_type, inclusion: { in: EMAIL_TYPES }, allow_nil: true
  validates :mailreach_test_id, uniqueness: true, allow_nil: true

  scope :recent, -> { order(Arel.sql("COALESCE(tested_at, created_at) DESC")) }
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

  # Compute rates from the summary hash returned by the list endpoint.
  # Format: {"INBOX" => 16, "SPAM" => 13}
  # Returns nil if summary is blank or has no counts.
  def self.rates_from_summary(summary)
    return nil if summary.blank?

    inbox_count = summary["INBOX"].to_i
    spam_count = summary["SPAM"].to_i
    total = inbox_count + spam_count
    return nil if total == 0

    {
      inbox_rate: (inbox_count.to_f / total * 100).round(1),
      spam_rate: (spam_count.to_f / total * 100).round(1),
      missing_rate: 0.0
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
