# Represents a batch email digest generation run.
#
#   Status flow:
#   ┌─────────┐    ┌────────────┐    ┌──────────────────┐    ┌─────────┐    ┌──────┐
#   │ pending │───▶│ generating │───▶│ ready_for_review  │───▶│ sending │───▶│ sent │
#   └─────────┘    └────────────┘    └──────────────────┘    └─────────┘    └──────┘
#                        │                                         │
#                        └─────────────▶ failed ◀─────────────────┘
#
# Runs can be soft-deleted (deleted_at) orthogonal to status.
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
  scope :not_deleted, -> { where(deleted_at: nil) }
  scope :deleted, -> { where.not(deleted_at: nil) }

  def soft_delete!
    update!(deleted_at: Time.current)
  end

  def restore!
    update!(deleted_at: nil)
  end

  def deleted?
    deleted_at.present?
  end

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

  # Sweep UserEmails stuck in "generating" for this run and update counters.
  # Called inline from the generation_status polling endpoint so the admin
  # sees recovery without waiting for the StuckEmailRecoveryJob cron.
  #
  # Uses atomic WHERE to prevent TOCTOU race: if the job completes between
  # detection and update, the WHERE clause won't match and we skip it.
  #
  # Returns the number of emails swept (used in tests and logging).
  STALE_EMAIL_THRESHOLD = 15.minutes

  def sweep_stale_generating_emails!
    return 0 unless status == "generating"

    stale = user_emails.where(status: "generating")
                       .where("updated_at < ?", STALE_EMAIL_THRESHOLD.ago)

    swept = 0
    stale.find_each do |email|
      # Transaction ensures update_all + increment_counter are atomic.
      # Without this, a crash between the two leaves a "failed" email with
      # no skipped_count increment, permanently stranding the run.
      DigestRun.transaction do
        rows = UserEmail.where(id: email.id, status: "generating")
                        .update_all(
                          status: "failed",
                          updated_at: Time.current,
                          error_message: "Timed out after #{STALE_EMAIL_THRESHOLD.inspect} — auto-recovered by polling sweep."
                        )
        next unless rows > 0

        # Increment skipped_count (not generated_count) because generation_complete?
        # uses generated_count + skipped_count >= total_count for progress tracking.
        # skipped_count covers all non-generated completions (skipped, failed, timed-out).
        DigestRun.where(id: id).update_all("skipped_count = skipped_count + 1")
        swept += 1
        Rails.logger.warn("[DigestStaleSweep] Marked UserEmail ##{email.id} as failed for DigestRun ##{id}")
      end
    end

    # Always check completion — even when swept == 0 — so that a prior sweep
    # whose mark_ready_for_review! failed (transient DB error) can self-heal
    # on the next poll instead of leaving the run stuck in "generating".
    reload
    if generation_complete? && status == "generating"
      Rails.logger.info("[DigestStaleSweep] DigestRun ##{id} now complete, transitioning to ready_for_review")
      mark_ready_for_review!
    end

    swept
  end
end
