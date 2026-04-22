class ClearNeedsReviewOnAutoConfirmedInvitations < ActiveRecord::Migration[8.1]
  # Rows with status=confirmed AND review_reason in (shadow_user, custom_amount)
  # are already counted as attendees — the needs_review flag on them is stale
  # noise that inflates the "Needs review" count on the event admin page
  # without any organizer action possible (they're already confirmed).
  #
  # Keep review_reason populated so the "Shadow user" / "Custom amount" pill
  # on the attendees row stays informational. Just drop needs_review so the
  # row stops showing up in the Needs Review section.
  #
  # Triage cases — repeat_purchase, at_capacity, and any below-min-tier rows
  # that are still awaiting_reply — are intentionally left alone.

  def up
    cleared = EventInvitation
      .where(status: "confirmed", needs_review: true)
      .where(review_reason: %w[shadow_user custom_amount])
      .update_all(needs_review: false)

    say "Cleared needs_review on #{cleared} auto-confirmed invitation(s) (badge stays via review_reason)"
  end

  def down
    # No-op: we can't distinguish rows cleared by this migration from rows
    # cleared by an organizer after acknowledging the review.
    say "One-way data migration — down is a no-op"
  end
end
