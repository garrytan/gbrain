class BackfillConfirmPaidWebhookInvitations < ActiveRecord::Migration[8.1]
  # Retroactively applies the new "paid >= min tier ⇒ auto-confirm" rule to
  # existing invitations. Before this change, shadow users and custom-amount
  # donors stayed in status=awaiting_reply even after their payment posted.
  # The audience filter and attendees table key off status=confirmed, so
  # existing rows need to flip to match the new processor behavior.
  #
  # Scope: invitations that are paid + flagged for review + still awaiting
  # reply. Repeat-purchase and at-capacity rows are intentionally excluded —
  # those states exist because the organizer needs to make a call, and the
  # new rule doesn't change that.

  def up
    flipped = 0
    skipped_below_min = 0
    skipped_no_tiers = 0
    skipped_triage = 0
    skipped_capacity = 0

    # Track per-event remaining capacity locally so we don't overbook a
    # capped event by confirming 200 rows against a 100-seat venue. Starts
    # from the live confirmed_count and decrements as we flip rows.
    remaining_capacity = {}

    EventInvitation
      .where(status: "awaiting_reply", needs_review: true, payment_status: "paid")
      .includes(:event)
      .find_each do |inv|
        if %w[at_capacity repeat_purchase].include?(inv.review_reason)
          skipped_triage += 1
          next
        end

        event = inv.event
        tiers = Array(event&.ticket_tiers)
        min_cents = tiers.filter_map { |t| t["amount_cents"].to_i }.min
        if min_cents.nil?
          skipped_no_tiers += 1
          next
        end

        if inv.amount_cents.to_i < min_cents
          skipped_below_min += 1
          next
        end

        # Capacity guard. Events without a capacity cap confirm freely.
        # Events with a capacity cap keep a local counter so rows flipped
        # during this backfill don't exceed the cap.
        if event && event.capacity.to_i > 0
          remaining_capacity[event.id] ||= event.capacity.to_i - event.event_invitations.confirmed.sum(:seats).to_i
          if remaining_capacity[event.id] < inv.seats.to_i
            skipped_capacity += 1
            next
          end
          remaining_capacity[event.id] -= inv.seats.to_i
        end

        # Mirror EventInvitation#confirm! — set confirmed_at and
        # responded_at so the admin UI's "Confirm ✓" column and any
        # analytics keyed off those timestamps stay consistent.
        ts = inv.paid_at || Time.current
        inv.update_columns(
          status: "confirmed",
          confirmed_at: inv.confirmed_at || ts,
          responded_at: inv.responded_at || ts
        )
        say "  confirmed invitation=#{inv.id} event=#{inv.event_id} user=#{inv.user_id} amount=#{inv.amount_cents} reason=#{inv.review_reason}"
        flipped += 1
      end

    say "Backfill complete: flipped=#{flipped} skipped_below_min=#{skipped_below_min} skipped_no_tiers=#{skipped_no_tiers} skipped_triage=#{skipped_triage} skipped_capacity=#{skipped_capacity}"
  end

  def down
    # No-op: we don't know which rows were confirmed by this backfill vs by
    # organizer action, so we can't safely reverse it.
    say "BackfillConfirmPaidWebhookInvitations is a one-way data migration — down is a no-op"
  end
end
