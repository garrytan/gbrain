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

  # ── custom_amount: member + tier miss → no writes ───────────────────────

  test "custom_amount: member pays an unknown amount; no invitation writes" do
    EventInvitation.where(event: @event, user: @user).delete_all

    assert_no_difference "EventInvitation.count" do
      result = @processor.process(parsed(receipt_id: "AB-103", amount_cents: 100, donor_email: @user.email_address))
      assert_equal "custom_amount", result.status
      assert_equal "Custom", result.tier_name
      assert_nil result.invitation
    end
  end

  test "custom_amount: member with existing invitation; invitation is NOT touched" do
    invitation = event_invitations(:verified_user_launch)

    result = @processor.process(parsed(receipt_id: "AB-104", amount_cents: 100, donor_email: @user.email_address))
    assert_equal "custom_amount", result.status

    invitation.reload
    assert_equal "unpaid", invitation.payment_status
    assert_nil invitation.actblue_receipt_id
  end

  # ── unmatched_non_member: user exists but not a member ──────────────────

  test "unmatched_non_member: user exists but has no membership" do
    @user.membership&.delete
    @user.reload

    result = @processor.process(parsed(receipt_id: "AB-105", amount_cents: 10000, donor_email: @user.email_address))
    assert_equal "unmatched_non_member", result.status
    assert_equal @user, result.user
    assert_nil result.invitation

    # No invitation was touched
    assert_equal "unpaid", event_invitations(:verified_user_launch).reload.payment_status
  end

  test "unmatched_non_member: user has a pending (draft) membership" do
    @user.membership.update_column(:status, "draft")
    result = @processor.process(parsed(receipt_id: "AB-106", amount_cents: 10000, donor_email: @user.email_address))
    assert_equal "unmatched_non_member", result.status
  end

  # ── unmatched_no_user: unknown email → shadow user created ──────────────

  test "unmatched_no_user: creates a shadow user via ContactDiscoveryService" do
    unknown = "stranger.#{SecureRandom.hex(4)}@example.com"

    assert_difference "User.count", 1 do
      result = @processor.process(parsed(receipt_id: "AB-107", amount_cents: 10000, donor_email: unknown, donor_name: "Stranger Danger"))
      assert_equal "unmatched_no_user", result.status
      assert_not_nil result.user
      assert_equal "actblue_webhook", result.user.discovered_via
      assert_equal "Stranger Danger", result.user.name
    end
  end

  test "unmatched_no_user: blank email is handled gracefully" do
    result = @processor.process(parsed(receipt_id: "AB-108", amount_cents: 10000, donor_email: nil))
    assert_equal "unmatched_no_user", result.status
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

  test "rejects a second distinct receipt against a paid invitation" do
    @processor.process(parsed(receipt_id: "AB-110", amount_cents: 10000, donor_email: @user.email_address))
    result = @processor.process(parsed(receipt_id: "AB-111", amount_cents: 10000, donor_email: @user.email_address))
    assert_equal "failed", result.status
    assert_match "different receipt", result.error
  end

  # ── capacity bypass guard ────────────────────────────────────────────────

  test "at_capacity: event at capacity records payment but does NOT confirm invitation" do
    # Fill the event to capacity by confirming an existing (non-target) invitation.
    other_invitation = event_invitations(:admin_user_launch)
    other_invitation.update_columns(status: "confirmed", confirmed_at: Time.current)
    @event.update!(capacity: 1)
    assert @event.reload.at_capacity?

    # Target user has no invitation yet — processor will find_or_create one.
    EventInvitation.where(event: @event, user: @user).delete_all

    result = @processor.process(parsed(receipt_id: "AB-CAP", amount_cents: 10000, donor_email: @user.email_address))

    assert_equal "at_capacity", result.status
    assert_match "at capacity", result.error.downcase

    invitation = EventInvitation.find_by(event: @event, user: @user)
    # Money was recorded — ActBlue already charged the card — but status stayed
    # awaiting_reply so an admin has to triage (refund or manual override).
    assert_equal "paid", invitation.payment_status
    assert_equal "awaiting_reply", invitation.status
    assert_nil invitation.confirmed_at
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
