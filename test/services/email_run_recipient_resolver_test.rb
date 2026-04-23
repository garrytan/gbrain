require "test_helper"

class EmailRunRecipientResolverTest < ActiveSupport::TestCase
  test "GenericEmailRun with empty filter returns User.none" do
    run = GenericEmailRun.new(name: "x", audience_filter: {})
    assert_equal 0, EmailRunRecipientResolver.new(run).users.count
  end

  test "GenericEmailRun with member filter returns active members" do
    run = GenericEmailRun.new(name: "x", audience_filter: { "membership_status" => ["member"] })
    relation = EmailRunRecipientResolver.new(run).users
    assert_kind_of ActiveRecord::Relation, relation
    statuses = relation.joins(:membership).pluck("memberships.status").uniq
    assert (statuses - %w[active approved]).empty?, "Got unexpected statuses: #{statuses}"
  end

  test "GenericEmailRun excludes press by default" do
    run = GenericEmailRun.new(name: "x", audience_filter: { "membership_status" => %w[member non_member] })
    relation = EmailRunRecipientResolver.new(run).users
    assert relation.where(member_of_press: true).none?
  end

  test "GenericEmailRun honors exclude_press: false" do
    run = GenericEmailRun.new(
      name: "x",
      audience_filter: { "membership_status" => %w[member non_member], "exclude_press" => false }
    )
    relation = EmailRunRecipientResolver.new(run).users
    assert_kind_of ActiveRecord::Relation, relation
  end

  test "GenericEmailRun without event excludes users with marketing_notifications=false" do
    run = GenericEmailRun.new(
      name: "x",
      event: nil,
      audience_filter: { "membership_status" => %w[member non_member] }
    )
    relation = EmailRunRecipientResolver.new(run).users
    assert relation.where(marketing_notifications: false).none?
  end

  test "GenericEmailRun without event does NOT filter by event_notifications" do
    # A user who opted out of event alerts but still wants announcements
    # should receive non-event generic blasts.
    u = users(:regular_user)
    u.update!(event_notifications: false, marketing_notifications: true)
    run = GenericEmailRun.new(
      name: "x",
      event: nil,
      audience_filter: { "membership_status" => %w[member non_member] }
    )
    relation = EmailRunRecipientResolver.new(run).users
    assert_includes relation.pluck(:id), u.id
  end

  test "GenericEmailRun attached to an event excludes users with event_notifications=false" do
    run = GenericEmailRun.new(
      name: "x",
      event: events(:launch_party),
      audience_filter: { "membership_status" => %w[member non_member] }
    )
    relation = EmailRunRecipientResolver.new(run).users
    assert relation.where(event_notifications: false).none?
  end

  test "GenericEmailRun attached to an event does NOT filter by marketing_notifications" do
    u = users(:regular_user)
    u.update!(marketing_notifications: false, event_notifications: true)
    run = GenericEmailRun.new(
      name: "x",
      event: events(:launch_party),
      audience_filter: { "membership_status" => %w[member non_member] }
    )
    relation = EmailRunRecipientResolver.new(run).users
    assert_includes relation.pluck(:id), u.id
  end

  test "GenericEmailRun returns none when membership_status is empty array" do
    run = GenericEmailRun.new(name: "x", audience_filter: { "membership_status" => [] })
    assert_equal 0, EmailRunRecipientResolver.new(run).users.count
  end

  test "GenericEmailRun member+non_member includes users with no membership row" do
    u = users(:regular_user)
    u.membership&.destroy
    run = GenericEmailRun.new(name: "x", audience_filter: { "membership_status" => %w[member non_member] })
    assert_includes EmailRunRecipientResolver.new(run).users.pluck(:id), u.id
  end

  test "GenericEmailRun non_member alone includes users with no membership row" do
    u = users(:regular_user)
    u.membership&.destroy
    run = GenericEmailRun.new(name: "x", audience_filter: { "membership_status" => ["non_member"] })
    assert_includes EmailRunRecipientResolver.new(run).users.pluck(:id), u.id
  end

  test "GenericEmailRun non_member alone includes applied/draft memberships" do
    u = users(:applicant_user)
    run = GenericEmailRun.new(name: "x", audience_filter: { "membership_status" => ["non_member"] })
    assert_includes EmailRunRecipientResolver.new(run).users.pluck(:id), u.id
  end

  test "GenericEmailRun member alone excludes users with no membership row" do
    u = users(:regular_user)
    u.membership&.destroy
    run = GenericEmailRun.new(name: "x", audience_filter: { "membership_status" => ["member"] })
    assert_not_includes EmailRunRecipientResolver.new(run).users.pluck(:id), u.id
  end

  test "GenericEmailRun excludes rejected/archived/blocked memberships regardless of selector" do
    u = users(:regular_user)
    u.membership&.destroy
    m = Membership.new(user: u, status: "rejected")
    m.save!(validate: false)

    %w[member non_member].each do |key|
      run = GenericEmailRun.new(name: "x", audience_filter: { "membership_status" => [key] })
      assert_not_includes EmailRunRecipientResolver.new(run).users.pluck(:id), u.id, "failed for selector #{key}"
    end

    run_both = GenericEmailRun.new(name: "x", audience_filter: { "membership_status" => %w[member non_member] })
    assert_not_includes EmailRunRecipientResolver.new(run_both).users.pluck(:id), u.id, "failed for member+non_member"
  end

  test "GenericEmailRun with specific_user_ids returns exactly those users" do
    u1 = users(:regular_user)
    u2 = users(:two)
    run = GenericEmailRun.new(
      name: "x",
      audience_filter: { "audience_choice" => "specific_user_ids", "user_ids" => [u1.id, u2.id] }
    )
    ids = EmailRunRecipientResolver.new(run).users.pluck(:id)
    assert_equal [u1.id, u2.id].sort, ids.sort
  end

  test "GenericEmailRun with specific_user_ids still drops blocked users" do
    u = users(:regular_user)
    u.update!(blocked_at: Time.current)
    run = GenericEmailRun.new(
      name: "x",
      audience_filter: { "audience_choice" => "specific_user_ids", "user_ids" => [u.id] }
    )
    assert_equal 0, EmailRunRecipientResolver.new(run).users.count
  end

  test "GenericEmailRun with specific_user_ids still drops users with blank email" do
    u = users(:regular_user)
    u.update_columns(email_address: "", canonical_email: "")
    run = GenericEmailRun.new(
      name: "x",
      audience_filter: { "audience_choice" => "specific_user_ids", "user_ids" => [u.id] }
    )
    assert_equal 0, EmailRunRecipientResolver.new(run).users.count
  end

  test "GenericEmailRun with specific_user_ids still drops bounced addresses" do
    u = users(:regular_user)
    EmailEvent.create!(event_type: "bounced", email_address: u.email_address, user_id: u.id)
    run = GenericEmailRun.new(
      name: "x",
      audience_filter: { "audience_choice" => "specific_user_ids", "user_ids" => [u.id] }
    )
    assert_equal 0, EmailRunRecipientResolver.new(run).users.count
  end

  test "GenericEmailRun with specific_user_ids and empty list returns none" do
    run = GenericEmailRun.new(
      name: "x",
      audience_filter: { "audience_choice" => "specific_user_ids", "user_ids" => [] }
    )
    assert_equal 0, EmailRunRecipientResolver.new(run).users.count
  end

  test "GenericEmailRun with specific_user_ids returns users with no membership row" do
    u = users(:regular_user)
    u.membership&.destroy
    run = GenericEmailRun.new(
      name: "x",
      audience_filter: { "audience_choice" => "specific_user_ids", "user_ids" => [u.id] }
    )
    assert_includes EmailRunRecipientResolver.new(run).users.pluck(:id), u.id
  end

  # ── actblue_contributors audience ────────────────────────────────────────

  test "GenericEmailRun actblue_contributors includes users with confirmed invitations" do
    event = events(:launch_party)
    u = users(:regular_user)
    EventInvitation.create!(event: event, user: u, status: "confirmed",
                            confirmed_at: Time.current, seats: 1)

    run = GenericEmailRun.new(
      name: "x",
      event: event,
      audience_filter: { "audience_choice" => "actblue_contributors", "exclude_press" => true }
    )
    assert_includes EmailRunRecipientResolver.new(run).users.pluck(:id), u.id
  end

  test "GenericEmailRun actblue_contributors excludes awaiting_reply invitations" do
    event = events(:launch_party)
    u = users(:regular_user)
    EventInvitation.create!(event: event, user: u, status: "awaiting_reply", seats: 1)

    run = GenericEmailRun.new(
      name: "x",
      event: event,
      audience_filter: { "audience_choice" => "actblue_contributors" }
    )
    assert_not_includes EmailRunRecipientResolver.new(run).users.pluck(:id), u.id
  end

  test "GenericEmailRun actblue_contributors excludes declined invitations" do
    event = events(:launch_party)
    u = users(:regular_user)
    EventInvitation.create!(event: event, user: u, status: "declined", seats: 1)

    run = GenericEmailRun.new(
      name: "x",
      event: event,
      audience_filter: { "audience_choice" => "actblue_contributors" }
    )
    assert_not_includes EmailRunRecipientResolver.new(run).users.pluck(:id), u.id
  end

  test "GenericEmailRun actblue_contributors includes confirmed non-member (shadow/custom flow)" do
    event = events(:launch_party)
    u = users(:regular_user)
    u.membership&.destroy
    u.reload
    EventInvitation.create!(event: event, user: u, status: "confirmed",
                            needs_review: true, review_reason: "custom_amount",
                            confirmed_at: Time.current, seats: 1)

    run = GenericEmailRun.new(
      name: "x",
      event: event,
      audience_filter: { "audience_choice" => "actblue_contributors" }
    )
    assert_includes EmailRunRecipientResolver.new(run).users.pluck(:id), u.id
  end

  # ── not_rsvped audience ──────────────────────────────────────────────────

  test "GenericEmailRun not_rsvped excludes users with confirmed invitation" do
    event = events(:launch_party)
    confirmed_user = users(:regular_user)
    EventInvitation.create!(event: event, user: confirmed_user, status: "confirmed",
                            confirmed_at: Time.current, seats: 1)

    run = GenericEmailRun.new(
      name: "x",
      event: event,
      audience_filter: { "audience_choice" => "not_rsvped", "exclude_press" => true }
    )
    ids = EmailRunRecipientResolver.new(run).users.pluck(:id)
    assert_not_includes ids, confirmed_user.id, "confirmed attendee must be excluded from not_rsvped audience"
  end

  test "GenericEmailRun not_rsvped includes users with awaiting_reply invitation (they paid below min)" do
    event = events(:launch_party)
    awaiting_user = users(:regular_user)
    EventInvitation.create!(event: event, user: awaiting_user, status: "awaiting_reply", seats: 1)

    run = GenericEmailRun.new(
      name: "x",
      event: event,
      audience_filter: { "audience_choice" => "not_rsvped" }
    )
    # Only "confirmed" is subtracted — awaiting/declined rows don't count as "RSVPed".
    assert_includes EmailRunRecipientResolver.new(run).users.pluck(:id), awaiting_user.id
  end

  test "GenericEmailRun not_rsvped includes members who have no invitation at all" do
    event = events(:launch_party)
    u = users(:regular_user)
    EventInvitation.where(event: event, user: u).delete_all

    run = GenericEmailRun.new(
      name: "x",
      event: event,
      audience_filter: { "audience_choice" => "not_rsvped" }
    )
    assert_includes EmailRunRecipientResolver.new(run).users.pluck(:id), u.id
  end

  test "GenericEmailRun not_rsvped with no event returns none" do
    run = GenericEmailRun.new(
      name: "x",
      audience_filter: { "audience_choice" => "not_rsvped" }
    )
    assert_equal 0, EmailRunRecipientResolver.new(run).users.count
  end

  test "GenericEmailRun actblue_contributors with no event returns none" do
    run = GenericEmailRun.new(
      name: "x",
      audience_filter: { "audience_choice" => "actblue_contributors" }
    )
    # Falls through to membership_scope with no membership_status key → User.none
    assert_equal 0, EmailRunRecipientResolver.new(run).users.count
  end

  test "raises on unknown run type" do
    assert_raises(ArgumentError) do
      EmailRunRecipientResolver.new(Object.new).users
    end
  end

  # ── event-typed GenericEmailRun (save_the_date / waitlist_invite / ...) ──

  test "GenericEmailRun save_the_date includes real users without prior send" do
    event = events(:launch_party)
    u = users(:verified_user)
    run = GenericEmailRun.new(name: "std", event: event, email_type: "save_the_date", audience_filter: {})
    assert_includes EmailRunRecipientResolver.new(run).users.pluck(:id), u.id
  end

  test "GenericEmailRun save_the_date excludes users already sent via prior GenericEmailRun" do
    event = events(:launch_party)
    u = users(:verified_user)
    prior = GenericEmailRun.create!(name: "prev", event: event, email_type: "save_the_date",
                                    status: "sent", audience_filter: {}, total_count: 1)
    UserEmail.create!(generic_email_run: prior, user: u, email_type: "generic",
                      status: "sent", user_context: {}, post_data: {})

    run = GenericEmailRun.new(name: "std", event: event, email_type: "save_the_date", audience_filter: {})
    assert_not_includes EmailRunRecipientResolver.new(run).users.pluck(:id), u.id
  end

  test "GenericEmailRun save_the_date narrows to members when membership_status: [member]" do
    event = events(:launch_party)
    member = users(:verified_user)
    non_member = users(:applicant_user)

    run_member = GenericEmailRun.new(name: "m", event: event, email_type: "save_the_date",
                                     audience_filter: { "membership_status" => ["member"] })
    ids_member = EmailRunRecipientResolver.new(run_member).users.pluck(:id)
    assert_includes ids_member, member.id
    assert_not_includes ids_member, non_member.id

    run_non = GenericEmailRun.new(name: "nm", event: event, email_type: "save_the_date",
                                  audience_filter: { "membership_status" => ["non_member"] })
    ids_non = EmailRunRecipientResolver.new(run_non).users.pluck(:id)
    assert_not_includes ids_non, member.id
    assert_includes ids_non, non_member.id
  end

  test "GenericEmailRun you_should_meet restricts to confirmed invitations" do
    event = events(:launch_party)
    confirmed = users(:verified_user)
    awaiting = users(:admin_user)

    EventInvitation.where(event: event, user: confirmed).update_all(status: "confirmed")
    EventInvitation.where(event: event, user: awaiting).update_all(status: "awaiting_reply")

    run = GenericEmailRun.new(name: "ysm", event: event, email_type: "you_should_meet", audience_filter: {})
    ids = EmailRunRecipientResolver.new(run).users.pluck(:id)
    assert_includes ids, confirmed.id
    assert_not_includes ids, awaiting.id
  end

  test "GenericEmailRun waitlist_invite excludes applied memberships" do
    event = events(:launch_party)
    applied = users(:applicant_user)
    # applicant_user has membership status "applied" via fixtures

    run = GenericEmailRun.new(name: "wl", event: event, email_type: "waitlist_invite", audience_filter: {})
    ids = EmailRunRecipientResolver.new(run).users.pluck(:id)
    assert_not_includes ids, applied.id
  end

  test "GenericEmailRun event_invite_list narrows to members when membership_status: [member]" do
    event = events(:launch_party)
    member = users(:verified_user)
    non_member = users(:applicant_user)
    EventInvitation.find_or_create_by!(event: event, user: non_member) { |i| i.status = "awaiting_reply"; i.seats = 1 }
    EventInvitation.where(event: event, user: member).update_all(status: "awaiting_reply")

    run = GenericEmailRun.new(name: "ml", event: event, email_type: "initial_invite",
                              audience_filter: { "audience_choice" => "event_invite_list", "membership_status" => ["member"] })
    ids = EmailRunRecipientResolver.new(run).users.pluck(:id)
    assert_includes ids, member.id
    assert_not_includes ids, non_member.id
  end
end
