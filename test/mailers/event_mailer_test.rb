require "test_helper"

class EventMailerTest < ActionMailer::TestCase
  setup do
    @invitation = event_invitations(:verified_user_launch)
    @event = @invitation.event
    @user = @invitation.user
  end

  # ─── Confirmation ──────────────────────────────────────

  test "confirmation renders with event details" do
    email = EventMailer.confirmation(@invitation)

    assert_equal ["garry@events.localhost"], email.from
    assert_equal [@user.email_address], email.to
    assert_equal "You're confirmed: #{@event.name}", email.subject
  end

  test "confirmation includes event name and date" do
    email = EventMailer.confirmation(@invitation)
    html_body = email.html_part.body.to_s

    assert_match @event.name, html_body
    # Event dates render in Pacific Time, not UTC. Use the same zone the
    # mailer template uses so this test is stable across Time.zone defaults.
    expected_date = @event.event_date.in_time_zone(Event::TIMEZONE).strftime("%B %d, %Y")
    assert_match expected_date, html_body
    assert_match @user.name.split.first, html_body
  end

  test "confirmation includes location when present" do
    @event.update!(location: "The Pearl, 601 19th St, SF")
    email = EventMailer.confirmation(@invitation)
    html_body = email.html_part.body.to_s
    text_body = email.text_part.body.to_s

    assert_match "The Pearl", html_body
    assert_match "The Pearl", text_body
  end

  test "confirmation does NOT include RSVP button" do
    email = EventMailer.confirmation(@invitation)
    html_body = email.html_part.body.to_s
    text_body = email.text_part.body.to_s

    assert_no_match "RSVP Now", html_body
    assert_no_match %r{/rsvp/}, text_body
  end

  test "confirmation email includes List-Unsubscribe header" do
    email = EventMailer.confirmation(@invitation)
    assert email["List-Unsubscribe"].present?, "Missing List-Unsubscribe header on confirmation"
  end

  test "confirmation uses first name fallback for user without name" do
    @user.update_column(:name, nil)
    email = EventMailer.confirmation(@invitation.reload)
    html_body = email.html_part.body.to_s

    assert_match "Hey there", html_body
  end

  # ─── ai_event_email ──────────────────────────────────

  test "ai_event_email raises on blank body" do
    user_email = UserEmail.create!(
      event_email_run: event_email_runs(:ready_event_run),
      user: users(:verified_user),
      email_type: "event_initial_invite",
      status: "approved",
      generated_subject: "Join us at Launch Party",
      generated_body: nil
    )

    assert_raises(ArgumentError) do
      EventMailer.ai_event_email(user_email).deliver_now
    end
  end

  test "ai_event_email renders initial_invite with RSVP URL in HTML" do
    user_email = UserEmail.create!(
      event_email_run: event_email_runs(:ready_event_run),
      user: users(:verified_user),
      email_type: "event_initial_invite",
      status: "approved",
      generated_subject: "Join us at Launch Party",
      generated_body: "Hi there - come to our event!\n\n-Garry\nFounder, garryslist.org"
    )

    email = EventMailer.ai_event_email(user_email)
    html_body = email.html_part.body.to_s

    assert_match %r{/rsvp/}, html_body
    assert_match "RSVP Now", html_body
    assert_match "come to our event", html_body
  end

  test "ai_event_email renders initial_invite with RSVP URL in text" do
    user_email = UserEmail.create!(
      event_email_run: event_email_runs(:ready_event_run),
      user: users(:verified_user),
      email_type: "event_initial_invite",
      status: "approved",
      generated_subject: "Join us at Launch Party",
      generated_body: "Hi there - come to our event!\n\n-Garry\nFounder, garryslist.org"
    )

    email = EventMailer.ai_event_email(user_email)
    text_body = email.text_part.body.to_s

    assert_match %r{/rsvp/}, text_body
    assert_match "come to our event", text_body
  end

  test "ai_event_email renders follow_up with RSVP URL" do
    user_email = UserEmail.create!(
      event_email_run: event_email_runs(:ready_event_run),
      user: users(:verified_user),
      email_type: "event_follow_up",
      status: "approved",
      generated_subject: "Reminder: Launch Party",
      generated_body: "Just a reminder about our event!\n\n-Garry"
    )

    email = EventMailer.ai_event_email(user_email)
    html_body = email.html_part.body.to_s

    assert_match %r{/rsvp/}, html_body
    assert_match "RSVP Now", html_body
  end

  test "ai_event_email includes List-Unsubscribe for invite" do
    user_email = UserEmail.create!(
      event_email_run: event_email_runs(:ready_event_run),
      user: users(:verified_user),
      email_type: "event_initial_invite",
      status: "approved",
      generated_subject: "Join us at Launch Party",
      generated_body: "Hi there - come to our event!\n\n-Garry"
    )

    email = EventMailer.ai_event_email(user_email)

    assert email["List-Unsubscribe"].present?, "Missing List-Unsubscribe header on ai_event_email invite"
    assert_includes email["List-Unsubscribe"].value, "/unsubscribe/one_click/"
    assert_equal "List-Unsubscribe=One-Click", email["List-Unsubscribe-Post"].value
  end

  test "ai_event_email YSM routes to ai_ysm_email template (no RSVP)" do
    user_email = UserEmail.create!(
      event_email_run: event_email_runs(:ysm_event_run),
      user: users(:admin_user),
      email_type: "event_you_should_meet",
      status: "approved",
      generated_subject: "People to meet at Launch Party",
      generated_body: "Hey Admin - you're going to love meeting these folks.\n\n-Garry\nFounder, garryslist.org"
    )

    email = EventMailer.ai_event_email(user_email)
    html_body = email.html_part.body.to_s

    assert_no_match "RSVP Now", html_body
    assert_no_match %r{/rsvp/}, html_body
  end

  test "ai_event_email YSM does NOT include List-Unsubscribe" do
    user_email = UserEmail.create!(
      event_email_run: event_email_runs(:ysm_event_run),
      user: users(:admin_user),
      email_type: "event_you_should_meet",
      status: "approved",
      generated_subject: "People to meet at Launch Party",
      generated_body: "Hey Admin - you're going to love meeting these folks.\n\n-Garry"
    )

    email = EventMailer.ai_event_email(user_email)

    assert_nil email["List-Unsubscribe"], "ai_event_email YSM should not have List-Unsubscribe"
  end

  test "ai_event_email YSM renders group name and members" do
    user_email = UserEmail.create!(
      event_email_run: event_email_runs(:ysm_event_run),
      user: users(:admin_user),
      email_type: "event_you_should_meet",
      status: "approved",
      generated_subject: "People to meet at Launch Party",
      generated_body: "Hey Admin - you're going to love meeting these folks.\n\n-Garry"
    )

    email = EventMailer.ai_event_email(user_email)
    html_body = email.html_part.body.to_s

    assert_match "The Housing Builders", html_body
    assert_match "passionate about housing policy", html_body
  end

  test "ai_event_email YSM renders talking points" do
    user_email = UserEmail.create!(
      event_email_run: event_email_runs(:ysm_event_run),
      user: users(:admin_user),
      email_type: "event_you_should_meet",
      status: "approved",
      generated_subject: "People to meet at Launch Party",
      generated_body: "Hey Admin - you're going to love meeting these folks.\n\n-Garry"
    )

    email = EventMailer.ai_event_email(user_email)
    html_body = email.html_part.body.to_s

    assert_match "Things to talk about", html_body
    assert_match "biggest obstacle to building housing", html_body
    assert_match "streamline permitting", html_body
  end

  test "ai_event_email sets correct reply-to address" do
    user_email = UserEmail.create!(
      event_email_run: event_email_runs(:ready_event_run),
      user: users(:verified_user),
      email_type: "event_initial_invite",
      status: "approved",
      generated_subject: "Join us at Launch Party",
      generated_body: "Hi there - come to our event!\n\n-Garry"
    )

    email = EventMailer.ai_event_email(user_email)

    # reply_to_address now uses random token (email-{token}@) instead of event-email-{id}@
    assert_equal [user_email.reply_to_address], email.reply_to
  end

  test "ai_event_email renders HTML and text parts" do
    user_email = UserEmail.create!(
      event_email_run: event_email_runs(:ready_event_run),
      user: users(:verified_user),
      email_type: "event_initial_invite",
      status: "approved",
      generated_subject: "Join us at Launch Party",
      generated_body: "Hi there - come to our event!\n\n-Garry"
    )

    email = EventMailer.ai_event_email(user_email)

    assert email.html_part.present?, "Missing HTML part"
    assert email.text_part.present?, "Missing text part"
    assert_match "come to our event", email.html_part.body.to_s
    assert_match "come to our event", email.text_part.body.to_s
  end

  test "ai_event_email sends to correct user with correct subject" do
    user_email = UserEmail.create!(
      event_email_run: event_email_runs(:ready_event_run),
      user: users(:verified_user),
      email_type: "event_initial_invite",
      status: "approved",
      generated_subject: "Join us at Launch Party",
      generated_body: "Hi there - come to our event!\n\n-Garry"
    )

    email = EventMailer.ai_event_email(user_email)

    assert_equal [users(:verified_user).email_address], email.to
    assert_equal "Join us at Launch Party", email.subject
  end

  # ─── Block-based rendering ───────────────────────────

  test "ai_event_email renders via EmailBlockRenderer when blocks are present" do
    run = event_email_runs(:ready_event_run)
    run.update_columns(blocks: [
      { "id" => "a1", "type" => "ai", "instructions" => "ignored at render time" },
      { "id" => "s1", "type" => "text", "style" => "signature", "content" => "-Garry\nFounder, garryslist.org" }
    ])

    user_email = UserEmail.create!(
      event_email_run: run,
      user: users(:verified_user),
      email_type: "event_initial_invite",
      status: "approved",
      generated_subject: "Block builder",
      generated_body: "Personalized body content goes here."
    )

    email = EventMailer.ai_event_email(user_email)
    html_body = email.html_part.body.to_s
    text_body = email.text_part.body.to_s

    first_name = users(:verified_user).first_name
    assert_includes html_body, "Hi #{first_name},"
    assert_includes html_body, "Personalized body content goes here."
    assert_includes html_body, "-Garry"
    assert_includes text_body, "Hi #{first_name},"
    assert_includes text_body, "Personalized body content goes here."
    assert_includes text_body, "-Garry"
    # Block path does NOT render the legacy RSVP button
    assert_no_match "RSVP Now", html_body
  end

  # ─── Ticketed (ActBlue) ──────────────────────────────

  test "ai_event_email ticketed initial_invite renders raw ActBlue link and no RSVP button" do
    @event.update!(
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/lurie-fireside-chat"
    )

    user_email = UserEmail.create!(
      event_email_run: event_email_runs(:ready_event_run),
      user: users(:verified_user),
      email_type: "event_initial_invite",
      status: "approved",
      generated_subject: "Fireside chat with Mayor Lurie",
      generated_body: "Hi there - you should come.\n\n-Garry\nFounder, garryslist.org"
    )

    email = EventMailer.ai_event_email(user_email)
    html_body = email.html_part.body.to_s
    text_body = email.text_part.body.to_s

    assert_match "https://secure.actblue.com/donate/lurie-fireside-chat", html_body
    assert_match "Tickets:", html_body
    assert_no_match "RSVP Now", html_body
    assert_no_match %r{/rsvp/}, html_body

    assert_match "Tickets: https://secure.actblue.com/donate/lurie-fireside-chat", text_body
    assert_no_match %r{/rsvp/}, text_body
  end

  test "ai_event_email ticketed follow_up renders raw ActBlue link and no RSVP button" do
    @event.update!(
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/lurie-fireside-chat"
    )

    user_email = UserEmail.create!(
      event_email_run: event_email_runs(:ready_event_run),
      user: users(:verified_user),
      email_type: "event_follow_up",
      status: "approved",
      generated_subject: "Reminder: fireside chat",
      generated_body: "Quick reminder.\n\n-Garry"
    )

    email = EventMailer.ai_event_email(user_email)
    html_body = email.html_part.body.to_s
    text_body = email.text_part.body.to_s

    assert_match "https://secure.actblue.com/donate/lurie-fireside-chat", html_body
    assert_no_match "RSVP Now", html_body
    assert_no_match %r{/rsvp/}, html_body

    assert_match "Tickets: https://secure.actblue.com/donate/lurie-fireside-chat", text_body
    assert_no_match %r{/rsvp/}, text_body
  end

  test "ai_event_email ticketed initial_invite includes List-Unsubscribe header" do
    @event.update!(
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/lurie-fireside-chat"
    )

    user_email = UserEmail.create!(
      event_email_run: event_email_runs(:ready_event_run),
      user: users(:verified_user),
      email_type: "event_initial_invite",
      status: "approved",
      generated_subject: "Fireside chat with Mayor Lurie",
      generated_body: "Hi there - come join us.\n\n-Garry"
    )

    email = EventMailer.ai_event_email(user_email)

    assert email["List-Unsubscribe"].present?, "Ticketed invite must have List-Unsubscribe header"
    assert_includes email["List-Unsubscribe"].value, "/unsubscribe/one_click/"
    assert_equal "List-Unsubscribe=One-Click", email["List-Unsubscribe-Post"].value
  end

  test "ai_event_email ticketed but blank actblue_form_url falls back to RSVP token" do
    # Bypass model validation to simulate the edge case where an admin marked an
    # event as ticketed but never entered the URL (or update_columns bypassed the
    # presence validation). The mailer must fall back to the signed RSVP token so
    # the recipient never gets an email with zero CTA.
    @event.update_columns(ticketing_mode: "actblue", actblue_form_url: nil)

    user_email = UserEmail.create!(
      event_email_run: event_email_runs(:ready_event_run),
      user: users(:verified_user),
      email_type: "event_initial_invite",
      status: "approved",
      generated_subject: "Fireside chat with Mayor Lurie",
      generated_body: "Hi there - come join us.\n\n-Garry"
    )

    email = EventMailer.ai_event_email(user_email)
    html_body = email.html_part.body.to_s

    assert_match "RSVP Now", html_body, "Should fall back to RSVP button when actblue_form_url is blank"
    assert_match %r{/rsvp/}, html_body
    assert_no_match "Tickets:", html_body
  end

  test "ai_event_email ticketed save_the_date for member renders raw ActBlue link" do
    @event.update!(
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/lurie-fireside-chat"
    )

    std_run = EventEmailRun.create!(
      event: @event,
      email_type: "save_the_date",
      status: "ready_for_review",
      total_count: 1,
      generated_count: 1,
      triggered_by: "manual",
      generation_started_at: 2.hours.ago
    )

    user_email = UserEmail.create!(
      event_email_run: std_run,
      user: users(:verified_user),
      email_type: "event_save_the_date",
      status: "approved",
      generated_subject: "Save the date: Lurie fireside",
      generated_body: "Mark your calendar.\n\n-Garry\nFounder, garryslist.org"
    )

    email = EventMailer.ai_event_email(user_email)
    html_body = email.html_part.body.to_s
    text_body = email.text_part.body.to_s

    assert_match "https://secure.actblue.com/donate/lurie-fireside-chat", html_body
    assert_match "Tickets:", html_body
    assert_no_match "RSVP Now", html_body
    assert_match "Tickets: https://secure.actblue.com/donate/lurie-fireside-chat", text_body
  end

  # ─── Save the Date ──────────────────────────────────

  test "ai_event_email save_the_date for member has no CTA block" do
    std_run = EventEmailRun.create!(
      event: @event,
      email_type: "save_the_date",
      status: "ready_for_review",
      total_count: 1,
      generated_count: 1,
      triggered_by: "manual",
      generation_started_at: 2.hours.ago
    )

    user_email = UserEmail.create!(
      event_email_run: std_run,
      user: users(:verified_user),
      email_type: "event_save_the_date",
      status: "approved",
      generated_subject: "Save the date: Launch Party",
      generated_body: "Hi Verified - exciting event coming up!\n\n-Garry\nFounder, garryslist.org"
    )

    email = EventMailer.ai_event_email(user_email)
    html_body = email.html_part.body.to_s

    # Member: no RSVP button, no CTA block
    assert_no_match "RSVP Now", html_body
    assert_no_match %r{/rsvp/}, html_body
    assert_no_match "Complete Your Application", html_body
    assert_no_match "under review", html_body
    assert_match "exciting event coming up", html_body
  end

  test "ai_event_email save_the_date for draft user has Complete Your Application CTA" do
    draft_user = User.create!(email_address: "draft_test@example.com", name: "Draft Tester", password: "password123")
    Membership.create!(user: draft_user, status: "draft")

    std_run = EventEmailRun.create!(
      event: @event,
      email_type: "save_the_date",
      status: "ready_for_review",
      total_count: 1,
      generated_count: 1,
      triggered_by: "manual",
      generation_started_at: 2.hours.ago
    )

    user_email = UserEmail.create!(
      event_email_run: std_run,
      user: draft_user,
      email_type: "event_save_the_date",
      status: "approved",
      generated_subject: "Save the date: Launch Party",
      generated_body: "Hi Draft - exciting event coming up!\n\n-Garry\nFounder, garryslist.org"
    )

    email = EventMailer.ai_event_email(user_email)
    html_body = email.html_part.body.to_s
    text_body = email.text_part.body.to_s

    assert_match "Complete Your Application", html_body
    assert_match "started but not yet submitted", html_body
    assert_match "Complete your application", text_body
    assert_no_match "RSVP Now", html_body
  end

  test "ai_event_email save_the_date for applied user has under review text" do
    applied_user = users(:applicant_user)

    std_run = EventEmailRun.create!(
      event: @event,
      email_type: "save_the_date",
      status: "ready_for_review",
      total_count: 1,
      generated_count: 1,
      triggered_by: "manual",
      generation_started_at: 2.hours.ago
    )

    user_email = UserEmail.create!(
      event_email_run: std_run,
      user: applied_user,
      email_type: "event_save_the_date",
      status: "approved",
      generated_subject: "Save the date: Launch Party",
      generated_body: "Hi Applicant - great event coming!\n\n-Garry\nFounder, garryslist.org"
    )

    email = EventMailer.ai_event_email(user_email)
    html_body = email.html_part.body.to_s
    text_body = email.text_part.body.to_s

    assert_match "under review", html_body
    assert_match "under review", text_body
    assert_no_match "Complete Your Application", html_body
    assert_no_match "RSVP Now", html_body
  end

  test "ai_event_email save_the_date includes List-Unsubscribe header" do
    std_run = EventEmailRun.create!(
      event: @event,
      email_type: "save_the_date",
      status: "ready_for_review",
      total_count: 1,
      generated_count: 1,
      triggered_by: "manual",
      generation_started_at: 2.hours.ago
    )

    user_email = UserEmail.create!(
      event_email_run: std_run,
      user: users(:verified_user),
      email_type: "event_save_the_date",
      status: "approved",
      generated_subject: "Save the date: Launch Party",
      generated_body: "Hi Verified - exciting event!\n\n-Garry\nFounder, garryslist.org"
    )

    email = EventMailer.ai_event_email(user_email)

    assert email["List-Unsubscribe"].present?, "Save the Date should have List-Unsubscribe header"
    assert_includes email["List-Unsubscribe"].value, "/unsubscribe/one_click/"
  end

  # ─── Waitlist Invite ──────────────────────────────────

  def create_waitlist_invite_email(user:)
    wl_run = EventEmailRun.create!(
      event: @event,
      email_type: "waitlist_invite",
      status: "ready_for_review",
      total_count: 1,
      generated_count: 1,
      triggered_by: "manual",
      generation_started_at: 2.hours.ago
    )

    UserEmail.create!(
      event_email_run: wl_run,
      user: user,
      email_type: "event_waitlist_invite",
      status: "approved",
      generated_subject: "You're on the short list - #{@event.name}",
      generated_body: "Hi #{user.first_name} - special event coming up!\n\n-Garry\nFounder, garryslist.org"
    )
  end

  test "ai_event_email waitlist_invite for member has waitlist button" do
    user_email = create_waitlist_invite_email(user: @user)
    email = EventMailer.ai_event_email(user_email)
    html_body = email.html_part.body.to_s

    assert_match "Add me to the waitlist", html_body
    assert_match %r{/waitlist/}, html_body
    assert_no_match "Complete Your Application", html_body
    assert_no_match "RSVP Now", html_body
  end

  test "ai_event_email waitlist_invite for draft user has Complete Your Application CTA" do
    draft_user = User.create!(email_address: "wl_draft@example.com", name: "Draft WL Tester", password: "password123")
    Membership.create!(user: draft_user, status: "draft")

    user_email = create_waitlist_invite_email(user: draft_user)
    email = EventMailer.ai_event_email(user_email)
    html_body = email.html_part.body.to_s

    assert_match "Complete Your Application", html_body
    assert_no_match "Add me to the waitlist", html_body
    assert_no_match "RSVP Now", html_body
  end

  test "ai_event_email waitlist_invite includes List-Unsubscribe header" do
    user_email = create_waitlist_invite_email(user: @user)
    email = EventMailer.ai_event_email(user_email)

    assert email["List-Unsubscribe"].present?, "Waitlist invite should have List-Unsubscribe header"
  end

  # ─── Static Content ──────────────────────────────────

  def create_static_content_email(user:, subject: "Tickets live", body: "Tickets are live.\nhttps://secure.actblue.com/donate/test\n\n-Garry")
    run = EventEmailRun.create!(
      event: @event,
      email_type: "static_content",
      status: "ready_for_review",
      static_subject: subject,
      static_body: body,
      total_count: 1,
      generated_count: 1,
      triggered_by: "manual",
      generation_started_at: 2.hours.ago
    )

    UserEmail.create!(
      event_email_run: run,
      user: user,
      email_type: "event_static_content",
      status: "approved",
      generated_subject: subject,
      generated_body: body
    )
  end

  test "ai_event_email static_content includes List-Unsubscribe header (CAN-SPAM)" do
    user_email = create_static_content_email(user: @user)
    email = EventMailer.ai_event_email(user_email)

    assert email["List-Unsubscribe"].present?, "Static content must have List-Unsubscribe header for CAN-SPAM compliance"
    assert_includes email["List-Unsubscribe"].value, "/unsubscribe/one_click/"
  end

  test "ai_event_email static_content renders no CTA button" do
    user_email = create_static_content_email(user: @user)
    email = EventMailer.ai_event_email(user_email)
    html_body = email.html_part.body.to_s

    # Admin embeds any call-to-action in the body text itself, so none of the
    # templated CTAs should render.
    assert_no_match "Add me to the waitlist", html_body
    assert_no_match "RSVP Now", html_body
    assert_no_match "Complete Your Application", html_body
    assert_no_match "Get Tickets", html_body
  end

  test "ai_event_email static_content renders the admin-authored body verbatim" do
    user_email = create_static_content_email(
      user: @user,
      subject: "Announce",
      body: "Hello,\n\nAnnouncement text.\n\n-Garry"
    )
    email = EventMailer.ai_event_email(user_email)
    html_body = email.html_part.body.to_s

    assert_equal "Announce", email.subject
    assert_includes html_body, "Announcement text."
  end
end
