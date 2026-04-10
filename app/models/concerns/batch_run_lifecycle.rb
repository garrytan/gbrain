# Shared status machine, counter methods, progress tracking, and soft delete
# for batch email runs.
#
# Status machine:
#   pending → generating → ready_for_review → sending → sent
#                                                    ↘ failed
#
# Included by: DigestRun, EventEmailRun
#
# Host model must have columns:
#   status, total_count, generated_count, skipped_count, approved_count, sent_count,
#   generation_started_at, generation_completed_at, sent_at, deleted_at, special_instructions
module BatchRunLifecycle
  extend ActiveSupport::Concern

  included do
    scope :recent, -> { order(created_at: :desc) }
    scope :by_status, ->(status) { where(status: status) }
    scope :not_deleted, -> { where(deleted_at: nil) }
    scope :deleted, -> { where.not(deleted_at: nil) }
  end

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
    failed = respond_to?(:failed_count) ? failed_count : 0
    ((generated_count + skipped_count + failed).to_f / total_count * 100).round(1)
  end

  def approval_progress
    return 0 if total_count.zero?
    (approved_count.to_f / total_count * 100).round(1)
  end

  def generation_complete?
    return false unless total_count > 0
    if persisted? && respond_to?(:user_emails)
      # Recount from actual email statuses rather than trusting increment_counter
      # totals. This is immune to double-increment from concurrent job executions
      # (e.g. when the watchdog reaper releases a stale job that later completes
      # alongside the re-run).
      user_emails.where(status: %w[generated skipped failed]).count >= total_count
    else
      # Fallback for unsaved records and models without user_emails (e.g. EnrichmentRun)
      failed = respond_to?(:failed_count) ? failed_count : 0
      generated_count + skipped_count + failed >= total_count
    end
  end

  def mark_generating!
    update!(status: "generating", generation_started_at: Time.current)
  end

  def mark_ready_for_review!
    return unless status == "generating"
    update!(status: "ready_for_review", generation_completed_at: Time.current)
  end

  # Atomically transition ready_for_review -> sending.
  # Returns true if THIS caller won the race, false otherwise.
  # Uses UPDATE...WHERE so only one concurrent caller succeeds —
  # PostgreSQL row-level locking guarantees exactly one winner.
  def claim_for_sending!
    rows = self.class.where(id: id, status: "ready_for_review")
                .update_all(status: "sending", updated_at: Time.current)
    if rows > 0
      reload
      true
    else
      false
    end
  end

  def mark_sent!
    update!(status: "sent", sent_at: Time.current)
  end

  def mark_failed!(error = nil)
    attrs = { status: "failed" }
    attrs[:special_instructions] = "FAILED: #{error}" if error && special_instructions.blank?
    update!(attrs)
  end
end
