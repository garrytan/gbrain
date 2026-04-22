require "test_helper"

class Admin::EventShowPresenterTicketingTest < ActiveSupport::TestCase
  setup do
    @event = events(:launch_party)
    @event.update!(ticketing_mode: "actblue", actblue_form_url: "https://secure.actblue.com/donate/test")
    @presenter = Admin::EventShowPresenter.new(@event, nil)
  end

  test "paid_count returns zero when no payments" do
    assert_equal 0, @presenter.paid_count
  end

  test "paid_count returns count of paid invitations" do
    inv = event_invitations(:verified_user_launch)
    inv.mark_paid!(receipt_id: "AB-P1", amount_cents: 5000)

    presenter = Admin::EventShowPresenter.new(@event, nil)
    assert_equal 1, presenter.paid_count
  end

  test "total_revenue_cents sums paid amounts" do
    inv1 = event_invitations(:verified_user_launch)
    inv1.mark_paid!(receipt_id: "AB-P2", amount_cents: 5000)

    inv2 = event_invitations(:admin_user_launch)
    inv2.mark_paid!(receipt_id: "AB-P3", amount_cents: 10000)

    presenter = Admin::EventShowPresenter.new(@event, nil)
    assert_equal 15000, presenter.total_revenue_cents
  end

  test "total_revenue formats as dollars" do
    inv = event_invitations(:verified_user_launch)
    inv.mark_paid!(receipt_id: "AB-P4", amount_cents: 7550)

    presenter = Admin::EventShowPresenter.new(@event, nil)
    assert_equal "$75.50", presenter.total_revenue
  end

  # ─── confirmed_count sums seats, not rows ────────────────────────────────

  test "confirmed_count sums seats across confirmed invitations" do
    inv1 = event_invitations(:verified_user_launch)
    inv1.update!(status: "confirmed", confirmed_at: Time.current, seats: 3)
    inv2 = event_invitations(:admin_user_launch)
    inv2.update!(status: "confirmed", confirmed_at: Time.current, seats: 1)

    presenter = Admin::EventShowPresenter.new(@event, nil)
    assert_equal 4, presenter.confirmed_count
  end

  test "confirmed_count ignores needs_review invitations" do
    # Wipe fixture noise so we only measure what this test sets up.
    @event.event_invitations.where.not(id: event_invitations(:verified_user_launch).id).delete_all
    inv = event_invitations(:verified_user_launch)
    inv.update!(status: "awaiting_reply", needs_review: true, review_reason: "non_member", seats: 2)

    presenter = Admin::EventShowPresenter.new(@event, nil)
    assert_equal 0, presenter.confirmed_count
  end

  test "needs_review_count sums seats across flagged invitations" do
    inv1 = event_invitations(:verified_user_launch)
    inv1.update!(status: "awaiting_reply", needs_review: true, review_reason: "shadow_user", seats: 2)
    inv2 = event_invitations(:admin_user_launch)
    inv2.update!(status: "awaiting_reply", needs_review: true, review_reason: "non_member", seats: 1)

    presenter = Admin::EventShowPresenter.new(@event, nil)
    assert_equal 3, presenter.needs_review_count
  end

  test "needs_review_count excludes already-confirmed rows (no double-count with confirmed_count)" do
    # Regression for Greptile P1: a confirmed member's repeat-purchase
    # flags their existing CONFIRMED invitation. needs_review_count must
    # NOT count those — they're already in confirmed_count.
    @event.event_invitations.where.not(id: event_invitations(:verified_user_launch).id).delete_all
    inv = event_invitations(:verified_user_launch)
    inv.update!(status: "confirmed", confirmed_at: Time.current,
                needs_review: true, review_reason: "repeat_purchase", seats: 2)

    presenter = Admin::EventShowPresenter.new(@event, nil)
    assert_equal 2, presenter.confirmed_count
    assert_equal 0, presenter.needs_review_count,
                 "confirmed + needs_review rows must not double-count"
  end

  test "review_invitations returns only flagged rows, ordered oldest first" do
    inv1 = event_invitations(:verified_user_launch)
    inv1.update!(needs_review: true, review_reason: "non_member", created_at: 2.days.ago)
    inv2 = event_invitations(:admin_user_launch)
    inv2.update!(needs_review: true, review_reason: "shadow_user", created_at: 1.day.ago)

    presenter = Admin::EventShowPresenter.new(@event, nil)
    ids = presenter.review_invitations.map(&:id)
    assert_equal [inv1.id, inv2.id], ids
  end

  test "declining a review row frees its seats from both counts" do
    @event.event_invitations.where.not(id: event_invitations(:verified_user_launch).id).delete_all
    inv = event_invitations(:verified_user_launch)
    inv.update!(status: "awaiting_reply", needs_review: true, review_reason: "non_member", seats: 2)

    presenter_before = Admin::EventShowPresenter.new(@event, nil)
    assert_equal 2, presenter_before.needs_review_count
    assert_equal 0, presenter_before.confirmed_count

    inv.decline!
    inv.clear_review!

    presenter_after = Admin::EventShowPresenter.new(@event, nil)
    assert_equal 0, presenter_after.needs_review_count
    assert_equal 0, presenter_after.confirmed_count
  end

  test "not_contacted_count and awaiting_count ignore non-member and shadow review rows" do
    # Regression for the same bug class as not_invited_count:
    # awaiting_reply rows now include shadow_user and non_member review
    # invitations. Those rows have nothing to do with the "member we
    # haven't contacted yet" stat — they shouldn't count in either
    # not_contacted_count or awaiting_count.
    @event.event_invitations.delete_all

    # One member in awaiting_reply, never contacted — should count.
    member = users(:verified_user)
    if member.membership
      member.membership.update_column(:status, "active") unless member.membership.status == "active"
    else
      ActiveRecord::Base.connection.execute(
        "INSERT INTO memberships (user_id, status, created_at, updated_at) VALUES (#{member.id}, 'active', NOW(), NOW())"
      )
      member.reload
    end
    EventInvitation.create!(event: @event, user: member, status: "awaiting_reply")

    # One shadow-user review row — sits in awaiting_reply but should NOT count.
    shadow = User.create!(
      email_address: "awaiting-shadow-#{SecureRandom.hex(3)}@example.com",
      password: SecureRandom.hex(16),
      discovered_via: "actblue_webhook",
      discovered_at: Time.current
    )
    EventInvitation.create!(
      event: @event, user: shadow,
      status: "awaiting_reply", needs_review: true,
      review_reason: "shadow_user", seats: 1
    )

    # One non-member review row — also sits in awaiting_reply, also should NOT count.
    non_member = User.create!(
      email_address: "awaiting-nm-#{SecureRandom.hex(3)}@example.com",
      password: SecureRandom.hex(16)
    )
    EventInvitation.create!(
      event: @event, user: non_member,
      status: "awaiting_reply", needs_review: true,
      review_reason: "non_member", seats: 1
    )

    presenter = Admin::EventShowPresenter.new(@event, nil)
    assert_equal 1, presenter.not_contacted_count,
                 "Not Contacted must count only members, not review rows"
    assert_equal 0, presenter.awaiting_count,
                 "Awaiting Reply count = members awaiting − members not contacted; the single member is also not_contacted, so zero remain waiting"
  end

  test "not_invited_count ignores non-member and shadow invitations" do
    # Regression test for the Greptile finding: before this PR, every
    # event_invitations row belonged to a member, so counting all rows was
    # safe. After this PR, non-member and shadow invitations exist, and
    # counting them in not_invited_count would undercount (or go negative).
    @event.event_invitations.delete_all

    # One confirmed member invitation — this SHOULD reduce not_invited_count.
    member = users(:verified_user)
    if member.membership
      member.membership.update_column(:status, "active") unless member.membership.status == "active"
    else
      ActiveRecord::Base.connection.execute(
        "INSERT INTO memberships (user_id, status, created_at, updated_at) VALUES (#{member.id}, 'active', NOW(), NOW())"
      )
      member.reload
    end
    EventInvitation.create!(event: @event, user: member,
                            status: "confirmed", confirmed_at: Time.current, seats: 1)

    # One shadow-user review invitation — this should NOT count against
    # "members not on the list" because the shadow isn't a member.
    shadow = User.create!(
      email_address: "shadow-notinv-#{SecureRandom.hex(3)}@example.com",
      password: SecureRandom.hex(16),
      discovered_via: "actblue_webhook",
      discovered_at: Time.current
    )
    EventInvitation.create!(event: @event, user: shadow,
                            status: "awaiting_reply", needs_review: true,
                            review_reason: "shadow_user", seats: 1)

    presenter = Admin::EventShowPresenter.new(@event, nil)
    # total_members - 1 (the one member we invited). The shadow does not
    # reduce the count further.
    expected = presenter.total_members - 1
    assert_equal expected, presenter.not_invited_count
    assert presenter.not_invited_count >= 0, "not_invited_count must never go negative"
  end

  test "members list includes confirmed non-members (folded in from guest_attendees)" do
    @non_member = users(:regular_user)
    @non_member.membership&.delete
    @non_member.reload
    EventInvitation.create!(event: @event, user: @non_member, status: "confirmed",
                            confirmed_at: Time.current, seats: 2)

    # Also create a confirmed-member invitation — should appear in the same list.
    member_inv = event_invitations(:verified_user_launch)
    member_inv.update!(status: "confirmed", confirmed_at: Time.current)

    presenter = Admin::EventShowPresenter.new(@event, nil)
    member_ids = presenter.members.map(&:id)
    assert_includes member_ids, @non_member.id, "confirmed non-member should appear in unified attendees list"
    assert_includes member_ids, member_inv.user_id, "confirmed member should still appear"

    # The row for the non-member carries invitation fields via the LEFT JOIN select.
    non_member_row = presenter.members.find { |m| m.id == @non_member.id }
    assert_equal "confirmed", non_member_row.try(:invitation_status)
  end

  test "guest_attendees is now a no-op stub returning an empty array" do
    # Callers that still use guest_attendees get an empty list — the concept
    # is folded into `members`. Kept to avoid breaking external callers.
    assert_equal [], Admin::EventShowPresenter.new(@event, nil).guest_attendees
  end

  test "total_revenue returns $0.00 with no payments" do
    assert_equal "$0.00", @presenter.total_revenue
  end
end
