# Represents a batch email digest generation run.
#
#   Status flow:
#   ┌─────────┐    ┌────────────┐    ┌──────────────────┐    ┌─────────┐    ┌──────┐
#   │ pending │───▶│ generating │───▶│ ready_for_review  │───▶│ sending │───▶│ sent │
#   └─────────┘    └────────────┘    └──────────────────┘    └─────────┘    └──────┘
#                     │      ▲                                      │
#                     ▼      │                                      │
#                  ┌────────┐                                       │
#                  │ paused │                                       │
#                  └────────┘                                       │
#                        └─────────────▶ failed ◀──────────────────┘
#
# Runs can be soft-deleted (deleted_at) orthogonal to status.
#
class DigestRun < ApplicationRecord
  # == Data Documentation ==
  # Batch email generation run. Creates UserEmails for all eligible members.
  #
  # == Status Lifecycle ==
  # pending | generating | paused | ready_for_review | sending | sent | failed
  #
  # == Key Columns ==
  # frequency: string.
  # status: string.
  # audience: string (nullable).
  # special_instructions: text (nullable).
  # total_count: integer (nullable).
  # generated_count: integer (nullable).
  # approved_count: integer (nullable).
  # sent_count: integer (nullable).
  # skipped_count: integer (nullable).
  # triggered_by: string (nullable).
  # post_catalog: jsonb (nullable).
  # generation_started_at: datetime (nullable).
  # generation_completed_at: datetime (nullable).
  # approved_at: datetime (nullable).
  # sent_at: datetime (nullable).
  # period_start: datetime (nullable).
  # period_end: datetime (nullable).
  # deleted_at: datetime (nullable).
  # writing_voice_id: integer (nullable).
  # error_message: text (nullable).
  # failed_count: integer.

  include BatchRunLifecycle

  STATUSES = %w[pending generating paused ready_for_review sending sent failed].freeze
  FREQUENCIES = %w[daily weekly].freeze
  AUDIENCES = %w[active all sample].freeze

  belongs_to :writing_voice, optional: true
  has_many :user_emails, -> { where(email_type: "digest") }, dependent: :destroy
  # Backward-compatible alias
  alias_method :digest_emails, :user_emails

  validates :frequency, inclusion: { in: FREQUENCIES }
  validates :status, inclusion: { in: STATUSES }
  validates :audience, inclusion: { in: AUDIENCES }

  def pause!
    raise "Can only pause a generating run (current: #{status})" unless status == "generating"
    transaction do
      update!(status: "paused")
      discard_pending_jobs!
    end
  end

  def resume!
    raise "Can only resume a paused run (current: #{status})" unless status == "paused"

    # Touch updated_at on in-flight emails so the stale sweep doesn't
    # immediately kill them after a long pause
    user_emails.where(status: "generating").update_all(updated_at: Time.current)

    # If all emails finished while paused, transition directly
    if generation_complete?
      update!(status: "generating")
      mark_ready_for_review!
      return
    end

    update!(status: "generating")

    # Re-enqueue pending emails (jobs silently returned when paused)
    user_emails.where(status: "pending").find_each do |email|
      UserEmailGenerationJob.perform_later(email.id)
    end
  end

  # Sweep UserEmails stuck in "generating" for this run and update counters.
  # Called inline from the generation_status polling endpoint so the admin
  # sees recovery without waiting for the StuckEmailRecoveryJob cron.
  #
  # Uses atomic WHERE to prevent TOCTOU race: if the job completes between
  # detection and update, the WHERE clause won't match and we skip it.
  #
  # Returns the number of emails swept (used in tests and logging).
  STALE_EMAIL_THRESHOLD = 2.minutes

  def sweep_stale_generating_emails!
    return 0 unless status == "generating"

    stale = user_emails.where(status: "generating")
                       .where("updated_at < ?", STALE_EMAIL_THRESHOLD.ago)

    swept = 0
    stale.find_each do |email|
      # Transaction ensures update_all + increment_counter are atomic.
      # Without this, a crash between the two leaves a "failed" email with
      # no failed_count increment, permanently stranding the run.
      DigestRun.transaction do
        rows = UserEmail.where(id: email.id, status: "generating")
                        .update_all(
                          status: "failed",
                          failed_stage: "generation",
                          updated_at: Time.current,
                          error_message: "Timed out after #{STALE_EMAIL_THRESHOLD.inspect} — auto-recovered by polling sweep."
                        )
        next unless rows > 0

        # Increment failed_count so generation_complete? can detect all emails are done.
        DigestRun.where(id: id).update_all("failed_count = failed_count + 1")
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

  # Override BatchRunLifecycle#mark_failed! to use dedicated error_message column
  # instead of clobbering special_instructions.
  # When no explicit error is given, aggregates the most common child email error.
  def mark_failed!(error = nil)
    msg = error
    if msg.blank?
      top_error = user_emails.where.not(error_message: [nil, ""])
                    .group(:error_message)
                    .order(Arel.sql("COUNT(*) DESC"))
                    .limit(1)
                    .count
                    .keys.first
      msg = top_error if top_error.present?
    end

    update!(status: "failed", error_message: msg&.truncate(500))
  end

  private

  # Remove SolidQueue jobs for pending emails so they don't clog the queue.
  # Jobs are re-enqueued fresh on resume! anyway. FK cascade on
  # solid_queue_ready_executions handles execution cleanup.
  def discard_pending_jobs!
    email_ids = user_emails.where(status: "pending").pluck(:id)
    return if email_ids.empty?

    count = SolidQueue::Job
      .where(class_name: "UserEmailGenerationJob", finished_at: nil)
      .where.not(id: SolidQueue::ClaimedExecution.select(:job_id))
      .where("(arguments::jsonb -> 'arguments' -> 0)::bigint IN (?)", email_ids)
      .delete_all
    Rails.logger.info("[DigestRun##{id}] Discarded #{count} SolidQueue jobs on pause")
  end
end
