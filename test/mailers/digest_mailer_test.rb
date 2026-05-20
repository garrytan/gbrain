require "test_helper"

class DigestMailerTest < ActionMailer::TestCase
  setup do
    # Use generated_email — has generated_* but no final_* overrides
    @digest_email = user_emails(:generated_email)
  end

  test "sets correct recipients" do
    mail = DigestMailer.digest(@digest_email)
    assert_equal [@digest_email.user.email_address], mail.to
  end

  test "sets correct from address" do
    mail = DigestMailer.digest(@digest_email)
    assert_equal ["garry@news.localhost"], mail.from
  end

  test "sets reply-to with digest email id" do
    mail = DigestMailer.digest(@digest_email)
    # reply_to_address now uses random token (email-{token}@) instead of digest-{id}@
    assert_equal [@digest_email.reply_to_address], mail.reply_to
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
    assert_includes html, "arial"
  end

  test "includes text part with raw body" do
    mail = DigestMailer.digest(@digest_email)
    text = mail.text_part.body.to_s
    assert_includes text, "Hi Regular"
    assert_includes text, "-Garry"
  end

  test "html part converts article markdown links to titled anchor tags" do
    mail = DigestMailer.digest(@digest_email)
    html = mail.html_part.body.to_s
    # Article markdown [Housing Bill](url) becomes a titled <a> tag
    assert_includes html, "Housing Bill</a>"
    # Links are shortened to short URLs with attribution
    assert_includes html, 'href="https://short.test/'
  end

  test "does not use standard mailer layout" do
    mail = DigestMailer.digest(@digest_email)
    html = mail.html_part.body.to_s
    # Should NOT have the standard mailer layout wrapper (no layout: "mailer")
    refute_includes html, "mailer-content"
  end

  # ─── RFC 8058 List-Unsubscribe headers ──────────────────

  test "includes List-Unsubscribe header" do
    mail = DigestMailer.digest(@digest_email)
    assert mail["List-Unsubscribe"].present?, "Missing List-Unsubscribe header"
    assert_includes mail["List-Unsubscribe"].value, "/unsubscribe/one_click/"
  end

  test "includes List-Unsubscribe-Post header" do
    mail = DigestMailer.digest(@digest_email)
    assert_equal "List-Unsubscribe=One-Click", mail["List-Unsubscribe-Post"].value
  end

  # ─── Final subject/body ────────────────────────────────

  test "uses final subject/body when edited" do
    @digest_email.update!(
      final_subject: "Edited subject",
      final_body: "Edited body\n\n-Garry"
    )

    mail = DigestMailer.digest(@digest_email)
    assert_equal "Edited subject", mail.subject
    assert_includes mail.text_part.body.to_s, "Edited body"
  end

  # ─── No magic links in digests (security: digests get forwarded) ────

  test "digest does not inject magic links for account URLs" do
    @digest_email.update!(generated_body: "Prefs: https://garryslist.org/account\n\n-Garry")
    mail = DigestMailer.digest(@digest_email)
    text = mail.text_part.body.to_s

    refute_includes text, "/auth/magic_link/"
    assert_includes text, "garryslist.org/account"
  end

  test "digest does not inject magic links for apply URLs" do
    @digest_email.update!(generated_body: "Apply here: https://garryslist.org/apply\n\n-Garry")
    mail = DigestMailer.digest(@digest_email)
    text = mail.text_part.body.to_s

    refute_includes text, "/auth/magic_link/"
    assert_includes text, "garryslist.org/apply"
  end

  # ─── Link shortening ──────────────────────────────────────────

  test "digest HTML uses short URLs with attribution" do
    @digest_email.update!(generated_body: "Read this:\nhttps://garryslist.org/posts/housing\n\n-Garry")
    mail = DigestMailer.digest(@digest_email)
    html = mail.html_part.body.to_s

    assert_includes html, 'href="https://short.test/'
    assert_includes html, '?c='
    # Display text preserved
    assert_includes html, 'garryslist.org/posts/housing</a>'
  end

  test "digest text does not use short URLs" do
    @digest_email.update!(generated_body: "Read this:\nhttps://garryslist.org/posts/housing\n\n-Garry")
    mail = DigestMailer.digest(@digest_email)
    text = mail.text_part.body.to_s

    refute_includes text, "short.test"
    assert_includes text, "garryslist.org/posts/housing"
  end

  # ─── Blank body guard ──────────────────────────────────────────

  test "digest raises ArgumentError on blank body" do
    @digest_email.update!(generated_body: nil, final_body: nil)
    assert_raises(ArgumentError) { DigestMailer.digest(@digest_email).deliver_now }
  end
end
