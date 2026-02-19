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
end
