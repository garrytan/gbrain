require "test_helper"

class EventEmailContextBuilderTest < ActiveSupport::TestCase
  setup do
    @user = users(:verified_user)
    @event = events(:launch_party)
    @email_type = "event_invitation"

    # Stub UserProfileConcern#build_user_profile to return a predictable hash
    @profile_hash = {
      first_name: @user.first_name,
      full_name: @user.name,
      email: @user.email_address,
      membership_status_context: "No membership record",
      city: "San Francisco",
      state: "California"
    }
    EventEmailContextBuilder.any_instance.stubs(:build_user_profile).with(@user).returns(@profile_hash.dup)
  end

  # ─── Happy path ────────────────────────────────────────────

  test "returns hash with user profile and event context" do
    result = EventEmailContextBuilder.build(@user, @event, @email_type)

    assert_instance_of Hash, result
    # User profile keys
    assert_equal @user.first_name, result[:first_name]
    assert_equal @user.name, result[:full_name]
    assert_equal @user.email_address, result[:email]
    # Event context keys
    assert_equal @event.name, result[:event_name]
    assert_equal @email_type, result[:email_type]
  end

  # ─── Eligibility ───────────────────────────────────────────

  test "returns nil for user with blank email" do
    @user.stubs(:email_address).returns("")

    result = EventEmailContextBuilder.build(@user, @event, @email_type)

    assert_nil result
  end

  test "returns nil for bounced email" do
    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "bounced",
      resend_email_id: "bounce_ctx_test"
    )

    result = EventEmailContextBuilder.build(@user, @event, @email_type)

    assert_nil result
  end

  # ─── Event details ─────────────────────────────────────────

  test "includes event details with formatted date" do
    result = EventEmailContextBuilder.build(@user, @event, @email_type)

    assert_equal "Launch Party", result[:event_name]
    assert_equal @event.location, result[:event_location] if @event.location.present?
    assert_equal @event.description, result[:event_description] if @event.description.present?
    assert_equal @email_type, result[:email_type]

    assert_equal @event.formatted_date, result[:event_date]
  end

  test "formats date without time when event time_tbd is true" do
    @event.update!(
      time_tbd: true,
      event_date: ActiveSupport::TimeZone[Event::TIMEZONE].parse("2026-04-27 00:00")
    )
    result = EventEmailContextBuilder.build(@user, @event, @email_type)
    assert_equal "Monday, April 27, 2026", result[:event_date]
  end

  # ─── RSVP status ───────────────────────────────────────────

  test "includes rsvp_status from invitation" do
    # verified_user_launch fixture has status: awaiting_reply
    result = EventEmailContextBuilder.build(@user, @event, @email_type)

    assert_equal "awaiting_reply", result[:rsvp_status]
  end

  test "includes confirmed rsvp_status for confirmed invitation" do
    admin = users(:admin_user)
    EventEmailContextBuilder.any_instance.stubs(:build_user_profile).with(admin).returns({
      first_name: admin.first_name,
      full_name: admin.name,
      email: admin.email_address
    })

    result = EventEmailContextBuilder.build(admin, @event, @email_type)

    assert_equal "confirmed", result[:rsvp_status]
  end

  test "defaults rsvp_status to not_invited when no invitation exists" do
    # Create a fresh event with no invitations for this user
    event = Event.create!(name: "No Invitation Event")

    result = EventEmailContextBuilder.build(@user, event, @email_type)

    assert_equal "not_invited", result[:rsvp_status]
  end

  # ─── Nil/empty rejection ───────────────────────────────────

  test "rejects nil and empty values from final hash" do
    # Include nil and empty values in the profile stub
    profile_with_blanks = @profile_hash.merge(
      city: nil,
      state: "",
      essays: {},
      memories: []
    )
    EventEmailContextBuilder.any_instance.stubs(:build_user_profile).with(@user).returns(profile_with_blanks)

    result = EventEmailContextBuilder.build(@user, @event, @email_type)

    refute result.key?(:city), "Expected nil :city to be rejected"
    refute result.key?(:state), "Expected empty :state to be rejected"
    refute result.key?(:essays), "Expected empty :essays to be rejected"
    refute result.key?(:memories), "Expected empty :memories to be rejected"
  end

  # ─── Meeting group context (YSM) ──────────────────────────

  test "includes meeting_group_context for you_should_meet type with meeting_group" do
    meeting_group = event_meeting_groups(:housing_builders)

    result = EventEmailContextBuilder.build(@user, @event, "you_should_meet", meeting_group: meeting_group)

    assert_equal "The Housing Builders", result[:meeting_group_name]
    assert_equal "All passionate about housing policy and building more homes", result[:connection_theme]
    assert_instance_of Array, result[:meeting_group_members]
    assert_instance_of Array, result[:talking_points]
    assert_includes result[:talking_points], "What's the biggest obstacle to building housing in your neighborhood?"
  end

  test "omits meeting_group_context for non-YSM types even if group passed" do
    meeting_group = event_meeting_groups(:housing_builders)

    result = EventEmailContextBuilder.build(@user, @event, "event_invitation", meeting_group: meeting_group)

    refute result.key?(:meeting_group_name), "Expected meeting_group_name to be absent for non-YSM type"
    refute result.key?(:connection_theme), "Expected connection_theme to be absent for non-YSM type"
  end

  # ─── is_member and membership_status ──────────────────────

  test "context includes is_member field" do
    result = EventEmailContextBuilder.build(@user, @event, @email_type)

    assert result.key?(:is_member), "Expected :is_member key in context"
    assert_equal @user.member?, result[:is_member]
  end

  test "context includes membership_status field" do
    result = EventEmailContextBuilder.build(@user, @event, @email_type)

    assert result.key?(:membership_status), "Expected :membership_status key in context"
    assert_equal @user.membership&.status, result[:membership_status]
  end

  test "context includes email_type field" do
    result = EventEmailContextBuilder.build(@user, @event, "event_save_the_date")

    assert_equal "event_save_the_date", result[:email_type]
  end

  test "context includes ticketed=false for free event" do
    result = EventEmailContextBuilder.build(@user, @event, @email_type)

    assert_equal false, result[:ticketed]
  end

  test "context includes ticketed=true for actblue event" do
    @event.update!(
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/test-event"
    )
    result = EventEmailContextBuilder.build(@user, @event, @email_type)

    assert_equal true, result[:ticketed]
  end

  test "meeting_group_context includes group name, connection_theme, members, and talking_points" do
    meeting_group = event_meeting_groups(:housing_builders)

    # Use verified_user (not admin_user) so other_members returns admin_user's profile
    result = EventEmailContextBuilder.build(@user, @event, "you_should_meet", meeting_group: meeting_group)

    assert_equal "The Housing Builders", result[:meeting_group_name]
    assert_equal "All passionate about housing policy and building more homes", result[:connection_theme]

    # The housing_builders fixture has admin_user in member_profiles;
    # since we're building for verified_user, admin_user should appear as other member
    members = result[:meeting_group_members]
    assert_equal 1, members.length
    assert_equal "Admin User", members.first[:name]
    assert_equal "Civic leader focused on housing and transit.", members.first[:bio]

    assert_equal 2, result[:talking_points].length
    assert_includes result[:talking_points], "How can we streamline permitting?"
  end
end
