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

  # User_email statuses that mean "this email is no longer in the generation
  # phase." The full lifecycle is:
  #   pending → generating → generated → approved → sending → sent
  # plus terminal off-ramps: skipped, failed, cancelled, bounced.
  #
  # Anything in this set has either reached the end of generation cleanly
  # (generated, then optionally approved/sending/sent by downstream actions)
  # or hit a terminal off-ramp. Used by `generation_complete?` so a run can
  # transition `generating → ready_for_review` even when the admin clicks
  # "Approve All" before all per-recipient generations finish — the
  # already-approved emails are downstream of generation, not blocking it.
  POST_GENERATION_USER_EMAIL_STATES = %w[
    generated skipped failed
    approved sending sent
    cancelled bounced
  ].freeze

  included do
    scope :recent, -> { order(created_at: :desc) }
    scope :by_status, ->(status) { where(status: status) }
    scope :not_deleted, -> { where(deleted_at: nil) }
    scope :deleted, -> { where.not(deleted_at: nil) }
  end

  # Use update_columns to bypass validations. Soft-delete should never fail
  # because of unrelated model state (e.g. an event-typed GenericEmailRun whose
  # event was deleted — the `validates :event, presence:` rule would otherwise
  # raise RecordInvalid and make the run permanently unarchivable).
  def soft_delete!
    update_columns(deleted_at: Time.current, updated_at: Time.current)
  end

  def restore!
    update_columns(deleted_at: nil, updated_at: Time.current)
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
      #
      # Includes downstream states (approved/sending/sent) so a run isn't stuck
      # in `generating` just because an admin clicked "Approve All" on the
      # partial set before every recipient finished generating. Those emails
      # are past generation, not still in it.
      user_emails.where(status: POST_GENERATION_USER_EMAIL_STATES).count >= total_count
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

  # Admin escape hatch: force a run out of `generating`/`paused` into
  # `ready_for_review` regardless of per-recipient status. Used when a deploy
  # or worker death strands a small number of `pending`/`generating`
  # user_emails — those rows stay frozen, but the run can still be approved
  # and sent for everyone whose email did finish.
  def force_ready_for_review!
    return false unless status.in?(%w[generating paused])
    update!(status: "ready_for_review", generation_completed_at: generation_completed_at || Time.current)
    true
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
