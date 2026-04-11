require "test_helper"

class EventEmailGenerationServiceTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @service = EventEmailGenerationService.new
    @event = events(:launch_party)
    @verified_user = users(:verified_user)
    @admin_user = users(:admin_user)
  end

  # --- generate! happy path: initial_invite ---

  test "creates run and user_emails for initial_invite" do
    run = @service.generate!(@event, email_type: "initial_invite")

    assert_equal "generating", run.status
    assert_equal "initial_invite", run.email_type
    assert_equal @event.id, run.event_id
    assert_equal "manual", run.triggered_by
    assert_not_nil run.generation_started_at

    emails = run.user_emails
    assert_equal 2, emails.count
    assert_equal 2, run.total_count

    user_ids = emails.pluck(:user_id).sort
    assert_includes user_ids, @verified_user.id
    assert_includes user_ids, @admin_user.id

    emails.each do |email|
      assert_equal "event_initial_invite", email.email_type
      assert_equal "pending", email.status
      assert_not_nil email.event_invitation_id
    end
  end

  # --- raises for past event ---

  test "raises when event_date is in the past" do
    @event.update_column(:event_date, 1.day.ago)

    error = assert_raises(RuntimeError) do
      @service.generate!(@event, email_type: "initial_invite")
    end
    assert_match(/already occurred/, error.message)
  end

  test "allows same-day generation when time_tbd is true" do
    @event.update_columns(event_date: Time.current.beginning_of_day, time_tbd: true)

    # Should not raise — the event day isn't over yet
    assert_nothing_raised do
      @service.generate!(@event, email_type: "initial_invite")
    end
  end

  # --- raises when no invitations exist ---

  test "raises when no invitations exist for the event" do
    empty_event = Event.create!(name: "Empty Event", event_date: 30.days.from_now)

    error = assert_raises(RuntimeError) do
      @service.generate!(empty_event, email_type: "initial_invite")
    end
    assert_match(/No users have been invited/, error.message)
  end

  # --- raises when no eligible users (all already emailed) ---

  test "raises when all invited users already received this email type" do
    # Create a prior run with non-skipped emails for both users
    prior_run = EventEmailRun.create!(
      event: @event,
      email_type: "initial_invite",
      status: "sent",
      total_count: 2,
      triggered_by: "manual",
      generation_started_at: 1.day.ago
    )
    [@verified_user, @admin_user].each do |user|
      invitation = @event.event_invitations.find_by(user: user)
      UserEmail.create!(
        event_email_run: prior_run,
        event_invitation: invitation,
        user: user,
        email_type: "event_initial_invite",
        status: "sent",
        user_context: {},
        post_data: {}
      )
    end

    error = assert_raises(RuntimeError) do
      @service.generate!(@event, email_type: "initial_invite")
    end
    assert_match(/No eligible users/, error.message)
    assert_match(/already received/, error.message)
  end

  # --- respects limit parameter ---

  test "respects limit parameter" do
    run = @service.generate!(@event, email_type: "initial_invite", limit: 1)

    assert_equal 1, run.total_count
    assert_equal 1, run.user_emails.count
  end

  # --- initial_invite excludes users with prior sent email ---

  test "initial_invite excludes users who already have a sent email" do
    prior_run = EventEmailRun.create!(
      event: @event,
      email_type: "initial_invite",
      status: "sent",
      total_count: 1,
      triggered_by: "manual",
      generation_started_at: 1.day.ago
    )
    invitation = @event.event_invitations.find_by(user: @verified_user)
    UserEmail.create!(
      event_email_run: prior_run,
      event_invitation: invitation,
      user: @verified_user,
      email_type: "event_initial_invite",
      status: "sent",
      user_context: {},
      post_data: {}
    )

    run = @service.generate!(@event, email_type: "initial_invite")

    assert_equal 1, run.total_count
    assert_equal [@admin_user.id], run.user_emails.pluck(:user_id)
  end

  # --- initial_invite includes users with unsent prior emails ---

  test "initial_invite includes users with generated-but-unsent emails from prior runs" do
    prior_run = EventEmailRun.create!(
      event: @event,
      email_type: "initial_invite",
      status: "ready_for_review",
      total_count: 1,
      triggered_by: "manual",
      generation_started_at: 1.day.ago
    )
    invitation = @event.event_invitations.find_by(user: @verified_user)
    UserEmail.create!(
      event_email_run: prior_run,
      event_invitation: invitation,
      user: @verified_user,
      email_type: "event_initial_invite",
      status: "generated",
      user_context: {},
      post_data: {}
    )

    run = @service.generate!(@event, email_type: "initial_invite")

    user_ids = run.user_emails.pluck(:user_id)
    assert_includes user_ids, @verified_user.id
    assert_includes user_ids, @admin_user.id
    assert_equal 2, run.total_count
  end

  test "initial_invite includes users with failed emails from prior runs" do
    prior_run = EventEmailRun.create!(
      event: @event,
      email_type: "initial_invite",
      status: "failed",
      total_count: 1,
      triggered_by: "manual",
      generation_started_at: 1.day.ago
    )
    invitation = @event.event_invitations.find_by(user: @verified_user)
    UserEmail.create!(
      event_email_run: prior_run,
      event_invitation: invitation,
      user: @verified_user,
      email_type: "event_initial_invite",
      status: "failed",
      user_context: {},
      post_data: {}
    )

    run = @service.generate!(@event, email_type: "initial_invite")

    user_ids = run.user_emails.pluck(:user_id)
    assert_includes user_ids, @verified_user.id
    assert_equal 2, run.total_count
  end

  # --- initial_invite includes users with only skipped prior emails ---

  test "initial_invite includes users whose prior emails were all skipped" do
    prior_run = EventEmailRun.create!(
      event: @event,
      email_type: "initial_invite",
      status: "sent",
      total_count: 1,
      triggered_by: "manual",
      generation_started_at: 1.day.ago
    )
    invitation = @event.event_invitations.find_by(user: @verified_user)
    UserEmail.create!(
      event_email_run: prior_run,
      event_invitation: invitation,
      user: @verified_user,
      email_type: "event_initial_invite",
      status: "skipped",
      user_context: {},
      post_data: {}
    )

    run = @service.generate!(@event, email_type: "initial_invite")

    user_ids = run.user_emails.pluck(:user_id)
    assert_includes user_ids, @verified_user.id
    assert_includes user_ids, @admin_user.id
    assert_equal 2, run.total_count
  end

  # --- follow_up selects only awaiting_reply ---

  test "follow_up selects only users with awaiting_reply invitations" do
    run = @service.generate!(@event, email_type: "follow_up")

    assert_equal 1, run.total_count
    assert_equal [@verified_user.id], run.user_emails.pluck(:user_id)
  end

  # --- you_should_meet selects only confirmed without prior YSM ---

  test "you_should_meet selects only confirmed users without prior YSM email" do
    run = @service.generate!(@event, email_type: "you_should_meet")

    assert_equal 1, run.total_count
    assert_equal [@admin_user.id], run.user_emails.pluck(:user_id)
  end

  test "you_should_meet includes confirmed users with generated-but-unsent YSM from prior runs" do
    prior_run = EventEmailRun.create!(
      event: @event,
      email_type: "you_should_meet",
      status: "ready_for_review",
      total_count: 1,
      triggered_by: "manual",
      generation_started_at: 1.day.ago
    )
    invitation = @event.event_invitations.find_by(user: @admin_user)
    UserEmail.create!(
      event_email_run: prior_run,
      event_invitation: invitation,
      user: @admin_user,
      email_type: "event_you_should_meet",
      status: "generated",
      user_context: {},
      post_data: {}
    )

    run = @service.generate!(@event, email_type: "you_should_meet")

    assert_equal 1, run.total_count
    assert_equal [@admin_user.id], run.user_emails.pluck(:user_id)
  end

  test "you_should_meet excludes confirmed users who already received a sent YSM" do
    prior_run = EventEmailRun.create!(
      event: @event,
      email_type: "you_should_meet",
      status: "sent",
      total_count: 1,
      triggered_by: "manual",
      generation_started_at: 1.day.ago
    )
    invitation = @event.event_invitations.find_by(user: @admin_user)
    UserEmail.create!(
      event_email_run: prior_run,
      event_invitation: invitation,
      user: @admin_user,
      email_type: "event_you_should_meet",
      status: "sent",
      user_context: {},
      post_data: {}
    )

    error = assert_raises(RuntimeError) do
      @service.generate!(@event, email_type: "you_should_meet")
    end
    assert_match(/No eligible users/, error.message)
  end

  # --- stores special_instructions on run ---

  test "stores special_instructions on the run" do
    instructions = "Mention the keynote speaker by name"
    run = @service.generate!(@event, email_type: "initial_invite", special_instructions: instructions)

    assert_equal instructions, run.special_instructions
  end

  # --- enqueues EventEmailGenerationJob per email ---

  test "enqueues EventEmailGenerationJob for each pending user_email" do
    run = @service.generate!(@event, email_type: "initial_invite")

    emails = run.user_emails
    assert_equal 2, emails.count

    emails.each do |email|
      assert_enqueued_with(job: EventEmailGenerationJob, args: [email.id])
    end
  end

  # --- stores membership_status on user_emails ---

  test "stores membership_status from user membership" do
    run = @service.generate!(@event, email_type: "initial_invite")

    verified_email = run.user_emails.find_by(user: @verified_user)
    admin_email = run.user_emails.find_by(user: @admin_user)

    assert_equal "active", verified_email.membership_status
    assert_equal "active", admin_email.membership_status
  end

  # --- triggered_by is stored on the run ---

  test "stores triggered_by on the run" do
    run = @service.generate!(@event, email_type: "initial_invite", triggered_by: "scheduler")

    assert_equal "scheduler", run.triggered_by
  end

  # --- save_the_date: targets all non-rejected/expired users ---

  test "save_the_date targets all non-rejected/expired users (not just invited)" do
    event = Event.create!(name: "STD Event", event_date: 30.days.from_now)
    # No invitations needed for save_the_date

    run = @service.generate!(event, email_type: "save_the_date")

    # Should include users who are real, not blocked, not rejected/expired,
    # with non-blank emails — regardless of invitation status
    assert run.total_count > 0
    user_ids = run.user_emails.pluck(:user_id)
    assert_includes user_ids, @verified_user.id
    assert_includes user_ids, @admin_user.id

    # UserEmail records should have nil event_invitation_id
    run.user_emails.each do |email|
      assert_nil email.event_invitation_id
      assert_equal "event_save_the_date", email.email_type
    end
  end

  test "save_the_date stores audience on the run" do
    event = Event.create!(name: "STD Event", event_date: 30.days.from_now)
    run = @service.generate!(event, email_type: "save_the_date", audience: "members_only")

    assert_equal "members_only", run.audience
  end

  test "save_the_date with members_only audience only includes active/approved users" do
    event = Event.create!(name: "STD Event", event_date: 30.days.from_now)
    run = @service.generate!(event, email_type: "save_the_date", audience: "members_only")

    user_ids = run.user_emails.pluck(:user_id)
    # verified_user and admin_user have active memberships
    assert_includes user_ids, @verified_user.id
    assert_includes user_ids, @admin_user.id

    # applicant users have applied status — should NOT be included in members_only
    applicant = users(:applicant_user)
    refute_includes user_ids, applicant.id
  end

  test "save_the_date with non_members_only audience only includes draft/applied users" do
    event = Event.create!(name: "STD Event", event_date: 30.days.from_now)
    run = @service.generate!(event, email_type: "save_the_date", audience: "non_members_only")

    user_ids = run.user_emails.pluck(:user_id)
    # active members should NOT be included
    refute_includes user_ids, @verified_user.id
    refute_includes user_ids, @admin_user.id

    # applicant users should be included
    applicant = users(:applicant_user)
    assert_includes user_ids, applicant.id
  end

  test "save_the_date hard-excludes rejected users" do
    event = Event.create!(name: "STD Event", event_date: 30.days.from_now)

    rejected_user = User.create!(email_address: "rejected@example.com", name: "Rejected Person", password: "password123")
    # Skip membership validations (essay length requirements) — just need the status
    m = Membership.new(user: rejected_user, status: "rejected")
    m.save!(validate: false)

    run = @service.generate!(event, email_type: "save_the_date")

    user_ids = run.user_emails.pluck(:user_id)
    refute_includes user_ids, rejected_user.id
  end

  test "save_the_date hard-excludes expired users" do
    event = Event.create!(name: "STD Event", event_date: 30.days.from_now)

    expired_user = User.create!(email_address: "expired@example.com", name: "Expired Person", password: "password123")
    m = Membership.new(user: expired_user, status: "expired")
    m.save!(validate: false)

    run = @service.generate!(event, email_type: "save_the_date")

    user_ids = run.user_emails.pluck(:user_id)
    refute_includes user_ids, expired_user.id
  end

  test "save_the_date hard-excludes blocked users" do
    event = Event.create!(name: "STD Event", event_date: 30.days.from_now)

    blocked = users(:blocked_user)
    # Ensure blocked user has a membership so they'd otherwise qualify
    unless blocked.membership
      m = Membership.new(user: blocked, status: "draft")
      m.save!(validate: false)
    end

    run = @service.generate!(event, email_type: "save_the_date")

    user_ids = run.user_emails.pluck(:user_id)
    refute_includes user_ids, blocked.id
  end

  test "save_the_date hard-excludes bounced email addresses" do
    event = Event.create!(name: "STD Event", event_date: 30.days.from_now)

    EmailEvent.create!(
      email_address: @verified_user.email_address,
      event_type: "bounced",
      resend_email_id: "bounce_test_#{SecureRandom.hex(4)}"
    )

    run = @service.generate!(event, email_type: "save_the_date")

    user_ids = run.user_emails.pluck(:user_id)
    refute_includes user_ids, @verified_user.id
  end

  test "save_the_date excludes already-sent recipients" do
    event = Event.create!(name: "STD Event", event_date: 30.days.from_now)

    # Create a prior sent save_the_date for verified_user
    prior_run = EventEmailRun.create!(
      event: event,
      email_type: "save_the_date",
      status: "sent",
      total_count: 1,
      triggered_by: "manual",
      generation_started_at: 1.day.ago
    )
    UserEmail.create!(
      event_email_run: prior_run,
      user: @verified_user,
      email_type: "event_save_the_date",
      status: "sent",
      user_context: {},
      post_data: {}
    )

    run = @service.generate!(event, email_type: "save_the_date")

    user_ids = run.user_emails.pluck(:user_id)
    refute_includes user_ids, @verified_user.id
    assert_includes user_ids, @admin_user.id
  end

  test "save_the_date does not require event invitations" do
    event = Event.create!(name: "STD No Invites", event_date: 30.days.from_now)
    assert_equal 0, event.event_invitations.count

    # Should NOT raise "No users have been invited"
    run = @service.generate!(event, email_type: "save_the_date")
    assert run.total_count > 0
  end

  # --- save_the_date: use_static pre-tagging ---

  test "save_the_date pre-tags use_static for thin-profile drafts" do
    event = Event.create!(name: "STD Event", event_date: 30.days.from_now)

    draft_user = User.create!(email_address: "draft_thin@example.com", name: "Draft Thin", password: "password123")
    Membership.create!(user: draft_user, status: "draft")

    run = @service.generate!(event, email_type: "save_the_date")

    draft_email = run.user_emails.find_by(user: draft_user)
    assert_not_nil draft_email
    assert_equal true, draft_email.user_context["use_static"]
  end

  test "save_the_date does NOT pre-tag use_static for drafts WITH essay data" do
    event = Event.create!(name: "STD Event", event_date: 30.days.from_now)

    draft_user = User.create!(email_address: "draft_rich@example.com", name: "Draft Rich", password: "password123")
    Membership.create!(user: draft_user, status: "draft", civic_issues: "Housing affordability is my top priority")

    run = @service.generate!(event, email_type: "save_the_date")

    draft_email = run.user_emails.find_by(user: draft_user)
    assert_not_nil draft_email
    assert_empty draft_email.user_context
  end

  test "save_the_date does NOT pre-tag use_static for active members" do
    event = Event.create!(name: "STD Event", event_date: 30.days.from_now)

    run = @service.generate!(event, email_type: "save_the_date")

    member_email = run.user_emails.find_by(user: @verified_user)
    assert_not_nil member_email
    assert_empty member_email.user_context
  end

  # --- save_the_date: excludes press members ---

  test "save_the_date excludes press members" do
    event = Event.create!(name: "STD Event", event_date: 30.days.from_now)

    press_user = User.create!(email_address: "reporter@sfchronicle.com", name: "Reporter", password: "password123", member_of_press: true, press_outlet: "SF Chronicle")
    m = Membership.new(user: press_user, status: "active")
    m.save!(validate: false)

    run = @service.generate!(event, email_type: "save_the_date")

    user_ids = run.user_emails.pluck(:user_id)
    refute_includes user_ids, press_user.id
    assert_includes user_ids, @verified_user.id
  end

  test "save_the_date with members_only audience still excludes press members" do
    event = Event.create!(name: "STD Event", event_date: 30.days.from_now)

    press_member = User.create!(email_address: "editor@kqed.org", name: "Editor", password: "password123", member_of_press: true, press_outlet: "KQED")
    m = Membership.new(user: press_member, status: "approved")
    m.save!(validate: false)

    run = @service.generate!(event, email_type: "save_the_date", audience: "members_only")

    user_ids = run.user_emails.pluck(:user_id)
    refute_includes user_ids, press_member.id
    assert_includes user_ids, @verified_user.id
  end

  test "save_the_date with non_members_only audience still excludes press members" do
    event = Event.create!(name: "STD Event", event_date: 30.days.from_now)

    press_applicant = User.create!(email_address: "journalist@outlet.com", name: "Journalist", password: "password123", member_of_press: true, press_outlet: "The Outlet")
    m = Membership.new(user: press_applicant, status: "applied")
    m.save!(validate: false)

    run = @service.generate!(event, email_type: "save_the_date", audience: "non_members_only")

    user_ids = run.user_emails.pluck(:user_id)
    refute_includes user_ids, press_applicant.id
  end

  test "save_the_date does NOT pre-tag use_static for applied users" do
    event = Event.create!(name: "STD Event", event_date: 30.days.from_now)

    applicant = users(:applicant_user)
    run = @service.generate!(event, email_type: "save_the_date")

    applicant_email = run.user_emails.find_by(user: applicant)
    assert_not_nil applicant_email
    assert_empty applicant_email.user_context
  end

  # --- waitlist_invite: targets all non-rejected/expired users ---

  test "waitlist_invite targets all non-rejected/expired users" do
    event = Event.create!(name: "Waitlist Event", event_date: 30.days.from_now)

    run = @service.generate!(event, email_type: "waitlist_invite")

    user_ids = run.user_emails.pluck(:user_id)
    assert user_ids.any?, "Should have eligible users"

    run.user_emails.each do |email|
      assert_nil email.event_invitation_id
      assert_equal "event_waitlist_invite", email.email_type
      assert_equal({ "use_static" => true }, email.user_context)
    end
  end

  test "waitlist_invite excludes already-sent users" do
    event = Event.create!(name: "Waitlist Event", event_date: 30.days.from_now)

    # First run
    run1 = @service.generate!(event, email_type: "waitlist_invite")
    # Mark all as sent
    run1.user_emails.update_all(status: "sent")

    # Second run should find no one
    assert_raises(RuntimeError, /No eligible users/) do
      @service.generate!(event, email_type: "waitlist_invite")
    end
  end

  test "waitlist_invite always sets use_static context" do
    event = Event.create!(name: "Waitlist Event", event_date: 30.days.from_now)
    run = @service.generate!(event, email_type: "waitlist_invite")

    run.user_emails.each do |email|
      assert_equal true, email.user_context["use_static"]
    end
  end
end
