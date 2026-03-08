require "test_helper"

class EventMailerTest < ActionMailer::TestCase
  setup do
    @invitation = event_invitations(:verified_user_launch)
    @event = @invitation.event
    @user = @invitation.user
  end

  # ─── drip_1 ──────────────────────────────────────────────

  test "drip_1 renders correctly" do
    email = EventMailer.drip_1(@invitation)

    assert_emails 1 do
      email.deliver_now
    end

    assert_equal ["garry@garryslist.org"], email.from
    assert_equal [@user.email_address], email.to
    assert_equal "You're invited: #{@event.name}", email.subject
  end

  test "drip_1 contains RSVP URL" do
    email = EventMailer.drip_1(@invitation)
    html_body = email.html_part.body.to_s
    text_body = email.text_part.body.to_s

    assert_match %r{/rsvp/}, html_body
    assert_match %r{/rsvp/}, text_body
  end

  test "drip_1 contains event name and first name" do
    email = EventMailer.drip_1(@invitation)
    html_body = email.html_part.body.to_s

    assert_match @event.name, html_body
    assert_match @user.name.split.first, html_body
  end

  test "drip_1 contains event date" do
    email = EventMailer.drip_1(@invitation)
    html_body = email.html_part.body.to_s

    assert_match @event.event_date.strftime("%B %d, %Y"), html_body
  end

  test "drip_1 contains RSVP button in HTML" do
    email = EventMailer.drip_1(@invitation)
    html_body = email.html_part.body.to_s

    assert_match "RSVP Now", html_body
  end

  # ─── drip_2 ──────────────────────────────────────────────

  test "drip_2 renders with reminder subject" do
    email = EventMailer.drip_2(@invitation)

    assert_equal "Quick reminder: #{@event.name}", email.subject
    assert_equal [@user.email_address], email.to
  end

  test "drip_2 contains reminder copy" do
    email = EventMailer.drip_2(@invitation)
    html_body = email.html_part.body.to_s

    assert_match "just making sure you saw this", html_body
    assert_match "RSVP Now", html_body
  end

  test "drip_2 contains RSVP URL" do
    email = EventMailer.drip_2(@invitation)
    html_body = email.html_part.body.to_s
    text_body = email.text_part.body.to_s

    assert_match %r{/rsvp/}, html_body
    assert_match %r{/rsvp/}, text_body
  end

  # ─── drip_3 ──────────────────────────────────────────────

  test "drip_3 renders with urgency subject" do
    email = EventMailer.drip_3(@invitation)

    assert_equal "Last chance to RSVP: #{@event.name}", email.subject
    assert_equal [@user.email_address], email.to
  end

  test "drip_3 contains urgency copy" do
    email = EventMailer.drip_3(@invitation)
    html_body = email.html_part.body.to_s

    assert_match "spots are filling up", html_body
    assert_match "RSVP Now", html_body
  end

  test "drip_3 contains RSVP URL" do
    email = EventMailer.drip_3(@invitation)
    html_body = email.html_part.body.to_s
    text_body = email.text_part.body.to_s

    assert_match %r{/rsvp/}, html_body
    assert_match %r{/rsvp/}, text_body
  end

  # ─── RFC 8058 List-Unsubscribe headers ──────────────────

  test "drip emails include List-Unsubscribe header" do
    email = EventMailer.drip_1(@invitation)
    assert email["List-Unsubscribe"].present?, "Missing List-Unsubscribe header"
    assert_includes email["List-Unsubscribe"].value, "/unsubscribe/one_click/"
    assert_equal "List-Unsubscribe=One-Click", email["List-Unsubscribe-Post"].value
  end

  test "confirmation email includes List-Unsubscribe header" do
    email = EventMailer.confirmation(@invitation)
    assert email["List-Unsubscribe"].present?, "Missing List-Unsubscribe header on confirmation"
  end

  test "you_should_meet does NOT include List-Unsubscribe header" do
    ysm_email = event_meeting_emails(:admin_user_ysm_email)
    email = EventMailer.you_should_meet(ysm_email)
    assert_nil email["List-Unsubscribe"], "you_should_meet should not have List-Unsubscribe"
  end

  # ─── Shared behavior ────────────────────────────────────

  test "all drip emails from Garry Tan" do
    %i[drip_1 drip_2 drip_3].each do |method|
      email = EventMailer.public_send(method, @invitation)
      assert_match "Garry Tan", email[:from].to_s, "#{method} should be from Garry Tan"
    end
  end

  test "drip emails use first name fallback for user without name" do
    @user.update_column(:name, nil)
    email = EventMailer.drip_1(@invitation.reload)
    html_body = email.html_part.body.to_s

    assert_match "Hey there", html_body
  end

  # ─── Custom templates ──────────────────────────────────

  test "custom drip_1 renders interpolated content" do
    @event.update!(
      drip_1_subject: "Hey {{first_name}}, join {{event_name}}!",
      drip_1_body: "Hi {{first_name}}, we're hosting {{event_name}} on {{event_date}}."
    )

    email = EventMailer.drip_1(@invitation)
    first_name = @user.name.split.first

    assert_equal "Hey #{first_name}, join #{@event.name}!", email.subject
    html_body = email.html_part.body.to_s
    assert_match "Hi #{first_name}", html_body
    assert_match @event.name, html_body
    assert_match "RSVP Now", html_body
  end

  test "custom drip_2 renders custom template" do
    @event.update!(
      drip_2_subject: "Reminder for {{first_name}}",
      drip_2_body: "Don't forget about {{event_name}}!"
    )

    email = EventMailer.drip_2(@invitation)
    first_name = @user.name.split.first

    assert_equal "Reminder for #{first_name}", email.subject
    html_body = email.html_part.body.to_s
    assert_match @event.name, html_body
    assert_match "RSVP Now", html_body
  end

  test "custom drip uses default when columns are nil" do
    @event.update!(drip_1_subject: nil, drip_1_body: nil)
    email = EventMailer.drip_1(@invitation)

    assert_equal "You're invited: #{@event.name}", email.subject
    html_body = email.html_part.body.to_s
    assert_match "You're invited", html_body
  end

  test "custom drip text part includes RSVP URL" do
    @event.update!(
      drip_1_subject: "Custom subject",
      drip_1_body: "Custom body for {{first_name}}"
    )

    email = EventMailer.drip_1(@invitation)
    text_body = email.text_part.body.to_s

    assert_match %r{/rsvp/}, text_body
    assert_match "Custom body for #{@user.name.split.first}", text_body
  end

  # ─── Confirmation ──────────────────────────────────────

  test "confirmation renders with event details" do
    email = EventMailer.confirmation(@invitation)

    assert_equal ["garry@garryslist.org"], email.from
    assert_equal [@user.email_address], email.to
    assert_equal "You're confirmed: #{@event.name}", email.subject
  end

  test "confirmation includes event name and date" do
    email = EventMailer.confirmation(@invitation)
    html_body = email.html_part.body.to_s

    assert_match @event.name, html_body
    assert_match @event.event_date.strftime("%B %d, %Y"), html_body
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

  test "drip emails still include RSVP button after confirmation refactor" do
    email = EventMailer.drip_1(@invitation)
    html_body = email.html_part.body.to_s
    text_body = email.text_part.body.to_s

    assert_match "RSVP Now", html_body
    assert_match %r{/rsvp/}, text_body
  end

  test "custom confirmation renders interpolated content" do
    @event.update!(
      location: "City Hall, SF",
      confirmation_subject: "See you there, {{first_name}}!",
      confirmation_body: "You're confirmed for {{event_name}} at {{location}} on {{event_date}}."
    )

    email = EventMailer.confirmation(@invitation)
    first_name = @user.name.split.first

    assert_equal "See you there, #{first_name}!", email.subject
    html_body = email.html_part.body.to_s
    assert_match "City Hall, SF", html_body
    assert_match @event.name, html_body
    assert_no_match "RSVP Now", html_body
  end

  test "custom confirmation does not include RSVP button" do
    @event.update!(
      confirmation_subject: "Confirmed!",
      confirmation_body: "You're in for {{event_name}}."
    )

    email = EventMailer.confirmation(@invitation)
    html_body = email.html_part.body.to_s
    text_body = email.text_part.body.to_s

    assert_no_match "RSVP Now", html_body
    assert_no_match %r{/rsvp/}, text_body
  end

  # ─── You Should Meet ──────────────────────────────────

  test "you_should_meet renders with correct recipients" do
    ysm_email = event_meeting_emails(:admin_user_ysm_email)
    email = EventMailer.you_should_meet(ysm_email)

    assert_equal ["garry@garryslist.org"], email.from
    assert_equal [ysm_email.user.email_address], email.to
    assert_equal ysm_email.subject, email.subject
  end

  test "you_should_meet includes event name and group info" do
    ysm_email = event_meeting_emails(:admin_user_ysm_email)
    email = EventMailer.you_should_meet(ysm_email)
    html_body = email.html_part.body.to_s

    assert_match ysm_email.event.name, html_body
    assert_match ysm_email.event_meeting_group.name, html_body
    assert_match "People you should meet", html_body
  end

  test "you_should_meet text part renders" do
    ysm_email = event_meeting_emails(:admin_user_ysm_email)
    email = EventMailer.you_should_meet(ysm_email)
    text_body = email.text_part.body.to_s

    assert_match ysm_email.event.name, text_body
    assert_match ysm_email.event_meeting_group.name, text_body
  end

  test "you_should_meet uses first name fallback" do
    ysm_email = event_meeting_emails(:admin_user_ysm_email)
    ysm_email.user.update_column(:name, nil)
    email = EventMailer.you_should_meet(ysm_email.reload)
    html_body = email.html_part.body.to_s

    assert_match "Hey there", html_body
  end

  test "you_should_meet renders 'coming up soon' when event_date is nil" do
    ysm_email = event_meeting_emails(:admin_user_ysm_email)
    ysm_email.event.update_column(:event_date, nil)
    email = EventMailer.you_should_meet(ysm_email.reload)
    html_body = email.html_part.body.to_s

    assert_match "is coming up soon", html_body
  end

  # ─── {{location}} in drip emails ───────────────────────

  test "location variable works in drip templates" do
    @event.update!(
      location: "City Hall, SF",
      drip_1_subject: "Join us at {{location}}",
      drip_1_body: "Event at {{location}} on {{event_date}}"
    )

    email = EventMailer.drip_1(@invitation)
    assert_equal "Join us at City Hall, SF", email.subject
    html_body = email.html_part.body.to_s
    assert_match "City Hall, SF", html_body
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

    assert_equal ["event-email-#{user_email.id}@#{AppConstants.reply_domain}"], email.reply_to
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
end
