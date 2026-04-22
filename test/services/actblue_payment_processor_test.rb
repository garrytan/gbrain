require "test_helper"

class ActbluePaymentProcessorTest < ActiveSupport::TestCase
  setup do
    @event = events(:launch_party)
    @event.update!(
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/test",
      ticket_tiers: [
        { "name" => "Reserved Seat (GA)", "amount_cents" => 10000 },
        { "name" => "Standing Room Only", "amount_cents" => 5000 }
      ]
    )
    @user = users(:verified_user)
    ensure_active_member(@user)
    @processor = ActbluePaymentProcessor.new(event: @event)
  end

  # ── happy path: member + tier match → find_or_create invitation ─────────

  test "processed: member buys known tier, no existing invitation" do
    EventInvitation.where(event: @event, user: @user).delete_all

    assert_difference "EventInvitation.count", 1 do
      result = @processor.process(parsed(receipt_id: "AB-100", amount_cents: 10000, donor_email: @user.email_address))
      assert_equal "processed", result.status
      assert_equal "Reserved Seat (GA)", result.tier_name
    end

    invitation = EventInvitation.find_by(event: @event, user: @user)
    assert_equal "paid", invitation.payment_status
    assert_equal "confirmed", invitation.status
    assert_equal 10000, invitation.amount_cents
    assert_equal "Reserved Seat (GA)", invitation.actblue_tier_name
    assert_equal "AB-100", invitation.actblue_receipt_id
  end

  test "processed: member with existing invitation gets updated, not duplicated" do
    invitation = event_invitations(:verified_user_launch)

    assert_no_difference "EventInvitation.count" do
      result = @processor.process(parsed(receipt_id: "AB-101", amount_cents: 10000, donor_email: @user.email_address))
      assert_equal "processed", result.status
      assert_equal invitation, result.invitation
    end

    invitation.reload
    assert_equal "paid", invitation.payment_status
    assert_equal "confirmed", invitation.status
  end

  test "processed: member matched via linked email (not primary)" do
    linked_email = "linked.#{SecureRandom.hex(4)}@example.com"
    LinkedEmail.create!(user: @user, email: linked_email, source: "manual", verified_at: Time.current)

    result = @processor.process(parsed(receipt_id: "AB-102", amount_cents: 10000, donor_email: linked_email))
    assert_equal "processed", result.status
    assert_equal @user, result.user
  end

  # ── seats default ────────────────────────────────────────────────────────

  test "happy path: invitation is created with seats=1 by default" do
    EventInvitation.where(event: @event, user: @user).delete_all
    @processor.process(parsed(receipt_id: "AB-seats", amount_cents: 10000, donor_email: @user.email_address))
    inv = EventInvitation.find_by(event: @event, user: @user)
    assert_equal 1, inv.seats
    assert_not inv.needs_review?
  end

  # ── custom_amount: member + tier miss → review invitation ───────────────
  # Below-min custom amounts (e.g. $1 when min tier is $50) stay in
  # awaiting_reply — organizer adjudicates. At-or-above-min custom amounts
  # auto-confirm with the "Custom amount" badge (new behavior).

  test "custom_amount below min tier: stays awaiting_reply for organizer triage" do
    EventInvitation.where(event: @event, user: @user).delete_all

    assert_difference "EventInvitation.count", 1 do
      result = @processor.process(parsed(receipt_id: "AB-103", amount_cents: 100, donor_email: @user.email_address))
      assert_equal "custom_amount", result.status
      assert_equal "Custom", result.tier_name
      assert_not_nil result.invitation
    end

    inv = EventInvitation.find_by(event: @event, user: @user)
    assert inv.needs_review?
    assert_equal "custom_amount", inv.review_reason
    assert_equal "paid", inv.payment_status
    assert_equal "awaiting_reply", inv.status
    assert_equal "Custom", inv.actblue_tier_name
    assert_equal 1, inv.seats
  end

  test "custom_amount at-or-above min tier: auto-confirms, review_reason set but needs_review stays false" do
    EventInvitation.where(event: @event, user: @user).delete_all

    # Min tier is $50 (5000 cents); $75 is a custom amount above min.
    result = @processor.process(parsed(receipt_id: "AB-103b", amount_cents: 7500, donor_email: @user.email_address))
    assert_equal "custom_amount", result.status

    inv = EventInvitation.find_by(event: @event, user: @user)
    assert_equal "confirmed", inv.status, "above-min custom amount should auto-confirm"
    assert_not inv.needs_review?, "auto-confirmed rows should NOT sit in the Needs Review queue"
    assert_equal "custom_amount", inv.review_reason, "reason stays so the 'Custom amount' pill renders on the attendee row"
    assert_equal "paid", inv.payment_status
  end

  test "custom_amount: member with existing invitation gets flagged for review" do
    invitation = event_invitations(:verified_user_launch)

    result = @processor.process(parsed(receipt_id: "AB-104", amount_cents: 100, donor_email: @user.email_address))
    assert_equal "custom_amount", result.status

    invitation.reload
    assert invitation.needs_review?
    assert_equal "custom_amount", invitation.review_reason
    assert_equal "paid", invitation.payment_status
    assert_equal "AB-104", invitation.actblue_receipt_id
  end

  # ── non-member auto-confirm: user exists but not a member ──────────────
  # Non-members who pay a recognized tier auto-confirm as paying guests.
  # The "Non-member" pill in the admin list is derived from
  # user.display_member_status, not invitation state.

  test "non-member with matching tier auto-confirms (no review)" do
    @user.membership&.delete
    @user.reload
    EventInvitation.where(event: @event, user: @user).delete_all

    assert_difference "EventInvitation.count", 1 do
      result = @processor.process(parsed(receipt_id: "AB-105", amount_cents: 10000, donor_email: @user.email_address))
      assert_equal "processed", result.status
      assert_equal @user, result.user
      assert_equal "Reserved Seat (GA)", result.tier_name
    end

    inv = EventInvitation.find_by(event: @event, user: @user)
    assert_not inv.needs_review?
    assert_nil inv.review_reason
    assert_equal "confirmed", inv.status
    assert_equal "paid", inv.payment_status
    assert_equal 10000, inv.amount_cents
  end

  test "non-member with pending (draft) membership auto-confirms" do
    @user.membership.update_column(:status, "draft")
    EventInvitation.where(event: @event, user: @user).delete_all
    result = @processor.process(parsed(receipt_id: "AB-106", amount_cents: 10000, donor_email: @user.email_address))
    assert_equal "processed", result.status
    inv = EventInvitation.find_by(event: @event, user: @user)
    assert_not inv.needs_review?
    assert_equal "confirmed", inv.status
  end

  test "non-member with custom amount below min stays awaiting_reply" do
    @user.membership&.delete
    @user.reload
    EventInvitation.where(event: @event, user: @user).delete_all

    result = @processor.process(parsed(receipt_id: "AB-105b", amount_cents: 100, donor_email: @user.email_address))
    assert_equal "custom_amount", result.status

    inv = EventInvitation.find_by(event: @event, user: @user)
    assert inv.needs_review?
    assert_equal "custom_amount", inv.review_reason
    assert_equal "awaiting_reply", inv.status
  end

  test "non-member custom amount at-or-above min tier: auto-confirms with informational reason (no review flag)" do
    @user.membership&.delete
    @user.reload
    EventInvitation.where(event: @event, user: @user).delete_all

    result = @processor.process(parsed(receipt_id: "AB-105c", amount_cents: 7500, donor_email: @user.email_address))
    assert_equal "custom_amount", result.status

    inv = EventInvitation.find_by(event: @event, user: @user)
    assert_equal "confirmed", inv.status
    assert_not inv.needs_review?, "auto-confirmed rows don't clog the organizer's triage queue"
    assert_equal "custom_amount", inv.review_reason, "reason still drives the attendee row pill"
  end

  # ── unmatched_no_user: unknown email → shadow user + review invitation ──

  test "unmatched_no_user: creates a shadow user AND a review invitation" do
    unknown = "stranger.#{SecureRandom.hex(4)}@example.com"

    assert_difference "User.count", 1 do
      assert_difference "EventInvitation.count", 1 do
        result = @processor.process(parsed(receipt_id: "AB-107", amount_cents: 10000, donor_email: unknown, donor_name: "Stranger Danger"))
        assert_equal "unmatched_no_user", result.status
        assert_not_nil result.user
        assert_equal "actblue_webhook", result.user.discovered_via
        assert_equal "Stranger Danger", result.user.name
        assert_not_nil result.invitation
      end
    end

    shadow = User.find_by(email_address: unknown)
    inv = EventInvitation.find_by(event: @event, user: shadow)
    assert_not inv.needs_review?, "auto-confirmed shadows don't need organizer triage"
    assert_equal "shadow_user", inv.review_reason, "reason stays so the 'Shadow user' pill renders"
    assert_equal "paid", inv.payment_status
    assert_equal 10000, inv.amount_cents
    # Paid at the tier price ($100, well above $50 min) → auto-confirms.
    assert_equal "confirmed", inv.status
  end

  test "unmatched_no_user with tiny donation below min tier: stays awaiting_reply" do
    unknown = "stranger.#{SecureRandom.hex(4)}@example.com"

    result = @processor.process(parsed(receipt_id: "AB-107b", amount_cents: 100, donor_email: unknown, donor_name: "Low Roller"))
    assert_equal "unmatched_no_user", result.status

    inv = EventInvitation.find_by(event: @event, user: result.user)
    assert inv.needs_review?
    assert_equal "shadow_user", inv.review_reason
    assert_equal "awaiting_reply", inv.status, "below-min shadow donation waits for organizer decision"
  end

  test "unmatched_no_user: shadow creation failure falls back to inbox-only" do
    ContactDiscoveryService.stubs(:find_or_discover).raises(ActiveRecord::RecordInvalid.new(User.new))

    assert_no_difference "EventInvitation.count" do
      result = @processor.process(parsed(receipt_id: "AB-107b", amount_cents: 10000, donor_email: "broken.#{SecureRandom.hex(4)}@example.com"))
      assert_equal "unmatched_no_user", result.status
      assert_nil result.user
      assert_nil result.invitation
      assert_match(/shadow user creation failed/, result.error)
    end
  end

  test "unmatched_no_user: blank email is handled gracefully" do
    result = @processor.process(parsed(receipt_id: "AB-108", amount_cents: 10000, donor_email: nil))
    assert_equal "unmatched_no_user", result.status
    assert_nil result.user
    assert_nil result.invitation
  end

  test "RecordInvalid from build_review_invitation surfaces as failed Result, not silent success" do
    # Regression for the silent-failure bug: build_review_invitation used
    # to rescue RecordInvalid internally and return nil, but the caller
    # wrapped that nil in a successful-looking Result (status:
    # unmatched_no_user, error: nil). The webhook controller treated it
    # as success and 200'd back to ActBlue with no invitation created.
    # Now the top-level process() rescue turns model/DB violations into
    # a `failed` Result so the webhook row lands in the inbox visibly.
    EventInvitation.where(event: @event, user: @user).delete_all

    # Force a validation failure on flag_for_review! — simulating any
    # future model or DB constraint regression (seats out of range,
    # review_reason enum drift, etc). Use a custom amount to hit the
    # review path where flag_for_review! is called.
    EventInvitation.any_instance.stubs(:flag_for_review!).raises(
      ActiveRecord::RecordInvalid.new(EventInvitation.new)
    )

    result = @processor.process(parsed(receipt_id: "AB-RI", amount_cents: 100, donor_email: @user.email_address))

    assert_equal "failed", result.status, "errors must not disguise themselves as success"
    assert_match(/RecordInvalid/, result.error.to_s)
    assert_nil result.invitation
  end

  # ── idempotency ──────────────────────────────────────────────────────────

  test "idempotent: replaying same receipt returns processed without re-writing" do
    @processor.process(parsed(receipt_id: "AB-109", amount_cents: 10000, donor_email: @user.email_address))
    invitation = EventInvitation.find_by(event: @event, user: @user)
    original_paid_at = invitation.paid_at

    result = @processor.process(parsed(receipt_id: "AB-109", amount_cents: 10000, donor_email: @user.email_address))
    assert_equal "processed", result.status
    assert_equal original_paid_at.to_i, invitation.reload.paid_at.to_i
  end

  test "review-path replay after admin cleared the flag does NOT re-open the decision" do
    # Regression for Greptile P1: when the review path's idempotency guard
    # required `needs_review?` to still be true, a same-receipt webhook
    # replay after admin confirmation would fall through the guard and
    # re-flag the row, undoing the organizer's decision.
    EventInvitation.where(event: @event, user: @user).delete_all

    # First webhook: custom amount creates a flagged review row.
    @processor.process(parsed(receipt_id: "AB-NM", amount_cents: 100, donor_email: @user.email_address))
    inv = EventInvitation.find_by(event: @event, user: @user)
    assert inv.needs_review?

    # Admin adjudicates: confirms + clears the flag.
    inv.confirm!
    inv.clear_review!
    assert_equal "confirmed", inv.reload.status
    assert_not inv.needs_review?

    # Same receipt arrives again (ActBlue retry, webhook replay).
    @processor.process(parsed(receipt_id: "AB-NM", amount_cents: 100, donor_email: @user.email_address))
    inv.reload

    assert_equal "confirmed", inv.status, "admin confirmation must be preserved"
    assert_not inv.needs_review?, "replay must not re-flag a row the admin already cleared"
    assert_nil inv.review_reason
  end

  test "repeat_purchase: second distinct receipt flags for review instead of failing" do
    @processor.process(parsed(receipt_id: "AB-110", amount_cents: 10000, donor_email: @user.email_address))
    inv = EventInvitation.find_by(event: @event, user: @user)
    original_receipt = inv.actblue_receipt_id

    result = @processor.process(parsed(receipt_id: "AB-111", amount_cents: 10000, donor_email: @user.email_address))
    assert_equal "repeat_purchase", result.status
    assert_nil result.error

    inv.reload
    # First receipt still wins as the stored receipt_id (first-write-wins
    # makes concurrent races predictable). The review flag is the signal.
    assert_equal original_receipt, inv.actblue_receipt_id
    assert inv.needs_review?
    assert_equal "repeat_purchase", inv.review_reason
  end

  # ── overpayment soft signal (fires on the custom_amount branch) ─────────

  test "custom amount >= smallest tier logs a soft overpayment warning" do
    # Smallest tier in setup is $50 (5000 cents). Pay $75 — no exact match,
    # goes to custom_amount, AND fires the overpayment log because the
    # amount is above the smallest tier.
    mock_logger = mock("logger")
    mock_logger.stubs(:info)
    mock_logger.expects(:warn).with(regexp_matches(/custom amount.*\$75\.00.*smallest tier.*\$50\.00/))
    processor = ActbluePaymentProcessor.new(event: @event, logger: mock_logger)

    EventInvitation.where(event: @event, user: @user).delete_all
    result = processor.process(parsed(receipt_id: "AB-over", amount_cents: 7500, donor_email: @user.email_address))
    assert_equal "custom_amount", result.status
  end

  test "custom amount below smallest tier does NOT log overpayment warning" do
    mock_logger = mock("logger")
    mock_logger.stubs(:info)
    mock_logger.expects(:warn).never
    processor = ActbluePaymentProcessor.new(event: @event, logger: mock_logger)

    EventInvitation.where(event: @event, user: @user).delete_all
    result = processor.process(parsed(receipt_id: "AB-under", amount_cents: 100, donor_email: @user.email_address))
    assert_equal "custom_amount", result.status
  end

  test "repeat review-path purchase does NOT overwrite original review_reason" do
    # First webhook: custom amount → flagged as custom_amount.
    EventInvitation.where(event: @event, user: @user).delete_all

    @processor.process(parsed(receipt_id: "AB-first", amount_cents: 100, donor_email: @user.email_address))
    inv = EventInvitation.find_by(event: @event, user: @user)
    assert_equal "custom_amount", inv.review_reason

    # Second webhook from the same person — should NOT overwrite the reason.
    @processor.process(parsed(receipt_id: "AB-second", amount_cents: 100, donor_email: @user.email_address))
    inv.reload
    assert_equal "custom_amount", inv.review_reason, "review_reason should not be overwritten on repeat"
    assert_equal "AB-first", inv.actblue_receipt_id, "first receipt still wins"
    assert inv.needs_review?
  end

  # ── capacity bypass guard ────────────────────────────────────────────────

  test "at_capacity: event at capacity records payment, flags for review, does NOT confirm" do
    # Fill the event to capacity by confirming an existing (non-target) invitation.
    other_invitation = event_invitations(:admin_user_launch)
    other_invitation.update_columns(status: "confirmed", confirmed_at: Time.current, seats: 1)
    @event.update!(capacity: 1)
    assert @event.reload.at_capacity?

    # Target user has no invitation yet — processor will find_or_create one.
    EventInvitation.where(event: @event, user: @user).delete_all

    result = @processor.process(parsed(receipt_id: "AB-CAP", amount_cents: 10000, donor_email: @user.email_address))

    assert_equal "at_capacity", result.status
    assert_match "at capacity", result.error.downcase

    invitation = EventInvitation.find_by(event: @event, user: @user)
    # Money recorded, status awaiting_reply, needs_review set.
    assert_equal "paid", invitation.payment_status
    assert_equal "awaiting_reply", invitation.status
    assert_nil invitation.confirmed_at
    assert invitation.needs_review?
    assert_equal "at_capacity", invitation.review_reason
  end

  # ── RecordNotUnique race handling ────────────────────────────────────────

  test "retries once on RecordNotUnique from find_or_create_by race" do
    EventInvitation.where(event: @event, user: @user).delete_all

    # Simulate a race: the first find_or_create_by! call raises
    # RecordNotUnique (another writer just created the row). On retry,
    # the row exists and the second call succeeds cleanly.
    call_count = 0
    EventInvitation.class_eval do
      singleton_class.send(:alias_method, :original_foc_bang, :find_or_create_by!)
    end
    EventInvitation.define_singleton_method(:find_or_create_by!) do |*args, **kwargs, &block|
      call_count += 1
      if call_count == 1
        # Actually create the row first (as if the other writer did), then raise.
        real = original_foc_bang(*args, **kwargs, &block)
        raise ActiveRecord::RecordNotUnique.new("simulated find_or_create_by race, row #{real.id} already exists")
      end
      original_foc_bang(*args, **kwargs, &block)
    end

    result = @processor.process(parsed(receipt_id: "AB-113", amount_cents: 10000, donor_email: @user.email_address))
    assert_equal "processed", result.status
    assert_equal 2, call_count
    assert_equal "paid", result.invitation.payment_status
  ensure
    EventInvitation.singleton_class.send(:remove_method, :find_or_create_by!) rescue nil
    EventInvitation.singleton_class.send(:alias_method, :find_or_create_by!, :original_foc_bang) rescue nil
  end

  test "gives up with failed status after persistent RecordNotUnique across retries" do
    EventInvitation.stubs(:find_or_create_by!).raises(ActiveRecord::RecordNotUnique)

    result = @processor.process(parsed(receipt_id: "AB-114", amount_cents: 10000, donor_email: @user.email_address))
    assert_equal "failed", result.status
    assert_match "RecordNotUnique after retry", result.error
    assert_nil result.invitation
  end

  # ── helpers ──────────────────────────────────────────────────────────────

  private

  def parsed(receipt_id:, amount_cents:, donor_email:, donor_name: "Test Donor")
    ActbluePaymentProcessor::ParsedPayment.new(
      receipt_id: receipt_id,
      amount_cents: amount_cents,
      donor_email: donor_email,
      donor_name: donor_name
    )
  end

  # Raw SQL insert to dodge Membership application-length validators.
  def ensure_active_member(user)
    return unless user
    if user.membership
      user.membership.update_column(:status, "active") unless user.membership.status == "active"
    else
      now = Time.current
      ActiveRecord::Base.connection.execute(<<~SQL)
        INSERT INTO memberships (user_id, status, created_at, updated_at)
        VALUES (#{user.id}, 'active', '#{now.to_fs(:db)}', '#{now.to_fs(:db)}')
      SQL
      user.reload
    end
  end
end
