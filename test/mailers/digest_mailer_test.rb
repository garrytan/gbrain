require "test_helper"

class DigestMailerTest < ActionMailer::TestCase
  setup do
    # Use generated_email — has generated_* but no final_* overrides
    @digest_email = digest_emails(:generated_email)
  end

  test "sets correct recipients" do
    mail = DigestMailer.digest(@digest_email)
    assert_equal [@digest_email.user.email_address], mail.to
  end

  test "sets correct from address" do
    mail = DigestMailer.digest(@digest_email)
    assert_equal ["garry@garryslist.org"], mail.from
  end

  test "sets reply-to with digest email id" do
    mail = DigestMailer.digest(@digest_email)
    assert_equal ["digest-#{@digest_email.id}@reply.garryslist.org"], mail.reply_to
  end

  test "uses subject from digest email" do
    mail = DigestMailer.digest(@digest_email)
    assert_equal @digest_email.subject, mail.subject
  end

  test "includes html part with digest body" do
    mail = DigestMailer.digest(@digest_email)
    html = mail.html_part.body.to_s
    assert_includes html, "Hi Regular"
    assert_includes html, "-Garry"
    assert_includes html, "Arial"
  end

  test "includes text part with raw body" do
    mail = DigestMailer.digest(@digest_email)
    text = mail.text_part.body.to_s
    assert_includes text, "Hi Regular"
    assert_includes text, "-Garry"
  end

  test "html part converts markdown links" do
    mail = DigestMailer.digest(@digest_email)
    html = mail.html_part.body.to_s
    assert_includes html, "Housing Bill</a>"
    assert_includes html, "utm_source=digest"
  end

  test "does not use standard mailer layout" do
    mail = DigestMailer.digest(@digest_email)
    html = mail.html_part.body.to_s
    # Should NOT have the standard mailer layout wrapper (no layout: "mailer")
    refute_includes html, "mailer-content"
  end

  test "uses final subject/body when edited" do
    @digest_email.update!(
      final_subject: "Edited subject",
      final_body: "Edited body\n\n-Garry"
    )

    mail = DigestMailer.digest(@digest_email)
    assert_equal "Edited subject", mail.subject
    assert_includes mail.text_part.body.to_s, "Edited body"
  end
end
