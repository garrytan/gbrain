require "test_helper"

class EventMailerTest < ActionMailer::TestCase
  setup do
    @invitation = event_invitations(:verified_user_launch)
    @event = @invitation.event
    @user = @invitation.user
  end

  test "invitation email renders correctly" do
    email = EventMailer.invitation(@invitation)

    assert_emails 1 do
      email.deliver_now
    end

    assert_equal ["garry@garryslist.org"], email.from
    assert_equal [@user.email_address], email.to
    assert_equal "You're invited: #{@event.name}", email.subject
  end

  test "invitation email contains RSVP URL" do
    email = EventMailer.invitation(@invitation)
    html_body = email.html_part.body.to_s
    text_body = email.text_part.body.to_s

    assert_match %r{/rsvp/}, html_body
    assert_match %r{/rsvp/}, text_body
  end

  test "invitation email contains event name" do
    email = EventMailer.invitation(@invitation)
    html_body = email.html_part.body.to_s
    text_body = email.text_part.body.to_s

    assert_match @event.name, html_body
    assert_match @event.name, text_body
  end

  test "invitation email contains event date" do
    email = EventMailer.invitation(@invitation)
    html_body = email.html_part.body.to_s

    assert_match @event.event_date.strftime("%B %d, %Y"), html_body
  end

  test "invitation email contains RSVP button in HTML" do
    email = EventMailer.invitation(@invitation)
    html_body = email.html_part.body.to_s

    assert_match "RSVP Now", html_body
  end

  test "invitation email from address is Garry Tan" do
    email = EventMailer.invitation(@invitation)
    assert_match "Garry Tan", email[:from].to_s
  end
end
