require "test_helper"

class SpamTestEmailRendererTest < ActiveSupport::TestCase
  test "renders digest email from recent sent UserEmail" do
    # sent_email fixture: digest, status: sent, generated_body present
    sent = user_emails(:sent_email)
    assert_equal "digest", sent.email_type
    assert_equal "sent", sent.status

    # Stub the mailer to avoid needing full rendering context
    fake_mail = mock_mail("<html><body>Digest content</body></html>", "Weekly digest")
    DigestMailer.stubs(:digest).with(sent).returns(fake_mail)

    result = SpamTestEmailRenderer.render("digest")

    assert_equal "Weekly digest", result[:subject]
    assert_includes result[:html], "Digest content"
  end

  test "renders event_initial_invite from recent sent UserEmail (via GenericEmailMailer post-consolidation)" do
    user_email = create_sent_event_email("event_initial_invite")

    fake_mail = mock_mail("<html><body>Event invite</body></html>", "You're invited")
    GenericEmailMailer.stubs(:ai_generic_email).with(user_email).returns(fake_mail)

    result = SpamTestEmailRenderer.render("event_initial_invite")

    assert_equal "You're invited", result[:subject]
    assert_includes result[:html], "Event invite"
  end

  test "renders event_follow_up from recent sent UserEmail" do
    user_email = create_sent_event_email("event_follow_up")

    fake_mail = mock_mail("<html><body>Follow up</body></html>", "Quick reminder")
    GenericEmailMailer.stubs(:ai_generic_email).with(user_email).returns(fake_mail)

    result = SpamTestEmailRenderer.render("event_follow_up")

    assert_equal "Quick reminder", result[:subject]
  end

  test "renders event_you_should_meet from recent sent UserEmail" do
    user_email = create_sent_event_email("event_you_should_meet")

    fake_mail = mock_mail("<html><body>YSM content</body></html>", "People to meet")
    GenericEmailMailer.stubs(:ai_generic_email).with(user_email).returns(fake_mail)

    result = SpamTestEmailRenderer.render("event_you_should_meet")

    assert_equal "People to meet", result[:subject]
  end

  test "appends mailreach code before closing body tag" do
    sent = user_emails(:sent_email)
    fake_mail = mock_mail("<html><body>Content</body></html>", "Subject")
    DigestMailer.stubs(:digest).with(sent).returns(fake_mail)

    result = SpamTestEmailRenderer.render("digest", mailreach_code: "MR-TRACK-123")

    assert_includes result[:html], "MR-TRACK-123"
    assert_includes result[:html], '<p style="font-size: 11px; color: #a0a0a0;">MR-TRACK-123</p></body>'
  end

  test "skips mailreach code when nil" do
    sent = user_emails(:sent_email)
    fake_mail = mock_mail("<html><body>Content</body></html>", "Subject")
    DigestMailer.stubs(:digest).with(sent).returns(fake_mail)

    result = SpamTestEmailRenderer.render("digest", mailreach_code: nil)

    assert_equal "<html><body>Content</body></html>", result[:html]
  end

  test "raises ArgumentError for unknown email type" do
    assert_raises(ArgumentError) do
      SpamTestEmailRenderer.render("bogus_type")
    end
  end

  test "raises RecordNotFound when no sent email exists for type" do
    # No event_you_should_meet emails exist in fixtures
    assert_raises(ActiveRecord::RecordNotFound) do
      SpamTestEmailRenderer.render("event_you_should_meet")
    end
  end

  test "picks most recent sent email" do
    # Create a newer sent digest than the fixture — renderer should pick it
    run = digest_runs(:sent_run)

    new_email = UserEmail.create!(
      digest_run: run, user: users(:garry_tan), email_type: "digest", status: "sent",
      generated_subject: "New digest", generated_body: "New content",
      user_context: "{}", post_data: "{}", created_at: 1.minute.ago
    )

    fake_mail = mock_mail("<html><body>New</body></html>", "New digest")
    DigestMailer.stubs(:digest).returns(fake_mail)

    result = SpamTestEmailRenderer.render("digest")
    assert_equal "New digest", result[:subject]
  end

  private

  def mock_mail(html, subject)
    html_part = mock
    html_part.stubs(:body).returns(mock(to_s: html))
    mail = mock
    mail.stubs(:html_part).returns(html_part)
    mail.stubs(:subject).returns(subject)
    mail
  end

  def create_sent_event_email(email_type)
    event = events(:launch_party)
    # GenericEmailRun.email_type is without the "event_" prefix
    run_type = email_type.sub("event_", "")
    # NB: skip validation — GenericEmailRun::EMAIL_TYPES doesn't include
    # you_should_meet/save_the_date/waitlist_invite as default email_type
    # values for non-event runs, but here we're constructing a sent record
    # for spam test rendering (no UI flow involved).
    run = GenericEmailRun.new(event: event, email_type: run_type, status: "sent",
                              audience_filter: { "audience_choice" => "event_invite_list" })
    run.save!(validate: false)
    user = users(:verified_user)

    UserEmail.create!(
      generic_email_run: run, user: user, email_type: email_type, status: "sent",
      generated_subject: "Test #{email_type}", generated_body: "Test body for #{email_type}",
      user_context: "{}", post_data: "{}"
    )
  end
end
