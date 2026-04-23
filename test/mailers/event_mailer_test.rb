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
end
