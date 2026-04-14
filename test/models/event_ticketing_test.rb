require "test_helper"

class EventTicketingTest < ActiveSupport::TestCase
  setup do
    @event = events(:launch_party)
  end

  # ─── Event ticketing ───────────────────────────────────

  test "ticketed? returns false for free events" do
    assert_not @event.ticketed?
  end

  test "ticketed? returns true for actblue events" do
    @event.ticketing_mode = "actblue"
    assert @event.ticketed?
  end

  test "validates ticketing_mode inclusion" do
    @event.ticketing_mode = "stripe"
    assert_not @event.valid?
    assert_includes @event.errors[:ticketing_mode], "is not included in the list"
  end

  test "validates actblue_form_url presence when ticketed" do
    @event.ticketing_mode = "actblue"
    @event.actblue_form_url = nil
    assert_not @event.valid?
    assert_includes @event.errors[:actblue_form_url], "can't be blank"
  end

  test "rejects non-HTTPS actblue_form_url" do
    @event.ticketing_mode = "actblue"
    @event.actblue_form_url = "javascript:alert(1)"
    assert_not @event.valid?
    assert_includes @event.errors[:actblue_form_url], "must be an HTTPS URL"
  end

  test "accepts valid HTTPS actblue_form_url" do
    @event.ticketing_mode = "actblue"
    @event.actblue_form_url = "https://secure.actblue.com/donate/test"
    assert @event.valid?
  end

  test "does not require actblue_form_url for free events" do
    @event.ticketing_mode = "free"
    @event.actblue_form_url = nil
    assert @event.valid?
  end

  test "default ticketing_mode is free" do
    event = Event.new(name: "Test Event")
    assert_equal "free", event.ticketing_mode
  end

  # ─── EventInvitation payment ───────────────────────────

  test "paid? returns false by default" do
    invitation = event_invitations(:verified_user_launch)
    assert_not invitation.paid?
  end

  test "mark_paid! sets payment fields" do
    invitation = event_invitations(:verified_user_launch)
    invitation.mark_paid!(receipt_id: "AB-001", amount_cents: 5000, tier_name: "GA")

    assert invitation.paid?
    assert_equal "AB-001", invitation.actblue_receipt_id
    assert_equal 5000, invitation.amount_cents
    assert_equal "GA", invitation.actblue_tier_name
    assert invitation.paid_at.present?
  end

  test "mark_paid! without tier_name" do
    invitation = event_invitations(:verified_user_launch)
    invitation.mark_paid!(receipt_id: "AB-002", amount_cents: 2500)

    assert invitation.paid?
    assert_nil invitation.actblue_tier_name
  end

  test "actblue_receipt_id unique index prevents duplicates" do
    inv1 = event_invitations(:verified_user_launch)
    inv2 = event_invitations(:admin_user_launch)

    inv1.mark_paid!(receipt_id: "AB-DUP", amount_cents: 5000)

    assert_raises(ActiveRecord::RecordNotUnique) do
      inv2.update!(actblue_receipt_id: "AB-DUP")
    end
  end

  test "paid scope returns only paid invitations" do
    event = events(:launch_party)
    inv = event_invitations(:verified_user_launch)
    inv.mark_paid!(receipt_id: "AB-003", amount_cents: 5000)

    assert_includes event.event_invitations.paid, inv
    assert_not_includes event.event_invitations.paid, event_invitations(:admin_user_launch)
  end

  test "validates payment_status inclusion" do
    invitation = event_invitations(:verified_user_launch)
    invitation.payment_status = "pending"
    assert_not invitation.valid?
  end
end
