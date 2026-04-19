require "test_helper"
require "rake"

class EventsBackfillTest < ActiveSupport::TestCase
  setup do
    Rails.application.load_tasks unless Rake::Task.task_defined?("events:backfill_non_member_reviews")
    Rake::Task["events:backfill_non_member_reviews"].reenable

    @event = events(:launch_party)
    @event.update!(
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/test",
      capacity: 888,
      ticket_tiers: [
        { "name" => "Reserved Seat (GA)", "amount_cents" => 10000 },
        { "name" => "Standing Room Only", "amount_cents" => 5000 }
      ]
    )
    @user = users(:verified_user)
  end

  test "auto-confirms non_member rows with a matching tier amount" do
    inv = EventInvitation.find_or_create_by!(event: @event, user: @user) do |r|
      r.status = "awaiting_reply"
    end
    inv.update!(
      needs_review: true,
      review_reason: "non_member",
      payment_status: "paid",
      actblue_receipt_id: "AB-BF-1",
      amount_cents: 10000,
      actblue_tier_name: nil
    )

    assert_difference "AdminAuditEvent.count", 1 do
      quietly { Rake::Task["events:backfill_non_member_reviews"].invoke }
    end

    inv.reload
    assert_equal "confirmed", inv.status
    assert_not inv.needs_review?
    assert_nil inv.review_reason
    assert_equal "Reserved Seat (GA)", inv.actblue_tier_name

    audit = AdminAuditEvent.order(created_at: :desc).first
    assert_equal "event_invitation_confirmed", audit.action
    assert_equal "system_backfill", audit.metadata["source"]
    assert_equal "non_member", audit.metadata["review_reason_before"]
  end

  test "reclassifies non_member with no matching tier to custom_amount" do
    inv = EventInvitation.find_or_create_by!(event: @event, user: @user) do |r|
      r.status = "awaiting_reply"
    end
    inv.update!(
      needs_review: true,
      review_reason: "non_member",
      payment_status: "paid",
      actblue_receipt_id: "AB-BF-2",
      amount_cents: 7500
    )

    quietly { Rake::Task["events:backfill_non_member_reviews"].invoke }

    inv.reload
    assert inv.needs_review?
    assert_equal "custom_amount", inv.review_reason
    assert_equal "awaiting_reply", inv.status
  end

  test "ignores rows with other review reasons" do
    inv = EventInvitation.find_or_create_by!(event: @event, user: @user) do |r|
      r.status = "awaiting_reply"
    end
    inv.update!(
      needs_review: true,
      review_reason: "shadow_user",
      payment_status: "paid",
      amount_cents: 10000
    )

    quietly { Rake::Task["events:backfill_non_member_reviews"].invoke }

    inv.reload
    assert inv.needs_review?
    assert_equal "shadow_user", inv.review_reason
  end

  private

  def quietly
    original_stdout, $stdout = $stdout, StringIO.new
    yield
  ensure
    $stdout = original_stdout
  end
end
