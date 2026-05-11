# Freezes a user_email's blocks at approval time.
#
# Takes the parent run's blocks and produces a per-recipient snapshot on
# user_email.blocks. Two transforms happen here:
#
#   1. Any `ai` block is replaced with a `text` block (style=body) containing
#      the LLM-generated body from user_email.body. If the body is blank
#      (skipped recipient, static run), the AI block is dropped entirely
#      rather than emitting an empty paragraph.
#
#   2. System blocks (greeting, unsubscribe) pass through unchanged. The
#      renderer produces the "Hi {name}," opener and the unsubscribe footer
#      from them at send time.
#
# Dynamic CTA URL resolution (e.g. `dynamic_url: "rsvp"`) intentionally
# does NOT happen here — those per-user tokens are generated at SEND time
# by DynamicUrlResolver. Reason: signed tokens expire (30 days for RSVP),
# so freezing them at approval means a delayed batch sends dead links.
# The frozen snapshot keeps `dynamic_url` as-is; the sender resolves it
# against the live user + event when actually mailing.
#
# Once snapshotted, editing the run's blocks has NO effect on this
# user_email — the send path reads ONLY from user_email.blocks for copy.
# This is the whole point: approval = frozen copy.
class EmailRunApprovalService
  def initialize(user_email)
    @user_email = user_email
    @user = user_email.user
    @run = user_email.generic_email_run
  end

  # Returns the frozen blocks array for this user_email. Does NOT persist —
  # caller is responsible for `user_email.update!(blocks: ...)` as part of
  # the approval transition (same transaction).
  def build_frozen_blocks
    raise ArgumentError, "no run attached to user_email ##{@user_email.id}" if @run.nil?

    Array(@run.blocks).filter_map { |block| transform_block(block) }
  end

  # Snapshots blocks + flips status="generated" → "approved" atomically.
  # Only transitions rows that are currently in "generated" state to
  # prevent racing with skip/regenerate/unapprove flips. Returns true
  # when THIS call did the transition, false if the row was in any
  # other state (already approved, skipped, sending, sent, …).
  #
  # Also bumps the parent run's `approved_count` counter so the reviewer
  # header reflects per-row approvals immediately. Without this, only
  # `approve_all!` keeps the counter in sync — and per-row approvals
  # silently drift the counter from reality (production 2026-05-11:
  # 218 user_emails in `approved` status, run.approved_count = 0, UI
  # showed "0 approved" and "Send All Queued (0)" because the counter
  # was the truth source).
  def approve!
    run_id_for_counter = nil

    transitioned = UserEmail.transaction do
      # Row-lock to stop a concurrent skip/unapprove from flipping state
      # between our snapshot read and the status flip.
      fresh = UserEmail.lock.find_by(id: @user_email.id)
      next false if fresh.nil? || fresh.status != "generated"

      @user_email = fresh
      @user = fresh.user
      frozen = build_frozen_blocks

      fresh.update!(status: "approved", approved_at: Time.current, blocks: frozen)
      run_id_for_counter = fresh.generic_email_run_id
      true
    end

    # Counter bump happens AFTER the txn commits so a roll-back can't
    # leave the counter ahead of the actual row state.
    GenericEmailRun.increment_counter(:approved_count, run_id_for_counter) if transitioned && run_id_for_counter
    transitioned
  end

  private

  def transform_block(block)
    return nil unless block.is_a?(Hash)

    case block["type"]
    when "ai"
      replace_ai_block(block)
    else
      # cta dynamic_url stays on the block; DynamicUrlResolver handles it
      # at send time. Static ctas / text / image / divider / greeting /
      # unsubscribe pass through unchanged.
      block
    end
  end

  # Turns an AI block into a frozen text-body block containing the LLM output.
  # Returns nil when the body is blank — better to drop the block than emit
  # an empty paragraph.
  def replace_ai_block(_block)
    body = @user_email.body.to_s
    return nil if body.blank?

    {
      "id" => SecureRandom.uuid,
      "type" => "text",
      "style" => "body",
      "content" => body
    }
  end
end
