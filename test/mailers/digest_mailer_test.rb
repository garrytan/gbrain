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

  test "html part converts bare URLs to links and strips markdown links" do
    mail = DigestMailer.digest(@digest_email)
    html = mail.html_part.body.to_s
    # Markdown [Housing Bill](url) is stripped to plain text "Housing Bill"
    assert_includes html, "Housing Bill"
    # Bare URL on next line becomes an <a> tag with UTM params
    assert_includes html, "garryslist.org/posts/housing</a>"
    assert_includes html, "utm_source=digest"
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

  # ─── Magic link injection ───────────────────────────────────

  test "rewrites account URL with magic link" do
    @digest_email.update!(generated_body: "Prefs: https://garryslist.org/account\n\n-Garry")
    mail = DigestMailer.digest(@digest_email)
    text = mail.text_part.body.to_s

    assert_includes text, "/auth/magic_link/"
    assert_includes text, "redirect_to=%2Faccount"
    refute_includes text, "garryslist.org/account"
  end

  test "rewrites apply URL with magic link" do
    @digest_email.update!(generated_body: "Apply here: https://garryslist.org/apply\n\n-Garry")
    mail = DigestMailer.digest(@digest_email)
    text = mail.text_part.body.to_s

    assert_includes text, "/auth/magic_link/"
    assert_includes text, "redirect_to=%2Fapply"
    refute_includes text, "garryslist.org/apply"
  end

  test "magic link token is a valid digest_auth token" do
    @digest_email.update!(generated_body: "Prefs: https://garryslist.org/account\n\n-Garry")
    mail = DigestMailer.digest(@digest_email)
    text = mail.text_part.body.to_s

    # Extract token from URL like /auth/magic_link/TOKEN?redirect_to=...
    token = text.match(%r{/auth/magic_link/([^?\s]+)})[1]
    resolved = User.find_by_token_for(:digest_auth, token)
    assert_equal @digest_email.user.id, resolved.id
  end

  test "magic link survives full rendering pipeline with pretty display text" do
    @digest_email.update!(generated_body: "PS update prefs: https://garryslist.org/account\n\n-Garry")
    mail = DigestMailer.digest(@digest_email)
    html = mail.html_part.body.to_s

    # The magic link URL should be inside an <a> tag with pretty display text
    assert_match %r{<a href="[^"]*auth/magic_link/[^"]*redirect_to}, html
    assert_includes html, "garryslist.org/account</a>"
  end

  test "apply magic link shows garryslist.org/apply as display text" do
    @digest_email.update!(generated_body: "Finish it: https://garryslist.org/apply\n\n-Garry")
    mail = DigestMailer.digest(@digest_email)
    html = mail.html_part.body.to_s

    assert_match %r{<a href="[^"]*auth/magic_link/[^"]*redirect_to=%2Fapply}, html
    assert_includes html, "garryslist.org/apply</a>"
  end
end
