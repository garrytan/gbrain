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

    event = EmailEvent.last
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
    assert_equal "bounced", EmailEvent.last.event_type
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
    event = EmailEvent.last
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
    assert_nil EmailEvent.last.user_id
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
    assert_equal "msg_abc_xyz", EmailEvent.last.webhook_id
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

    reply = UserReply.last
    assert_equal sent_email.id, reply.digest_email_id
    assert_equal sent_email.user_id, reply.user_id
    assert_equal "Great newsletter, thanks Garry!", reply.raw_body
    assert_equal "pending", reply.processing_status
    assert_equal "<inbound-test-1@mail.example.com>", reply.message_id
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

    reply = UserReply.last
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
    reply = UserReply.last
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
    reply = UserReply.last
    assert_nil reply.user_email_id
    assert_nil reply.user_id
    assert_equal "stranger@example.com", reply.from_email
    assert_equal "Who is this?", reply.raw_body
    assert_equal "needs_review", reply.inbox_status
    assert_not_nil reply.conversation_id  # self-assigned

    # Cold draft should exist
    draft = UserEmail.last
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

    reply = UserReply.last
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

    reply = UserReply.last
    assert_equal "Thanks for the welcome email!", reply.raw_body
    assert_equal "Thanks for the welcome email!", reply.extracted_body
    assert_equal sent_email.user_id, reply.user_id
  end

  test "inbound email falls back to html when text is empty" do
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

    reply = UserReply.last
    assert_equal "<p>Great article about housing!</p>", reply.raw_body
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
    reply = UserReply.last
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
    reply = UserReply.last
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
    reply = UserReply.last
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
    reply = UserReply.last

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

    reply = UserReply.last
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
    reply = UserReply.last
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
    reply = UserReply.last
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

    reply = UserReply.last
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
end
