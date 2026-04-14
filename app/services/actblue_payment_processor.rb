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
  #      create shadow user     ┌──────────────────────┐
  #      unmatched_no_user      │ user is a member?    │
  #                             │ (approved or active) │
  #                             └─┬──────────────────┬─┘
  #                              no                 yes
  #                               │                  │
  #                               ▼                  ▼
  #                    unmatched_non_member   tier_for(amount) ?
  #                    (leave user alone)     ┌────┴────┐
  #                                           nil       hit
  #                                           │          │
  #                                           ▼          ▼
  #                                      custom_amount processed
  #                                      (no writes)   (find_or_create
  #                                                     invitation,
  #                                                     mark paid,
  #                                                     confirm)
  #
  # Happy path is the ONLY path that writes to EventInvitation. Non-members
  # are never auto-upgraded; custom amounts are flagged for admin review.
  # Shadow users are created via ContactDiscoveryService so unknown buyers
  # still have a searchable user profile, but they're still classified as
  # unmatched_no_user so admins can triage.

  Result = Data.define(:status, :invitation, :user, :tier_name, :error)

  # ParsedPayment is the subset of the ActBlue webhook payload that matters
  # to matching. We deliberately do NOT carry refcode — ActBlue's real 2026
  # payload sends it as null on donation forms, and our matching is
  # member-first by email.
  ParsedPayment = Data.define(
    :receipt_id,
    :amount_cents,
    :donor_email,
    :donor_name
  )

  MEMBER_STATUSES = %w[approved active].freeze

  def initialize(event:, logger: Rails.logger)
    @event = event
    @logger = logger
  end

  def process(payment, retries: 0)
    user = find_user(payment)

    unless user
      user = create_shadow_user(payment)
      return Result.new(status: "unmatched_no_user", invitation: nil, user: user, tier_name: nil, error: nil)
    end

    unless member?(user)
      return Result.new(status: "unmatched_non_member", invitation: nil, user: user, tier_name: nil, error: nil)
    end

    tier = @event.tier_for(payment.amount_cents)
    unless tier
      return Result.new(status: "custom_amount", invitation: nil, user: user, tier_name: "Custom", error: nil)
    end

    invitation = EventInvitation.find_or_create_by!(event: @event, user: user) do |inv|
      inv.status       = "awaiting_reply"
      inv.invited_at   = Time.current
    end

    invitation.with_lock do
      # Idempotent replay — we've already recorded this receipt.
      if invitation.actblue_receipt_id == payment.receipt_id
        return Result.new(status: "processed", invitation: invitation, user: user, tier_name: tier["name"], error: nil)
      end

      # Second distinct ActBlue payment against the same invitation. Don't
      # clobber the original — admin must reconcile.
      if invitation.actblue_receipt_id.present?
        @logger.warn "[ActbluePaymentProcessor] Duplicate payment: invitation=#{invitation.id} already has receipt=#{invitation.actblue_receipt_id}"
        return Result.new(status: "failed", invitation: invitation, user: user, tier_name: tier["name"], error: "Invitation already has a different receipt")
      end

      # Capacity guard — don't silently over-confirm a sold-out event.
      # Record the payment (the money is already collected by ActBlue) but
      # leave the invitation in awaiting_reply so the admin has to make a
      # call (refund or manual override). Flagged for review.
      if @event.at_capacity? && invitation.status != "confirmed"
        invitation.mark_paid!(receipt_id: payment.receipt_id, amount_cents: payment.amount_cents, tier_name: tier["name"])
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
    # Concurrent writer won the race inside find_or_create_by!. The other
    # request created the EventInvitation row but we don't yet know whether
    # they've successfully marked it paid. Retry the whole process once —
    # on the second pass, find_or_create_by! succeeds (row exists), and
    # with_lock's idempotent check (invitation.actblue_receipt_id ==
    # payment.receipt_id) resolves the state correctly.
    if retries < 1
      return process(payment, retries: retries + 1)
    end

    @logger.error "[ActbluePaymentProcessor] RecordNotUnique after retry — giving up. receipt=#{payment.receipt_id}"
    Result.new(status: "failed", invitation: nil, user: user, tier_name: nil, error: "RecordNotUnique after retry")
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

  def member?(user)
    user.respond_to?(:membership) && user.membership.present? &&
      MEMBER_STATUSES.include?(user.membership.status)
  end
end
