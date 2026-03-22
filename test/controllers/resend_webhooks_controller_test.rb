require "test_helper"

class ResendWebhooksControllerTest < ActionDispatch::IntegrationTest
  setup do
    @user = users(:regular_user)
    # Stub Resend receiving API globally — tests that need it override this
    Resend::Emails::Receiving.stubs(:get).returns({})
  end

  test "creates email event for sent webhook" do
    payload = {
      type: "email.sent",
      data: {
        to: [@user.email_address],
        email_id: "re_abc123",
        subject: "Sign in to Garry's List",
        tags: { mailer: "MagicLinkMailer_login_link" }
      }
    }

    assert_difference "EmailEvent.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok

    event = EmailEvent.find_by!(resend_email_id: "re_abc123")
    assert_equal @user.email_address, event.email_address
    assert_equal "sent", event.event_type
    assert_equal "re_abc123", event.resend_email_id
    assert_equal "Sign in to Garry's List", event.subject
    assert_equal "MagicLinkMailer_login_link", event.mailer_class
    assert_equal @user.id, event.user_id
  end

  test "creates email event for bounced webhook" do
    payload = {
      type: "email.bounced",
      data: { to: [@user.email_address], email_id: "re_bounce1" }
    }

    assert_difference "EmailEvent.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
    assert_equal "bounced", EmailEvent.find_by!(resend_email_id: "re_bounce1").event_type
  end

  test "creates email event for clicked webhook with URL" do
    payload = {
      type: "email.clicked",
      data: {
        to: [@user.email_address],
        email_id: "re_click1",
        click: { link: "https://garryslist.org/article/1" }
      }
    }

    assert_difference "EmailEvent.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
    event = EmailEvent.find_by!(resend_email_id: "re_click1")
    assert_equal "clicked", event.event_type
    assert_equal "https://garryslist.org/article/1", event.clicked_url
  end

  test "handles unknown email address gracefully" do
    payload = {
      type: "email.sent",
      data: { to: ["unknown@example.com"], email_id: "re_unknown" }
    }

    assert_difference "EmailEvent.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
    assert_nil EmailEvent.find_by!(resend_email_id: "re_unknown").user_id
  end

  test "handles multiple recipients" do
    user2 = users(:verified_user)
    payload = {
      type: "email.delivered",
      data: { to: [@user.email_address, user2.email_address], email_id: "re_multi" }
    }

    assert_difference "EmailEvent.count", 2 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
  end

  test "ignores unknown event types" do
    payload = {
      type: "email.unknown_type",
      data: { to: [@user.email_address] }
    }

    assert_no_difference "EmailEvent.count" do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
  end

  test "returns bad_request for invalid JSON" do
    post webhooks_resend_path, params: "not json", headers: { "Content-Type" => "application/json" }
    assert_response :bad_request
  end

  test "returns ok for empty recipients" do
    payload = { type: "email.sent", data: { to: [] } }

    assert_no_difference "EmailEvent.count" do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
  end

  test "duplicate webhook with same svix_id creates only one event" do
    payload = {
      type: "email.sent",
      data: {
        to: [@user.email_address],
        email_id: "re_dedup1",
        subject: "Test dedup"
      }
    }
    headers = { "Content-Type" => "application/json", "svix-id" => "msg_dedup_test_123" }

    assert_difference "EmailEvent.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: headers
    end
    assert_response :ok

    # Retry with same svix_id should be idempotent
    assert_no_difference "EmailEvent.count" do
      post webhooks_resend_path, params: payload.to_json, headers: headers
    end
    assert_response :ok
  end

  test "stores webhook_id from svix-id header" do
    payload = {
      type: "email.sent",
      data: { to: [@user.email_address], email_id: "re_svix1" }
    }

    post webhooks_resend_path, params: payload.to_json,
      headers: { "Content-Type" => "application/json", "svix-id" => "msg_abc_xyz" }

    assert_response :ok
    assert_equal "msg_abc_xyz", EmailEvent.find_by!(resend_email_id: "re_svix1").webhook_id
  end

  # Inbound email (digest reply) tests

  test "inbound email creates UserReply from reply-to address" do
    sent_email = user_emails(:sent_email)

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["digest-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: This week on Garry's List",
        text: "Great newsletter, thanks Garry!",
        message_id: "<inbound-test-1@mail.example.com>"
      }
    }

    assert_difference "UserReply.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok

    reply = UserReply.find_by!(message_id: "<inbound-test-1@mail.example.com>")
    assert_equal sent_email.id, reply.digest_email_id
    assert_equal sent_email.user_id, reply.user_id
    assert_equal "Great newsletter, thanks Garry!", reply.raw_body
    assert_equal "pending", reply.processing_status
    assert_equal "<inbound-test-1@mail.example.com>", reply.message_id
  end

  # ─── Sender resolution v2: reply-to is authoritative ─────────────
  # When reply-to address matches a UserEmail, ALWAYS attribute to the
  # original recipient. People reply from different email addresses.

  test "inbound email from different sender attributes to original recipient via reply-to" do
    sent_email = user_emails(:sent_email)
    third_party = users(:regular_user) # different from sent_email.user

    payload = {
      type: "email.received",
      data: {
        from: third_party.email_address,
        to: ["digest-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: This week on Garry's List",
        text: "Jumping in on this thread!",
        message_id: "<inbound-third-party-1@mail.example.com>"
      }
    }

    assert_difference "UserReply.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok

    reply = UserReply.find_by!(message_id: "<inbound-third-party-1@mail.example.com>")
    # Reply-to is authoritative — attribute to original recipient, not sender
    assert_equal sent_email.user_id, reply.user_id
    assert_equal sent_email.id, reply.digest_email_id
  end

  test "inbound from unknown sender attributes to original recipient and creates alt-email memory" do
    sent_email = user_emails(:sent_email)
    unknown_email = "unknown-alt-#{SecureRandom.hex(4)}@example.com"

    payload = {
      type: "email.received",
      data: {
        from: unknown_email,
        to: ["digest-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: This week on Garry's List",
        text: "Found this interesting!",
        message_id: "<inbound-third-party-2@mail.example.com>"
      }
    }

    assert_difference "UserReply.count", 1 do
      assert_difference "UserMemory.count", 1 do
        post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
      end
    end

    assert_response :ok

    reply = UserReply.find_by!(message_id: "<inbound-third-party-2@mail.example.com>")
    # Attributed to original recipient (not sender)
    assert_equal sent_email.user_id, reply.user_id

    # Alt-email memory created on original recipient
    memory = UserMemory.find_by(source_context: "reply_sender_mismatch:#{reply.id}")
    assert memory.present?
    assert_equal sent_email.user_id, memory.user_id
    assert_includes memory.content, unknown_email
    assert_equal "personal", memory.category
    assert_equal 90, memory.confidence
  end

  test "inbound from garryslist.org sender still attributes to original recipient" do
    sent_email = user_emails(:sent_email)
    internal_email = "staff-member@garryslist.org"

    payload = {
      type: "email.received",
      data: {
        from: internal_email,
        to: ["digest-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: This week on Garry's List",
        text: "Internal reply to this thread",
        message_id: "<inbound-third-party-3@mail.example.com>"
      }
    }

    assert_difference "UserReply.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok

    reply = UserReply.find_by!(message_id: "<inbound-third-party-3@mail.example.com>")
    # Reply-to is authoritative — attribute to original recipient
    assert_equal sent_email.user_id, reply.user_id
  end

  test "inbound email strips quoted text for extracted_body" do
    sent_email = user_emails(:sent_email)

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["digest-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: This week on Garry's List",
        text: "I agree about housing!\n\n> Hi Admin - weekly roundup.\n> -Garry",
        message_id: "<inbound-test-2@mail.example.com>"
      }
    }

    post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    assert_response :ok

    reply = UserReply.find_by!(message_id: "<inbound-test-2@mail.example.com>")
    assert_equal "I agree about housing!", reply.extracted_body
    assert_includes reply.raw_body, "> Hi Admin"
  end

  test "inbound email falls back to user lookup when no digest ID in address" do
    sent_email = user_emails(:sent_email)

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["hello@reply.garryslist.org"],
        subject: "Re: Newsletter",
        text: "Loved the article!",
        message_id: "<inbound-test-3@mail.example.com>"
      }
    }

    assert_difference "UserReply.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
    reply = UserReply.find_by!(message_id: "<inbound-test-3@mail.example.com>")
    assert_equal sent_email.id, reply.digest_email_id
  end

  test "inbound email from unknown sender creates UserReply and cold draft" do
    payload = {
      type: "email.received",
      data: {
        from: "stranger@example.com",
        to: ["digest-999999@reply.garryslist.org"],
        subject: "Hello",
        text: "Who is this?",
        message_id: "<inbound-test-4@mail.example.com>"
      }
    }

    assert_difference "UserReply.count", 1 do
      assert_difference "UserEmail.count", 1 do # cold draft created
        post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
      end
    end

    assert_response :ok
    reply = UserReply.find_by!(message_id: "<inbound-test-4@mail.example.com>")
    assert_nil reply.user_email_id
    assert_nil reply.user_id
    assert_equal "stranger@example.com", reply.from_email
    assert_equal "Who is this?", reply.raw_body
    assert_equal "needs_review", reply.inbox_status
    assert_not_nil reply.conversation_id  # self-assigned

    # Cold draft should exist — find by conversation_id to avoid parallel test races
    draft = UserEmail.find_by!(conversation_id: reply.conversation_id, email_type: "response")
    assert_equal "response", draft.email_type
    assert_includes draft.generated_body, "apply"
  end

  test "cold inbound from known active member queues AI response" do
    user = users(:verified_user) # has active membership
    user.user_emails.where(status: %w[sent sending]).destroy_all

    payload = {
      type: "email.received",
      data: {
        from: user.email_address,
        to: ["post@reply.garryslist.org"],
        subject: "Hey Garry",
        text: "Just wanted to reach out!",
        message_id: "<cold-known-user@mail.example.com>"
      }
    }

    ProcessUserReplyJob.expects(:perform_later).once

    assert_difference "UserReply.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    reply = UserReply.find_by!(message_id: "<cold-known-user@mail.example.com>")
    assert_nil reply.user_email_id
    assert_equal user.id, reply.user_id
    assert_equal "needs_review", reply.inbox_status
  end

  test "inbound email queues ProcessUserReplyJob" do
    sent_email = user_emails(:sent_email)

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["digest-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: Newsletter",
        text: "I love this!",
        message_id: "<inbound-test-5@mail.example.com>"
      }
    }

    ProcessUserReplyJob.expects(:perform_later).once

    post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    assert_response :ok
  end

  test "inbound email skips duplicate by message_id" do
    sent_email = user_emails(:sent_email)
    existing_message_id = user_replies(:pending_reply).message_id

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["digest-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: Newsletter",
        text: "Duplicate!",
        message_id: existing_message_id
      }
    }

    assert_no_difference "UserReply.count" do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
  end

  test "inbound email fetches body from Resend API when not in webhook payload" do
    sent_email = user_emails(:sent_email)
    resend_email_id = "ec2bf7da-431b-47b1-8154-40e1f60a0bb8"

    # Simulate real Resend webhook: no text/html in payload, only metadata
    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: Welcome to Garry's List",
        email_id: resend_email_id,
        message_id: "<inbound-api-test@mail.gmail.com>"
      }
    }

    # Stub the Resend API to return the full email with body
    Resend::Emails::Receiving.stubs(:get).with(resend_email_id).returns({
      "text" => "Thanks for the welcome email!",
      "html" => "<p>Thanks for the welcome email!</p>",
      "from" => sent_email.user.email_address,
      "subject" => "Re: Welcome to Garry's List"
    })

    assert_difference "UserReply.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok

    reply = UserReply.find_by!(message_id: "<inbound-api-test@mail.gmail.com>")
    assert_equal "Thanks for the welcome email!", reply.raw_body
    assert_equal "Thanks for the welcome email!", reply.extracted_body
    assert_equal sent_email.user_id, reply.user_id
  end

  test "inbound email falls back to html when text is empty (strips HTML for body)" do
    sent_email = user_emails(:sent_email)
    resend_email_id = "html-only-test"

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: Newsletter",
        email_id: resend_email_id,
        message_id: "<inbound-html-only@mail.gmail.com>"
      }
    }

    # API returns empty text but has HTML content
    Resend::Emails::Receiving.stubs(:get).with(resend_email_id).returns({
      text: "",
      html: "<p>Great article about housing!</p>"
    })

    assert_difference "UserReply.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    reply = UserReply.find_by!(message_id: "<inbound-html-only@mail.gmail.com>")
    # raw_body should be stripped text (not raw HTML) — Apple Mail fix
    assert_equal "Great article about housing!", reply.raw_body
    # html_body preserves the original HTML
    assert_equal "<p>Great article about housing!</p>", reply.html_body
  end

  test "inbound email uses placeholder when API fetch fails and no body in payload" do
    sent_email = user_emails(:sent_email)

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: Welcome",
        email_id: "some-id",
        message_id: "<inbound-empty-test@mail.gmail.com>"
      }
    }

    # API fetch fails
    Resend::Emails::Receiving.stubs(:get).raises(StandardError.new("API timeout"))

    assert_difference "UserReply.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
    reply = UserReply.find_by!(message_id: "<inbound-empty-test@mail.gmail.com>")
    assert_equal "(no body)", reply.raw_body
  end

  test "inbound email with missing body still creates UserReply" do
    sent_email = user_emails(:sent_email)

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: This week on Garry's List",
        message_id: "<inbound-no-body@mail.example.com>"
        # Note: no text or html fields — simulates Resend replay
      }
    }

    assert_difference "UserReply.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
    reply = UserReply.find_by!(message_id: "<inbound-no-body@mail.example.com>")
    assert_equal "(no body)", reply.raw_body
    assert_equal sent_email.id, reply.user_email_id
  end

  test "inbound email fallback finds sending welcome emails" do
    sending_welcome = user_emails(:sending_welcome_email)
    user = sending_welcome.user

    payload = {
      type: "email.received",
      data: {
        from: user.email_address,
        to: ["hello@reply.garryslist.org"],
        subject: "Re: Welcome",
        text: "Thanks for the welcome!",
        message_id: "<inbound-fallback-sending@mail.example.com>"
      }
    }

    assert_difference "UserReply.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
    reply = UserReply.find_by!(message_id: "<inbound-fallback-sending@mail.example.com>")
    assert_equal sending_welcome.id, reply.user_email_id
  end

  test "email.sent webhook marks UserEmail as sent for welcome emails" do
    sending_welcome = user_emails(:sending_welcome_email)
    user = sending_welcome.user

    payload = {
      type: "email.sent",
      data: {
        to: [user.email_address],
        email_id: "re_welcome_sent_1",
        subject: "Welcome to Garry's List",
        tags: { mailer: "UserMailer_welcome" }
      }
    }

    post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    assert_response :ok

    sending_welcome.reload
    assert_equal "sent", sending_welcome.status
    assert_not_nil sending_welcome.sent_at
  end

  test "email.sent webhook does not mark sent for non-UserMailer emails" do
    sending_welcome = user_emails(:sending_welcome_email)
    user = sending_welcome.user

    payload = {
      type: "email.sent",
      data: {
        to: [user.email_address],
        email_id: "re_magic_link_1",
        subject: "Sign in to Garry's List",
        tags: { mailer: "MagicLinkMailer_login_link" }
      }
    }

    post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    assert_response :ok

    sending_welcome.reload
    assert_equal "sending", sending_welcome.status
  end

  test "inbound email ignored when to address does not match reply domain" do
    sent_email = user_emails(:sent_email)

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.dev"],
        subject: "Re: Weekly digest",
        text: "This reply is for staging, not test env",
        message_id: "<inbound-wrong-domain@mail.example.com>"
      }
    }

    assert_no_difference "UserReply.count" do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
  end

  test "inbound email processed when to address matches reply domain" do
    sent_email = user_emails(:sent_email)

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: Weekly digest",
        text: "This reply is for the correct domain",
        message_id: "<inbound-correct-domain@mail.example.com>"
      }
    }

    assert_difference "UserReply.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
  end

  test "inbound email stores to_addresses, cc_addresses, and html_body" do
    sent_email = user_emails(:sent_email)
    resend_email_id = "metadata-test-123"

    payload = {
      type: "email.received",
      data: {
        from: "garry@ycombinator.com",
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        cc: ["cc-person@example.com"],
        subject: "Re: Welcome to Garry's List",
        email_id: resend_email_id,
        message_id: "<inbound-metadata-test@mail.gmail.com>"
      }
    }

    Resend::Emails::Receiving.stubs(:get).with(resend_email_id).returns({
      "text" => "test reply for kevin",
      "html" => "<p>test reply for <b>kevin</b></p>",
      "from" => "garry@ycombinator.com",
      "subject" => "Re: Welcome to Garry's List"
    })

    assert_difference "UserReply.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
    reply = UserReply.find_by!(message_id: "<inbound-metadata-test@mail.gmail.com>")

    assert_equal ["email-#{sent_email.id}@reply.garryslist.org"], reply.to_addresses
    assert_equal ["cc-person@example.com"], reply.cc_addresses
    assert_equal "<p>test reply for <b>kevin</b></p>", reply.html_body
    assert_equal "garry@ycombinator.com", reply.from_email
  end

  test "inbound email stores cc from API response when not in webhook data" do
    sent_email = user_emails(:sent_email)
    resend_email_id = "cc-api-test"

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: Newsletter",
        email_id: resend_email_id,
        message_id: "<inbound-cc-api@mail.gmail.com>"
      }
    }

    Resend::Emails::Receiving.stubs(:get).with(resend_email_id).returns({
      text: "Reply with CC",
      html: "<p>Reply with CC</p>",
      cc: ["cc-from-api@example.com"]
    })

    assert_difference "UserReply.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    reply = UserReply.find_by!(message_id: "<inbound-cc-api@mail.gmail.com>")
    assert_equal ["cc-from-api@example.com"], reply.cc_addresses
  end

  # ============================================
  # Inbound email attachment tests
  # ============================================

  test "inbound email with attachments creates EmailAttachments and queues ProcessEmailAttachmentsJob" do
    sent_email = user_emails(:sent_email)
    resend_email_id = "att-test-email-1"

    Resend::Emails::Receiving.stubs(:get).with(resend_email_id).returns({
      text: "Check out this screenshot",
      html: "<p>Check out this screenshot</p>",
      attachments: [
        { id: "att_1", filename: "screenshot.png", content_type: "image/png" },
        { id: "att_2", filename: "report.pdf", content_type: "application/pdf" }
      ]
    })

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: Newsletter",
        email_id: resend_email_id,
        message_id: "<inbound-att-1@mail.example.com>"
      }
    }

    assert_difference "UserReply.count", 1 do
      assert_difference "EmailAttachment.count", 2 do
        post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
      end
    end

    assert_response :ok
    reply = UserReply.find_by!(message_id: "<inbound-att-1@mail.example.com>")
    assert_equal resend_email_id, reply.resend_email_id
    assert_equal 2, reply.email_attachments.count

    att1 = reply.email_attachments.find_by(resend_attachment_id: "att_1")
    assert_equal "screenshot.png", att1.filename
    assert_equal "image/png", att1.content_type
    assert_equal "pending", att1.processing_status

    att2 = reply.email_attachments.find_by(resend_attachment_id: "att_2")
    assert_equal "report.pdf", att2.filename
    assert_equal "application/pdf", att2.content_type

    # Should queue ProcessEmailAttachmentsJob instead of ProcessUserReplyJob
    assert_enqueued_with(job: ProcessEmailAttachmentsJob, args: [reply.id])
  end

  test "inbound email without attachments queues ProcessUserReplyJob" do
    sent_email = user_emails(:sent_email)
    resend_email_id = "no-att-test-1"

    Resend::Emails::Receiving.stubs(:get).with(resend_email_id).returns({
      text: "Just a text reply",
      attachments: []
    })

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: Newsletter",
        email_id: resend_email_id,
        message_id: "<inbound-no-att@mail.example.com>"
      }
    }

    assert_difference "UserReply.count", 1 do
      assert_no_difference "EmailAttachment.count" do
        post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
      end
    end

    assert_response :ok
    reply = UserReply.find_by!(message_id: "<inbound-no-att@mail.example.com>")
    assert_enqueued_with(job: ProcessUserReplyJob, args: [reply.id])
  end

  test "inbound email stores resend_email_id on UserReply" do
    sent_email = user_emails(:sent_email)
    resend_email_id = "resend-id-store-test"

    Resend::Emails::Receiving.stubs(:get).with(resend_email_id).returns({
      text: "Hello"
    })

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: Newsletter",
        email_id: resend_email_id,
        message_id: "<resend-id-test@mail.example.com>"
      }
    }

    post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    assert_response :ok

    reply = UserReply.find_by!(message_id: "<resend-id-test@mail.example.com>")
    assert_equal resend_email_id, reply.resend_email_id
  end

  test "malformed attachment data still creates other attachments" do
    sent_email = user_emails(:sent_email)
    resend_email_id = "malformed-att-test"

    Resend::Emails::Receiving.stubs(:get).with(resend_email_id).returns({
      text: "Partial attachments",
      attachments: [
        { id: nil, filename: nil, content_type: nil },  # will fail validation
        { id: "att_good", filename: "good.png", content_type: "image/png" }
      ]
    })

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: Newsletter",
        email_id: resend_email_id,
        message_id: "<malformed-att@mail.example.com>"
      }
    }

    assert_difference "UserReply.count", 1 do
      # At least the valid attachment should be created
      assert_difference "EmailAttachment.count", 1 do
        post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
      end
    end

    assert_response :ok
  end

  # ============================================
  # Contact discovery on inbound email tests
  # ============================================

  test "inbound email discovers CC'd addresses as users" do
    sent_email = user_emails(:sent_email)

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        cc: ["alice@newperson.com", "bob@newperson.com"],
        subject: "Re: Newsletter",
        text: "Great article!",
        message_id: "<discovery-cc-test@mail.example.com>"
      }
    }

    assert_difference "User.discovered.count", 2 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok

    alice = User.find_by(email_address: "alice@newperson.com")
    assert alice.present?
    assert_equal "inbox_cc", alice.discovered_via
    assert_equal "off", alice.email_frequency
    assert alice.force_password_reset?

    bob = User.find_by(email_address: "bob@newperson.com")
    assert bob.present?
    assert_equal "inbox_cc", bob.discovered_via
  end

  test "inbound email discovers TO addresses (non-garryslist, non-sender)" do
    sent_email = user_emails(:sent_email)

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org", "thirdparty@example.org"],
        subject: "Re: Newsletter",
        text: "FYI everyone",
        message_id: "<discovery-to-test@mail.example.com>"
      }
    }

    assert_difference "User.discovered.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
    discovered = User.find_by(email_address: "thirdparty@example.org")
    assert discovered.present?
    assert_equal "inbox_cc", discovered.discovered_via
  end

  test "inbound email does not duplicate existing users during discovery" do
    sent_email = user_emails(:sent_email)
    existing_user = users(:verified_user)

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        cc: [existing_user.email_address, "brandnew@example.com"],
        subject: "Re: Newsletter",
        text: "Hello all",
        message_id: "<discovery-no-dup@mail.example.com>"
      }
    }

    assert_difference "User.discovered.count", 1 do
      assert_difference "User.count", 1 do
        post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
      end
    end

    assert_response :ok
    # existing_user should not be modified
    existing_user.reload
    assert_nil existing_user.discovered_via
  end

  test "inbound email skips garryslist addresses during discovery" do
    sent_email = user_emails(:sent_email)

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        cc: ["garry@garryslist.org", "support@garryslist.org", "real@example.com"],
        subject: "Re: Newsletter",
        text: "Hello",
        message_id: "<discovery-skip-garryslist@mail.example.com>"
      }
    }

    assert_difference "User.discovered.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
    assert_nil User.find_by(email_address: "garry@garryslist.org")&.discovered_via
    assert User.find_by(email_address: "real@example.com").present?
  end

  test "contact discovery failure does not block reply creation" do
    sent_email = user_emails(:sent_email)

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        cc: ["problem@example.com"],
        subject: "Re: Newsletter",
        text: "This should still work",
        message_id: "<discovery-failure@mail.example.com>"
      }
    }

    # Stub discovery to raise an error
    ContactDiscoveryService.stubs(:find_or_discover).raises(StandardError.new("DB exploded"))

    assert_difference "UserReply.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
    reply = UserReply.find_by!(message_id: "<discovery-failure@mail.example.com>")
    assert_equal "This should still work", reply.raw_body
  end

  # ============================================
  # Apple Mail HTML body parsing tests
  # ============================================

  test "inbound with text and html stores text as body, html as html_body" do
    sent_email = user_emails(:sent_email)
    resend_email_id = "html-parse-both"

    Resend::Emails::Receiving.stubs(:get).with(resend_email_id).returns({
      "text" => "Hello Garry, great newsletter!",
      "html" => "<p>Hello Garry, great newsletter!</p>"
    })

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: Newsletter",
        email_id: resend_email_id,
        message_id: "<html-parse-both@mail.example.com>"
      }
    }

    post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    assert_response :ok

    reply = UserReply.find_by!(message_id: "<html-parse-both@mail.example.com>")
    assert_equal "Hello Garry, great newsletter!", reply.raw_body
    assert_equal "<p>Hello Garry, great newsletter!</p>", reply.html_body
  end

  test "inbound with html only (Apple Mail) strips HTML for body, preserves html_body" do
    sent_email = user_emails(:sent_email)
    resend_email_id = "apple-mail-html-only"

    Resend::Emails::Receiving.stubs(:get).with(resend_email_id).returns({
      "text" => "",
      "html" => '<div style="font-family: Helvetica;"><p>Great article about housing!</p><p>Really enjoyed it.</p></div>'
    })

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: Newsletter",
        email_id: resend_email_id,
        message_id: "<apple-mail-html@mail.example.com>"
      }
    }

    post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    assert_response :ok

    reply = UserReply.find_by!(message_id: "<apple-mail-html@mail.example.com>")
    # raw_body should be stripped plain text, NOT raw HTML
    refute_includes reply.raw_body, "<div"
    refute_includes reply.raw_body, "<p>"
    assert_includes reply.raw_body, "Great article about housing!"
    assert_includes reply.raw_body, "Really enjoyed it."
    # html_body should still have the original HTML
    assert_includes reply.html_body, "<p>Great article about housing!</p>"
  end

  test "HTML-only email with blockquote converts to > prefixed lines" do
    sent_email = user_emails(:sent_email)
    resend_email_id = "apple-mail-blockquote"

    Resend::Emails::Receiving.stubs(:get).with(resend_email_id).returns({
      "text" => nil,
      "html" => '<p>I agree!</p><blockquote><p>On Feb 10, Garry wrote:</p><p>Housing reform is needed.</p></blockquote>'
    })

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: Housing",
        email_id: resend_email_id,
        message_id: "<apple-blockquote@mail.example.com>"
      }
    }

    post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    assert_response :ok

    reply = UserReply.find_by!(message_id: "<apple-blockquote@mail.example.com>")
    # Body should have blockquote converted to > prefixed
    assert_includes reply.raw_body, ">"
    assert_includes reply.raw_body, "I agree!"
    # extracted_body should strip quoted lines
    refute_includes reply.extracted_body, "Garry wrote"
    assert_includes reply.extracted_body, "I agree!"
  end

  test "HTML-only email with nested blockquotes handles all levels" do
    sent_email = user_emails(:sent_email)
    resend_email_id = "nested-blockquote"

    Resend::Emails::Receiving.stubs(:get).with(resend_email_id).returns({
      "text" => nil,
      "html" => '<p>Totally!</p><blockquote><p>Alice wrote:</p><blockquote><p>Garry wrote: Housing matters.</p></blockquote><p>I think so too.</p></blockquote>'
    })

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: Housing",
        email_id: resend_email_id,
        message_id: "<nested-blockquote@mail.example.com>"
      }
    }

    post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    assert_response :ok

    reply = UserReply.find_by!(message_id: "<nested-blockquote@mail.example.com>")
    # extracted_body should just be the non-quoted text
    assert_includes reply.extracted_body, "Totally!"
    refute_includes reply.extracted_body, "Alice wrote"
  end

  test "inbound with text only stores text as body, html_body nil" do
    sent_email = user_emails(:sent_email)
    resend_email_id = "text-only-email"

    Resend::Emails::Receiving.stubs(:get).with(resend_email_id).returns({
      "text" => "Just plain text reply",
      "html" => nil
    })

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: Newsletter",
        email_id: resend_email_id,
        message_id: "<text-only@mail.example.com>"
      }
    }

    post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    assert_response :ok

    reply = UserReply.find_by!(message_id: "<text-only@mail.example.com>")
    assert_equal "Just plain text reply", reply.raw_body
    assert_nil reply.html_body
  end

  # ============================================
  # Skip re-entry tests (webhook side)
  # ============================================

  test "inbound webhook on skipped conversation creates new needs_review reply" do
    sent_email = user_emails(:sent_email)

    # Existing skipped reply
    UserReply.create!(
      user_email: sent_email, user: sent_email.user, inbox_status: "skipped",
      raw_body: "Old message", from_email: sent_email.user.email_address,
      message_id: "<skipped-old-reply@mail.example.com>", processing_status: "processed",
      received_at: 2.hours.ago
    )

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: Follow up",
        text: "Hey, I have another question!",
        message_id: "<skip-reentry@mail.example.com>"
      }
    }

    assert_difference "UserReply.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
    new_reply = UserReply.find_by!(message_id: "<skip-reentry@mail.example.com>")
    assert_equal "needs_review", new_reply.inbox_status
    assert_equal "Hey, I have another question!", new_reply.raw_body

    # Old skipped reply should still be skipped
    skipped_reply = UserReply.find_by(message_id: "<skipped-old-reply@mail.example.com>")
    assert_equal "skipped", skipped_reply.inbox_status
  end

  test "infrastructure errors are reported to Sentry but return ok" do
    payload = {
      type: "email.sent",
      data: { to: [@user.email_address], email_id: "re_infra1" }
    }

    # Simulate an infrastructure error (e.g., DB connection failure)
    EmailEvent.stubs(:create!).raises(PG::ConnectionBad.new("connection lost"))

    if defined?(Sentry)
      Sentry.expects(:capture_exception).once
    end

    post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    assert_response :ok
  end

  # ─── Reply token lookup (v2: alphanumeric tokens) ──────────────

  test "inbound with alphanumeric token finds email by reply_token" do
    sent_email = user_emails(:sent_email)
    sent_email.update_column(:reply_token, "abc1234xyz")

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-abc1234xyz@reply.garryslist.org"],
        subject: "Re: Newsletter",
        text: "Token-based reply!",
        message_id: "<token-lookup-test@mail.example.com>"
      }
    }

    assert_difference "UserReply.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
    reply = UserReply.find_by!(message_id: "<token-lookup-test@mail.example.com>")
    assert_equal sent_email.id, reply.user_email_id
    assert_equal sent_email.user_id, reply.user_id
  end

  test "inbound with numeric-only token falls back to find by id (backward compat)" do
    sent_email = user_emails(:sent_email)
    # Old emails have no reply_token — lookup falls back to ID
    sent_email.update_column(:reply_token, nil)

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["email-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: Newsletter",
        text: "Old-format reply!",
        message_id: "<numeric-fallback-test@mail.example.com>"
      }
    }

    assert_difference "UserReply.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
    reply = UserReply.find_by!(message_id: "<numeric-fallback-test@mail.example.com>")
    assert_equal sent_email.id, reply.user_email_id
    assert_equal sent_email.user_id, reply.user_id
  end

  test "inbound with event-email prefix resolves correctly" do
    sent_email = user_emails(:sent_email)
    sent_email.update_column(:reply_token, nil)

    payload = {
      type: "email.received",
      data: {
        from: sent_email.user.email_address,
        to: ["event-email-#{sent_email.id}@reply.garryslist.org"],
        subject: "Re: Event invite",
        text: "I'll be there!",
        message_id: "<event-email-prefix@mail.example.com>"
      }
    }

    assert_difference "UserReply.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok
    reply = UserReply.find_by!(message_id: "<event-email-prefix@mail.example.com>")
    assert_equal sent_email.id, reply.user_email_id
  end

  test "signature verification failure triggers Sentry warning" do
    Rails.application.credentials.stubs(:dig).with(:resend, :webhook_secret).returns("whsec_test_secret")
    Rails.application.credentials.stubs(:dig).with(:resend, :staging_webhook_secret).returns(nil)
    Resend::Webhooks.stubs(:verify).raises(StandardError.new("invalid signature"))

    Sentry.expects(:capture_message).with(
      "Resend webhook signature failed",
      has_entries(level: :warning)
    )

    payload = { type: "email.sent", data: { to: ["test@example.com"] } }
    post webhooks_resend_path,
      params: payload.to_json,
      headers: {
        "Content-Type" => "application/json",
        "svix-id" => "msg_test",
        "svix-timestamp" => Time.current.to_i.to_s,
        "svix-signature" => "bad_sig"
      }

    assert_response :bad_request
  end

  # ─── Blocked user inbound emails ─────────────────────────────

  test "inbound email from blocked user creates UserReply with skipped status and no jobs" do
    blocked = users(:blocked_user)

    payload = {
      type: "email.received",
      data: {
        from: blocked.email_address,
        to: ["email-999@reply.garryslist.org"],
        subject: "Why am I being ignored?",
        text: "Hello? Anyone there?",
        message_id: "<blocked-inbound-1@mail.example.com>"
      }
    }

    InboundEmailHandler.expects(:new).never
    ProcessUserReplyJob.expects(:perform_later).never

    assert_difference "UserReply.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end

    assert_response :ok

    reply = UserReply.find_by!(message_id: "<blocked-inbound-1@mail.example.com>")
    assert_equal blocked.id, reply.user_id
    assert_equal "skipped", reply.inbox_status
    assert_equal "processed", reply.processing_status
    assert_equal "Why am I being ignored?", reply.subject
  end

  test "duplicate webhook for blocked user is idempotent" do
    blocked = users(:blocked_user)

    payload = {
      type: "email.received",
      data: {
        from: blocked.email_address,
        to: ["email-999@reply.garryslist.org"],
        subject: "Duplicate test",
        text: "Same email twice",
        message_id: "<blocked-dup-1@mail.example.com>"
      }
    }

    # First webhook: creates the reply
    assert_difference "UserReply.count", 1 do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end
    assert_response :ok

    # Second webhook: duplicate, caught by unique constraint
    assert_no_difference "UserReply.count" do
      post webhooks_resend_path, params: payload.to_json, headers: { "Content-Type" => "application/json" }
    end
    assert_response :ok
  end
end
