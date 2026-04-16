require "test_helper"

class EventEmailWriterServiceTest < ActiveSupport::TestCase
  setup do
    @event = events(:launch_party)
    @event.update!(location: "The Pearl, 601 19th St, San Francisco") unless @event.location.present?

    @run = event_email_runs(:generating_event_run)
    @user = users(:verified_user)

    @user_email = UserEmail.create!(
      event_email_run: @run,
      user: @user,
      email_type: "event_initial_invite",
      status: "pending"
    )

    stub_event_email_writer_response(
      subject: "Join us at Launch Party",
      body: "Hi Verified - I'd love to see you at the Launch Party.\n\nCome out to The Pearl on launch night and help us kick this off. Small room, real conversation.\n\n-Garry\nFounder, garryslist.org",
      personal_references: { "essay_references" => ["why_join"], "memory_references" => [] }
    )
  end

  # ─── Happy path ─────────────────────────────────────────

  test "generates email with LLM result" do
    service = EventEmailWriterService.new(@user_email)
    service.generate!

    @user_email.reload
    assert_equal "generated", @user_email.status
    assert_equal "Join us at Launch Party", @user_email.generated_subject
    # NOTE: initial_invite/follow_up bodies have greeting and -Garry stripped
    # by the writer service because the block template renders those. Assert
    # on body content that remains after stripping.
    assert_not_nil @user_email.generated_body
    refute_empty @user_email.generated_body
    assert_not_nil @user_email.generated_at
    assert_not_nil @user_email.input_tokens
    assert_not_nil @user_email.output_tokens
  end

  test "stores user_context snapshot on user_email" do
    service = EventEmailWriterService.new(@user_email)
    service.generate!

    @user_email.reload
    assert_not_nil @user_email.user_context
    assert @user_email.user_context.is_a?(Hash)
    assert_not_nil @user_email.membership_status
  end

  test "stores llm_prompt and llm_response on success" do
    service = EventEmailWriterService.new(@user_email)
    service.generate!

    @user_email.reload
    assert_not_nil @user_email.llm_prompt
    assert_not_nil @user_email.llm_response
    assert_not_nil @user_email.llm_model
    assert_not_nil @user_email.llm_duration_ms
  end

  # ─── Skip path ──────────────────────────────────────────

  test "skips when context is nil" do
    EmailEvent.create!(
      email_address: @user.email_address,
      event_type: "bounced",
      resend_email_id: "test_#{SecureRandom.hex(4)}"
    )

    service = EventEmailWriterService.new(@user_email)
    service.generate!

    @user_email.reload
    assert_equal "skipped", @user_email.status
  end

  # ─── YSM meeting group lookup ───────────────────────────

  test "finds meeting group for YSM emails" do
    admin_user = users(:admin_user)
    ysm_run = event_email_runs(:ysm_event_run)

    ysm_email = UserEmail.create!(
      event_email_run: ysm_run,
      user: admin_user,
      email_type: "event_you_should_meet",
      status: "pending"
    )

    # housing_builders fixture has admin_user in member_profiles
    group = event_meeting_groups(:housing_builders)
    assert group.member_profiles.any? { |p| p["user_id"].to_i == admin_user.id },
      "Precondition: admin_user should be in housing_builders member_profiles"

    captured_context = nil
    EventEmailContextBuilder.stubs(:build).with do |user, event, email_type, meeting_group:|
      captured_context = { user: user, meeting_group: meeting_group }
      true
    end.returns({
      first_name: "Admin",
      full_name: "Admin User",
      email: admin_user.email_address,
      membership_status: "active",
      event_name: "Launch Party",
      event_date: @event.event_date&.strftime("%A, %B %d, %Y at %l:%M %p")&.strip,
      event_location: @event.location,
      rsvp_status: "invited"
    })

    service = EventEmailWriterService.new(ysm_email)
    service.generate!

    assert_not_nil captured_context
    assert_equal admin_user, captured_context[:user]
    assert_equal group, captured_context[:meeting_group]
  end

  test "does not look up meeting group for non-YSM types" do
    captured_meeting_group = :not_called
    EventEmailContextBuilder.stubs(:build).with do |_user, _event, _email_type, meeting_group:|
      captured_meeting_group = meeting_group
      true
    end.returns({
      first_name: "Verified",
      full_name: "Verified User",
      email: @user.email_address,
      membership_status: "active",
      event_name: "Launch Party",
      event_date: @event.event_date&.strftime("%A, %B %d, %Y at %l:%M %p")&.strip,
      event_location: @event.location,
      rsvp_status: "invited"
    })

    service = EventEmailWriterService.new(@user_email)
    service.generate!

    assert_nil captured_meeting_group, "meeting_group should be nil for initial_invite emails"
  end

  # ─── LLM error fallbacks ────────────────────────────────

  test "falls back to static initial_invite on LLM error" do
    context = stub_context_and_error_llm

    service = EventEmailWriterService.new(@user_email)
    service.generate!

    @user_email.reload
    assert_equal "generated", @user_email.status
    assert_equal "You're invited: #{context[:event_name]}", @user_email.generated_subject
    assert_includes @user_email.generated_body, "Hi #{context[:first_name]}"
    assert_includes @user_email.generated_body, context[:event_name]
    assert_includes @user_email.generated_body, "-Garry"
  end

  test "falls back to static follow_up on LLM error" do
    follow_up_run = event_email_runs(:generating_event_run)
    follow_up_run.update!(email_type: "follow_up")

    @user_email.update!(email_type: "event_follow_up")

    context = stub_context_and_error_llm

    service = EventEmailWriterService.new(@user_email)
    service.generate!

    @user_email.reload
    assert_equal "generated", @user_email.status
    assert_equal "Quick reminder: #{context[:event_name]}", @user_email.generated_subject
    assert_includes @user_email.generated_body, "Hi #{context[:first_name]}"
    assert_includes @user_email.generated_body, "coming up"
    assert_includes @user_email.generated_body, "-Garry"
  end

  test "falls back to static you_should_meet on LLM error" do
    ysm_run = event_email_runs(:ysm_event_run)
    admin_user = users(:admin_user)

    ysm_email = UserEmail.create!(
      event_email_run: ysm_run,
      user: admin_user,
      email_type: "event_you_should_meet",
      status: "pending"
    )

    context = stub_context_and_error_llm(
      user: admin_user,
      first_name: "Admin"
    )

    service = EventEmailWriterService.new(ysm_email)
    service.generate!

    ysm_email.reload
    assert_equal "generated", ysm_email.status
    assert_equal "People to meet at #{context[:event_name]}", ysm_email.generated_subject
    assert_includes ysm_email.generated_body, "Hi #{context[:first_name]}"
    assert_includes ysm_email.generated_body, "people I think you'd enjoy meeting"
    assert_includes ysm_email.generated_body, "-Garry"
  end

  test "stores error_message on fallback" do
    stub_context_and_error_llm

    service = EventEmailWriterService.new(@user_email)
    service.generate!

    @user_email.reload
    assert_not_nil @user_email.error_message
    assert_includes @user_email.error_message, "API timeout"
  end

  # ─── Save the Date: use_static path ────────────────────

  test "save_the_date uses static fallback when use_static flag is set" do
    std_run = EventEmailRun.create!(
      event: @event,
      email_type: "save_the_date",
      status: "generating",
      total_count: 1,
      triggered_by: "manual",
      generation_started_at: 1.hour.ago
    )

    std_email = UserEmail.create!(
      event_email_run: std_run,
      user: @user,
      email_type: "event_save_the_date",
      status: "pending",
      user_context: { "use_static" => true }
    )

    # Should NOT call the LLM at all
    EventEmailContextBuilder.expects(:build).never
    EventEmailWriterService.any_instance.expects(:call_email_llm).never

    service = EventEmailWriterService.new(std_email)
    service.generate!

    std_email.reload
    assert_equal "generated", std_email.status
    assert_equal "Save the date: #{@event.name}", std_email.generated_subject
    assert_includes std_email.generated_body, "Hi #{@user.first_name}"
    assert_includes std_email.generated_body, "Please save the date for #{@event.name}"
    assert_includes std_email.generated_body, "-Garry"
    assert_not_nil std_email.metadata["generation_note"] # Stores the reason
    assert_includes std_email.metadata["generation_note"], "Thin profile"
  end

  test "save_the_date AI personalizes when use_static flag is NOT set" do
    std_run = EventEmailRun.create!(
      event: @event,
      email_type: "save_the_date",
      status: "generating",
      total_count: 1,
      triggered_by: "manual",
      generation_started_at: 1.hour.ago
    )

    std_email = UserEmail.create!(
      event_email_run: std_run,
      user: @user,
      email_type: "event_save_the_date",
      status: "pending",
      user_context: {}
    )

    stub_event_email_writer_response(
      subject: "Save the date for Launch Party",
      body: "Hi Verified - exciting event coming up that connects to your housing work.\n\n-Garry\nFounder, garryslist.org"
    )

    service = EventEmailWriterService.new(std_email)
    service.generate!

    std_email.reload
    assert_equal "generated", std_email.status
    assert_equal "Save the date for Launch Party", std_email.generated_subject
    assert_includes std_email.generated_body, "housing work"
  end

  test "save_the_date falls back to static on LLM error" do
    std_run = EventEmailRun.create!(
      event: @event,
      email_type: "save_the_date",
      status: "generating",
      total_count: 1,
      triggered_by: "manual",
      generation_started_at: 1.hour.ago
    )

    std_email = UserEmail.create!(
      event_email_run: std_run,
      user: @user,
      email_type: "event_save_the_date",
      status: "pending",
      user_context: {}
    )

    context = stub_context_and_error_llm
    service = EventEmailWriterService.new(std_email)
    service.generate!

    std_email.reload
    assert_equal "generated", std_email.status
    assert_equal "Save the date: #{context[:event_name]}", std_email.generated_subject
    assert_includes std_email.generated_body, "Hi #{context[:first_name]}"
    assert_includes std_email.generated_body, "save the date"
    assert_includes std_email.generated_body, "-Garry"
  end

  test "save_the_date static fallback handles nil event_date" do
    @event.update_column(:event_date, nil)

    std_run = EventEmailRun.create!(
      event: @event,
      email_type: "save_the_date",
      status: "generating",
      total_count: 1,
      triggered_by: "manual",
      generation_started_at: 1.hour.ago
    )

    std_email = UserEmail.create!(
      event_email_run: std_run,
      user: @user,
      email_type: "event_save_the_date",
      status: "pending",
      user_context: { "use_static" => true }
    )

    service = EventEmailWriterService.new(std_email)
    service.generate!

    std_email.reload
    assert_equal "generated", std_email.status
    # Should include event name but NOT "on <date>"
    assert_includes std_email.generated_body, "Please save the date for #{@event.name}"
    refute_match(/on \w+day,/, std_email.generated_body)
  end

  test "save_the_date static fallback handles nil location" do
    @event.update_column(:location, nil)

    std_run = EventEmailRun.create!(
      event: @event,
      email_type: "save_the_date",
      status: "generating",
      total_count: 1,
      triggered_by: "manual",
      generation_started_at: 1.hour.ago
    )

    std_email = UserEmail.create!(
      event_email_run: std_run,
      user: @user,
      email_type: "event_save_the_date",
      status: "pending",
      user_context: { "use_static" => true }
    )

    service = EventEmailWriterService.new(std_email)
    service.generate!

    std_email.reload
    assert_equal "generated", std_email.status
    refute_includes std_email.generated_body, " in "
  end

  private

  # Stub EventEmailContextBuilder to return a valid context hash,
  # then stub call_email_llm to return an error. Returns the context
  # so tests can assert against the fallback values.
  def stub_context_and_error_llm(user: @user, first_name: "Verified")
    context = {
      first_name: first_name,
      full_name: "#{first_name} User",
      email: (user || @user).email_address,
      membership_status: "active",
      event_name: "Launch Party",
      event_date: @event.event_date&.strftime("%A, %B %d, %Y at %l:%M %p")&.strip,
      event_location: @event.location || "San Francisco",
      rsvp_status: "invited"
    }

    EventEmailContextBuilder.stubs(:build).returns(context)
    EventEmailWriterService.any_instance.stubs(:call_email_llm).returns({ "error" => "API timeout" })

    context
  end

  # ─── Waitlist Invite: static body variants ──────────────

  def create_waitlist_email(membership_status:)
    wl_run = EventEmailRun.create!(
      event: @event,
      email_type: "waitlist_invite",
      status: "generating",
      total_count: 1,
      generation_started_at: Time.current
    )

    UserEmail.create!(
      event_email_run: wl_run,
      user: @user,
      email_type: "event_waitlist_invite",
      status: "pending",
      membership_status: membership_status,
      user_context: { "use_static" => true }
    )
  end

  test "waitlist_invite generates member hype copy" do
    email = create_waitlist_email(membership_status: "active")

    EventEmailContextBuilder.expects(:build).never
    EventEmailWriterService.any_instance.expects(:call_email_llm).never

    service = EventEmailWriterService.new(email)
    service.generate!

    email.reload
    assert_equal "generated", email.status
    assert_includes email.generated_subject, "Join the Waitlist"
    assert_includes email.generated_body, @event.name
    assert_includes email.generated_body, "waitlist"
    assert_includes email.generated_body, "-Garry"
    # Regression: must not contain the previously-hardcoded literal date.
    refute_includes email.generated_body, "April 27th"
  end

  test "waitlist_invite generates non-member draft copy" do
    email = create_waitlist_email(membership_status: "draft")

    service = EventEmailWriterService.new(email)
    service.generate!

    email.reload
    assert_equal "generated", email.status
    assert_includes email.generated_subject, "Join the Waitlist"
    assert_includes email.generated_body, @event.name
    assert_includes email.generated_body, "-Garry"
    refute_includes email.generated_body, "April 27th"
  end

  test "waitlist_invite body uses the event's formatted date, not a hardcoded string" do
    # Set the event to a date far from April 27 and assert the body reflects it.
    # This is the regression test for the PR #404/472/... pattern of hardcoded strings.
    @event.update!(
      name: "Future Chat",
      event_date: ActiveSupport::TimeZone[Event::TIMEZONE].parse("2027-09-15 00:00"),
      time_tbd: true
    )
    email = create_waitlist_email(membership_status: "active")

    EventEmailWriterService.new(email).generate!
    email.reload

    assert_includes email.generated_body, "Future Chat"
    assert_includes email.generated_body, "September 15, 2027"
    refute_includes email.generated_body, "April 27th"
    refute_includes email.generated_body, "Mayor Daniel Lurie"
  end

  test "waitlist_invite handles approved membership same as active" do
    email = create_waitlist_email(membership_status: "approved")

    service = EventEmailWriterService.new(email)
    service.generate!

    email.reload
    assert_includes email.generated_subject, "Join the Waitlist"
  end

  test "waitlist_invite uses Hi greeting when user has no name" do
    nameless_user = User.create!(email_address: "noname_wl@example.com", password: "password123")
    wl_run = EventEmailRun.create!(
      event: @event, email_type: "waitlist_invite", status: "generating",
      total_count: 1, generation_started_at: Time.current
    )
    email = UserEmail.create!(
      event_email_run: wl_run, user: nameless_user,
      email_type: "event_waitlist_invite", status: "pending",
      membership_status: "none", user_context: { "use_static" => true }
    )

    EventEmailWriterService.new(email).generate!
    email.reload

    assert_match(/\AHi,/, email.generated_body)
    refute_includes email.generated_body, "there,"
  end

  # ─── Static Content ────────────────────────────────────

  def create_static_content_email(subject:, body:, user: nil)
    user ||= @user
    run = EventEmailRun.create!(
      event: @event,
      email_type: "static_content",
      status: "generating",
      static_subject: subject,
      static_body: body,
      total_count: 1,
      generation_started_at: Time.current
    )
    UserEmail.create!(
      event_email_run: run,
      user: user,
      email_type: "event_static_content",
      status: "pending",
      user_context: { "use_static" => true }
    )
  end

  test "static_content interpolates all supported tokens without calling LLM" do
    @event.update!(
      name: "Lurie Fireside",
      location: "The Pearl, SF",
      event_date: ActiveSupport::TimeZone[Event::TIMEZONE].parse("2026-04-27 00:00"),
      time_tbd: true
    )

    EventEmailContextBuilder.expects(:build).never
    EventEmailWriterService.any_instance.expects(:call_email_llm).never

    email = create_static_content_email(
      subject: "Tickets for {{event_name}}",
      body: "{{first_name}}, tickets for {{event_name}} on {{event_date}} at {{event_location}} are live. https://secure.actblue.com/donate/lurie -Garry"
    )

    EventEmailWriterService.new(email).generate!
    email.reload

    assert_equal "generated", email.status
    assert_equal "Tickets for Lurie Fireside", email.generated_subject
    assert_includes email.generated_body, "Verified,"  # first_name from fixture
    assert_includes email.generated_body, "Lurie Fireside"
    assert_includes email.generated_body, "Monday, April 27, 2026"
    assert_includes email.generated_body, "The Pearl, SF"
    assert_includes email.generated_body, "https://secure.actblue.com/donate/lurie"
  end

  test "static_content without any tokens renders verbatim" do
    email = create_static_content_email(
      subject: "Announcement",
      body: "Hello everyone,\n\nNo tokens here.\n\n-Garry"
    )

    EventEmailWriterService.new(email).generate!
    email.reload

    assert_equal "Announcement", email.generated_subject
    assert_equal "Hello everyone,\n\nNo tokens here.\n\n-Garry", email.generated_body
  end

  test "static_content with nameless user substitutes 'Hi' for first_name" do
    # Nameless users would otherwise get the generic "there" upstream fallback.
    # For static content, "there," as a greeting reads as robotic; swap to "Hi,"
    # to match the waitlist invite's greeting pattern.
    nameless_user = User.create!(email_address: "noname_sc@example.com", password: "password123")
    email = create_static_content_email(
      subject: "Announce",
      body: "{{first_name}}, welcome.",
      user: nameless_user
    )

    EventEmailWriterService.new(email).generate!
    email.reload

    assert_equal "Hi, welcome.", email.generated_body
    refute_includes email.generated_body, "there"
  end

  test "static_content preserves unknown tokens unchanged" do
    email = create_static_content_email(
      subject: "Hi",
      body: "Hello {{first_name}}, this {{unknown_token}} stays."
    )

    EventEmailWriterService.new(email).generate!
    email.reload

    assert_includes email.generated_body, "{{unknown_token}}"
    assert_includes email.generated_body, "Verified"
  end

  test "static_content repeated tokens all interpolate" do
    email = create_static_content_email(
      subject: "{{first_name}} and {{first_name}}",
      body: "{{first_name}} {{first_name}} {{first_name}}"
    )

    EventEmailWriterService.new(email).generate!
    email.reload

    assert_equal "Verified and Verified", email.generated_subject
    assert_equal "Verified Verified Verified", email.generated_body
  end

  # ─── Defensive greeting + signoff strip ────────────────

  test "strip_greeting_and_signoff removes greeting for initial_invite" do
    service = EventEmailWriterService.new(@user_email)
    cleaned = service.send(:strip_greeting_and_signoff, "Hi Sam,\n\nReal body content here.")
    assert_equal "Real body content here.", cleaned
  end

  test "strip_greeting_and_signoff removes -Garry footer for initial_invite" do
    service = EventEmailWriterService.new(@user_email)
    cleaned = service.send(
      :strip_greeting_and_signoff,
      "Real body content.\n\n-Garry\nFounder, garryslist.org"
    )
    assert_equal "Real body content.", cleaned
  end

  test "strip_greeting_and_signoff strips both greeting and signoff for follow_up" do
    @user_email.update!(email_type: "event_follow_up")
    @run.update!(email_type: "follow_up")
    service = EventEmailWriterService.new(@user_email.reload)
    cleaned = service.send(
      :strip_greeting_and_signoff,
      "Hi Pat,\n\nMain message.\n\n-Garry\nFounder, garryslist.org"
    )
    assert_equal "Main message.", cleaned
  end

  test "strip_greeting_and_signoff is a no-op for you_should_meet" do
    @user_email.update!(email_type: "event_you_should_meet")
    @run.update!(email_type: "you_should_meet")
    service = EventEmailWriterService.new(@user_email.reload)
    body = "Hi Sam,\n\nGroup intro.\n\n-Garry\nFounder, garryslist.org"
    assert_equal body, service.send(:strip_greeting_and_signoff, body)
  end
end
