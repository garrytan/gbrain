class ActbluePaymentProcessor
  # Processes a parsed ActBlue webhook against a known Event.
  #
  #                    ┌──────────────┐
  #                    │ ParsedPayment │
  #                    └──────┬───────┘
  #                           │
  #            ┌──────────────▼───────────────┐
  #            │ find user by any email?      │
  #            │ (primary OR linked emails)   │
  #            └──┬───────────────────────┬───┘
  #              no                       yes
  #               │                       │
  #               ▼                       ▼
  #       create shadow user       tier_for(amount) ?
  #       (ContactDiscovery)       ┌────┴─────┐
  #               │               nil        hit
  #               ▼                │          │
  #      build_review_invitation   ▼          ▼
  #      reason: shadow_user   build_review   capacity?
  #        (see below)         _invitation    ┌───┴────┐
  #                            reason:custom  no       yes
  #                            (see below)     │        │
  #                                            ▼        ▼
  #                                   repeat receipt?  needs_review:true
  #                                   ┌──────┴──────┐  reason:at_capacity
  #                                  no            yes (paid, not confirmed)
  #                                   │             │
  #                                   ▼             ▼
  #                                processed    needs_review:true
  #                                (confirmed)  reason:repeat_purchase
  #                                              (leaves existing inv)
  #
  # Membership is not gating: non-members who pay a recognized tier auto-
  # confirm as paying guests. Shadow users and custom-amount donors are now
  # also auto-confirmed when they paid at least the cheapest tier price
  # (see build_review_invitation below) — they get a `needs_review: true`
  # badge in the admin UI but are counted as attendees.
  #
  # build_review_invitation (called for shadow_user and custom_amount):
  #   ┌─────────────────────┐
  #   │ find_or_create_by   │
  #   └──────────┬──────────┘
  #              │
  #              ▼
  #   with_lock:
  #   ┌─────────────────────────────────────┐
  #   │ same receipt already recorded?      │
  #   │   yes → idempotent replay, return   │
  #   │                                     │
  #   │ different receipt already present?  │
  #   │   yes → don't overwrite the         │
  #   │         original review_reason,     │
  #   │         just log the repeat.        │
  #   │                                     │
  #   │ fresh row:                          │
  #   │   mark_paid!(receipt, amount, tier) │
  #   │   ├── amount >= min_tier_cents?     │
  #   │   │   yes → confirm! + flag_review  │
  #   │   │         (shows as attendee with │
  #   │   │          "Shadow user" / "Custom│
  #   │   │          amount" badge)         │
  #   │   │   no  → flag_for_review only    │
  #   │   │         (stays awaiting_reply,  │
  #   │   │          organizer adjudicates) │
  #   └─────────────────────────────────────┘

  Result = Data.define(:status, :invitation, :user, :tier_name, :error)

  # ParsedPayment is the subset of the ActBlue webhook payload that matters
  # to matching. We deliberately do NOT carry refcode — ActBlue's real 2026
  # payload sends it as null on donation forms, and our matching is
  # email-first. seats always ships 1 until we see a real
  # multi-ticket webhook and update the parser; the repeat-purchase path
  # catches the "second separate payment" shape in the meantime.
  ParsedPayment = Data.define(
    :receipt_id,
    :amount_cents,
    :donor_email,
    :donor_name
  )

  def initialize(event:, logger: Rails.logger)
    @event = event
    @logger = logger
  end

  def process(payment, retries: 0)
    user = find_user(payment)

    unless user
      user = create_shadow_user(payment)
      unless user
        # Shadow creation failed (DB/validation error inside ContactDiscovery).
        # Fall back to the old bail-out: no invitation created, admin sees the
        # raw row in the webhook inbox as `unmatched_no_user`.
        return Result.new(status: "unmatched_no_user", invitation: nil, user: nil, tier_name: nil, error: "shadow user creation failed")
      end
      invitation = build_review_invitation(user: user, payment: payment, reason: "shadow_user", tier_name: nil)
      return Result.new(status: "unmatched_no_user", invitation: invitation, user: user, tier_name: nil, error: nil)
    end

    # Non-members who pay a recognized tier amount auto-confirm as paying
    # guests (no membership granted — the "Non-member" pill in the admin
    # list derives from user.display_member_status, not invitation state).
    # Non-members with custom amounts still hit the custom_amount review
    # branch below.
    tier = @event.tier_for(payment.amount_cents)
    unless tier
      # Soft signal for investigation — log any custom amount that's above
      # the smallest tier so we can spot multi-ticket / round-up patterns
      # in real traffic. Do NOT change behavior: the row still goes to
      # review as custom_amount and the organizer decides. Civic donors
      # overpay routinely; we don't want to add friction until we see
      # real multi-ticket payloads.
      log_possible_overpayment(payment)
      invitation = build_review_invitation(user: user, payment: payment, reason: "custom_amount", tier_name: "Custom")
      return Result.new(status: "custom_amount", invitation: invitation, user: user, tier_name: "Custom", error: nil)
    end

    invitation = EventInvitation.find_or_create_by!(event: @event, user: user) do |inv|
      inv.status     = "awaiting_reply"
      inv.invited_at = Time.current
      inv.seats      = 1
    end

    invitation.with_lock do
      # Idempotent replay — we've already recorded this receipt.
      if invitation.actblue_receipt_id == payment.receipt_id
        return Result.new(status: "processed", invitation: invitation, user: user, tier_name: tier["name"], error: nil)
      end

      # Second distinct ActBlue payment against the same (event, user).
      # Under the old processor this was `failed`. New behavior: keep the
      # existing invitation as-is (first receipt still wins as the stored
      # actblue_receipt_id) and flag for review so the organizer can decide
      # whether to bump seats. Do NOT overwrite the receipt — first-write-
      # wins makes concurrent-race behavior predictable.
      if invitation.actblue_receipt_id.present?
        @logger.warn "[ActbluePaymentProcessor] Repeat purchase: invitation=#{invitation.id} already has receipt=#{invitation.actblue_receipt_id}, new receipt=#{payment.receipt_id}"
        invitation.flag_for_review!("repeat_purchase")
        return Result.new(
          status:     "repeat_purchase",
          invitation: invitation,
          user:       user,
          tier_name:  tier["name"],
          error:      nil
        )
      end

      # Capacity guard — don't silently over-confirm a sold-out event.
      # Record the payment (the money is already collected by ActBlue) but
      # leave the invitation in awaiting_reply and flag for review so the
      # admin has to make a call (override or refund).
      if @event.at_capacity? && invitation.status != "confirmed"
        invitation.mark_paid!(receipt_id: payment.receipt_id, amount_cents: payment.amount_cents, tier_name: tier["name"])
        invitation.flag_for_review!("at_capacity")
        return Result.new(
          status:     "at_capacity",
          invitation: invitation,
          user:       user,
          tier_name:  tier["name"],
          error:      "Event is at capacity — payment recorded, invitation NOT confirmed"
        )
      end

      invitation.mark_paid!(receipt_id: payment.receipt_id, amount_cents: payment.amount_cents, tier_name: tier["name"])
      invitation.confirm! unless invitation.status == "confirmed"
    end

    Result.new(status: "processed", invitation: invitation, user: user, tier_name: tier["name"], error: nil)
  rescue ActiveRecord::RecordNotUnique
    # Concurrent writer won the race inside find_or_create_by!. Retry once —
    # on the second pass, find_or_create_by! succeeds (row exists), and
    # with_lock's idempotent check resolves the state correctly.
    if retries < 1
      return process(payment, retries: retries + 1)
    end

    @logger.error "[ActbluePaymentProcessor] RecordNotUnique after retry — giving up. receipt=#{payment.receipt_id}"
    Result.new(status: "failed", invitation: nil, user: user, tier_name: nil, error: "RecordNotUnique after retry")
  rescue ActiveRecord::RecordInvalid => e
    # Model-level validation or DB CHECK constraint blocked the write
    # (e.g. seats out of range 1..100, review_reason enum drift). Don't
    # silently drop the payment — return a failed Result so the webhook
    # controller records match_status=failed and the raw row lands in
    # the inbox for admin investigation. ActBlue will eventually stop
    # retrying because we're returning 200 OK with a failed payload,
    # not 5xx.
    @logger.error "[ActbluePaymentProcessor] RecordInvalid: #{e.message} receipt=#{payment.receipt_id}"
    Result.new(status: "failed", invitation: nil, user: nil, tier_name: nil, error: "RecordInvalid: #{e.message.truncate(200)}")
  end

  private

  def find_user(payment)
    return nil if payment.donor_email.blank?
    User.find_by_any_email(payment.donor_email)
  end

  def create_shadow_user(payment)
    return nil if payment.donor_email.blank?
    ContactDiscoveryService.find_or_discover(
      payment.donor_email,
      name:   payment.donor_name,
      source: "actblue_webhook"
    )
  rescue StandardError => e
    @logger.warn "[ActbluePaymentProcessor] Shadow user creation failed: #{e.class}: #{e.message}"
    nil
  end

  # Builds-or-finds an EventInvitation that represents a payment we can't
  # auto-confirm and flags it for admin review. Writes the receipt onto the
  # invitation so idempotent replay works: a second webhook with the same
  # receipt ID returns the same row with needs_review still set.
  def build_review_invitation(user:, payment:, reason:, tier_name:)
    invitation = EventInvitation.find_or_create_by!(event: @event, user: user) do |inv|
      inv.status     = "awaiting_reply"
      inv.invited_at = Time.current
      inv.seats      = 1
    end

    invitation.with_lock do
      # Idempotent replay — same receipt already recorded against this row.
      # NOTE: this guard does NOT depend on needs_review being still set. If
      # the admin has already adjudicated (confirmed/declined and cleared the
      # flag), a webhook replay with the same receipt must leave the row
      # alone — otherwise we'd re-open a decision the organizer already made.
      return invitation if invitation.actblue_receipt_id == payment.receipt_id

      # Second distinct receipt against an already-flagged review row.
      # First-write-wins on both receipt AND review_reason — we do NOT
      # overwrite the original reason (e.g. a non_member who paid twice
      # should still show reason=non_member, not lose that context).
      # The repeat is logged so there's an audit trail; the organizer
      # sees the same row and still just needs to Confirm.
      if invitation.actblue_receipt_id.present? && invitation.actblue_receipt_id != payment.receipt_id
        @logger.warn "[ActbluePaymentProcessor] Repeat review-path purchase: invitation=#{invitation.id} existing_reason=#{invitation.review_reason} new_receipt=#{payment.receipt_id}"
        return invitation
      end

      invitation.mark_paid!(
        receipt_id:   payment.receipt_id,
        amount_cents: payment.amount_cents,
        tier_name:    tier_name
      )

      # A donor who paid at least the cheapest tier amount clearly meant to
      # buy a ticket — auto-confirm them so they're counted as attendees and
      # reachable via the "ActBlue contributors" email audience. Reason is
      # recorded on the row (powers the "Shadow user" / "Custom amount" pill)
      # but needs_review stays false so these don't clog the organizer's
      # triage queue — there's nothing for the organizer to do.
      #
      # Three guards for NOT auto-confirming:
      #   1. amount below min tier → organizer decides
      #   2. event already at capacity → admin has to make the call on
      #      whether to overbook (same guard the recognized-tier path uses)
      #   3. row already confirmed → idempotent replay; just re-tag reason
      min_cents = min_tier_cents
      above_min = min_cents && payment.amount_cents >= min_cents
      at_capacity = @event.at_capacity? && invitation.status != "confirmed"

      if above_min && !at_capacity
        invitation.confirm! unless invitation.status == "confirmed"
        invitation.tag_reason_without_flag!(reason)
      elsif at_capacity
        invitation.flag_for_review!("at_capacity")
      else
        invitation.flag_for_review!(reason)
      end
    end

    invitation
  end

  # The cheapest tier amount for this event, or nil if no tiers configured.
  def min_tier_cents
    @min_tier_cents ||= Array(@event.ticket_tiers).filter_map { |t| t["amount_cents"].to_i }.min
  end

  # Logs a custom-amount payment when it's >= the smallest tier price.
  # Only fires when tier_for returned nil (i.e. no exact tier match) AND
  # the amount is at least as big as the smallest tier — otherwise it's
  # a tiny donation, not a suspected multi-ticket.
  def log_possible_overpayment(payment)
    return if min_tier_cents.nil? || payment.amount_cents < min_tier_cents
    @logger.warn "[ActbluePaymentProcessor] custom amount ($#{cents_to_dollars(payment.amount_cents)}) >= smallest tier ($#{cents_to_dollars(min_tier_cents)}) — possible overpayment or multi-ticket. event=#{@event.id} receipt=#{payment.receipt_id}"
  end

  def cents_to_dollars(cents)
    format("%.2f", cents.to_i / 100.0)
  end
end
