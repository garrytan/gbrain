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
end
