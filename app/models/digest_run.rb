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
  include BatchRunLifecycle

  STATUSES = %w[pending generating ready_for_review sending sent failed].freeze
  FREQUENCIES = %w[daily weekly].freeze
  AUDIENCES = %w[active all sample].freeze

  belongs_to :writing_voice, optional: true
  has_many :user_emails, -> { where(email_type: "digest") }, dependent: :destroy
  # Backward-compatible alias
  alias_method :digest_emails, :user_emails

  validates :frequency, inclusion: { in: FREQUENCIES }
  validates :status, inclusion: { in: STATUSES }
  validates :audience, inclusion: { in: AUDIENCES }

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
