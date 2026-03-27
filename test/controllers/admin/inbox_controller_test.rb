require "test_helper"

class Admin::InboxControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as @admin
  end

  test "index renders successfully" do
    get admin_inbox_index_path
    assert_response :success
    assert_select "[data-react-component='InboxQueue']"
  end

  test "index renders in fullscreen mode without sidebar" do
    get admin_inbox_index_path
    assert_response :success
    assert_select "body.admin-fullscreen"
    assert_select ".admin-fullscreen-bar"
    assert_select ".admin-fullscreen-bar a", text: /Back to Admin/
    assert_select ".admin-fullscreen-bar .page-title", text: "Inbox"
    assert_select ".admin-sidebar", false, "Sidebar should not render in fullscreen mode"
  end

  test "index returns JSON with paginated item list" do
    get admin_inbox_index_path(format: :json)
    assert_response :success

    data = JSON.parse(response.body)
    assert_kind_of Array, data["items"]
    assert_kind_of Hash, data["counts"]
    assert_kind_of Integer, data["page"]
    assert_kind_of Integer, data["pages"]
    assert_includes [true, false], data["has_more"]
  end

  test "index JSON items have correct shape" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Thanks Garry!", extracted_body: "Thanks Garry!",
      from_email: "verified@example.com", subject: "Re: Welcome!",
      to_addresses: ["email-#{email.id}@reply.garryslist.org"],
      cc_addresses: ["cc@example.com"],
      html_body: "<p>Thanks <b>Garry</b>!</p>",
      message_id: "<item-shape@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )

    get admin_inbox_index_path(format: :json)
    assert_response :success

    data = JSON.parse(response.body)
    item = data["items"].find { |i| i["id"] == email.conversation_id }
    assert_not_nil item, "Conversation should appear in items list"

    assert_kind_of String, item["label"]
    assert_kind_of String, item["sub_label"]
    assert_kind_of String, item["status"]
    assert_kind_of String, item["latest_at"]
  end

  test "conversation detail returns full conversation data" do
    user = users(:verified_user)

    user.create_applicant_screening!(
      screening_status: "completed",
      affinity_score: 45,
      admin_summary: "SF teacher, moderate Dem.",
      flags: [],
      profile_snapshot: {}
    )

    user.social_connections.create!(provider: "x", uid: "x_99", username: "sfteacher", verified_at: Time.current)
    user.memories.create!(memory_type: "fact", category: "personal", content: "Lives in the Sunset district", confidence: 85)

    # Create email + reply with needs_review status
    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi there", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    reply = UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Thanks Garry!", extracted_body: "Thanks Garry!",
      from_email: "verified@example.com", subject: "Re: Welcome!",
      to_addresses: ["email-#{email.id}@reply.garryslist.org"],
      cc_addresses: ["cc@example.com"],
      html_body: "<p>Thanks <b>Garry</b>!</p>",
      message_id: "<conv-test@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )

    # Create response email
    response_email = UserEmail.create!(
      user: user, email_type: "response", status: "generated",
      generated_body: "Great to have you.", generated_at: Time.current,
      in_response_to_reply: reply, conversation_id: email.id
    )

    get conversation_admin_inbox_index_path(format: :json, id: email.conversation_id)
    assert_response :success

    conv = JSON.parse(response.body)

    # Conversation-level fields
    assert_equal email.conversation_id, conv["conversation_id"]
    assert_not_nil conv["latest_at"]
    assert_equal "Re: Welcome!", conv["subject"]
    assert_equal true, conv["has_needs_review"]
    assert_kind_of String, conv["status"]

    # User context
    u = conv["user"]
    assert_equal user.id, u["id"]
    assert_kind_of String, u["name"]
    assert_equal 45, u["affinity_score"]
    assert_equal "SF teacher, moderate Dem.", u["admin_summary"]
    assert_kind_of Array, u["social_connections"]
    assert_kind_of Array, u["memories"]

    # Messages: outbound email + inbound reply + draft
    msgs = conv["messages"]
    assert msgs.length >= 2, "Should have at least outbound + inbound messages"

    outbound = msgs.find { |m| m["direction"] == "outbound" }
    assert_not_nil outbound
    assert_equal "garry@mail.localhost", outbound["from"]
    assert_equal "welcome", outbound["email_type"]

    inbound = msgs.find { |m| m["direction"] == "inbound" }
    assert_not_nil inbound
    assert_equal "verified@example.com", inbound["from"]
    assert_equal ["email-#{email.id}@reply.garryslist.org"], inbound["to"]
    assert_equal ["cc@example.com"], inbound["cc"]
    assert_equal "Thanks Garry!", inbound["body"]
    assert_equal "needs_review", inbound["inbox_status"]

    # HTML body should be sanitized
    assert_not_nil inbound["html_body"]
    assert_includes inbound["html_body"], "<p>"
    assert_includes inbound["html_body"], "<b>"

    draft = msgs.find { |m| m["direction"] == "draft" }
    assert_not_nil draft
    assert_equal "Great to have you.", draft["body"]
    assert_equal "generated", draft["status"]
    assert_equal response_email.id, draft["response_id"]

    # Default recipient fields derived from inbound reply
    assert_equal ["verified@example.com"], draft["default_to"]
    assert_equal ["cc@example.com"], draft["default_cc"]
    assert_equal "Re: Re: Welcome!", draft["default_subject"]
  end

  # ─── Reply All CC ──────────────────────────────────────────────

  test "default_cc includes third-party from both TO and CC (Reply All)" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Test", generated_body: "Hi", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    reply = UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Hey!", from_email: "sender@example.com",
      to_addresses: ["email-#{email.id}@reply.garryslist.org", "alice@other.com"],
      cc_addresses: ["bob@third.com"],
      message_id: "<replyall-1@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )
    UserEmail.create!(
      user: user, email_type: "response", status: "generated",
      generated_body: "Reply", in_response_to_reply: reply,
      conversation_id: email.id
    )

    get conversation_admin_inbox_index_path(format: :json, id: email.conversation_id)
    conv = JSON.parse(response.body)
    draft = conv["messages"].find { |m| m["direction"] == "draft" }

    assert_equal [user.email_address], draft["default_to"]
    cc = draft["default_cc"]
    assert_includes cc, "alice@other.com"
    assert_includes cc, "bob@third.com"
    refute cc.any? { |a| a.include?("garryslist") }, "garryslist addresses should be filtered"
  end

  test "default_cc excludes sender even when sender appears in TO and CC" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Test", generated_body: "Hi", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    reply = UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Hey!", from_email: "sender@example.com",
      to_addresses: ["sender@example.com", "alice@other.com"],
      cc_addresses: ["Sender@Example.com", "bob@third.com"],
      message_id: "<replyall-2@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )
    UserEmail.create!(
      user: user, email_type: "response", status: "generated",
      generated_body: "Reply", in_response_to_reply: reply,
      conversation_id: email.id
    )

    get conversation_admin_inbox_index_path(format: :json, id: email.conversation_id)
    conv = JSON.parse(response.body)
    draft = conv["messages"].find { |m| m["direction"] == "draft" }

    cc = draft["default_cc"]
    assert_equal 2, cc.size
    refute cc.any? { |a| a.downcase == "sender@example.com" }
  end

  test "default_cc handles nil to_addresses and cc_addresses" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Test", generated_body: "Hi", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    reply = UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Hey!", from_email: "sender@example.com",
      to_addresses: nil, cc_addresses: nil,
      message_id: "<replyall-nil@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )
    UserEmail.create!(
      user: user, email_type: "response", status: "generated",
      generated_body: "Reply", in_response_to_reply: reply,
      conversation_id: email.id
    )

    get conversation_admin_inbox_index_path(format: :json, id: email.conversation_id)
    conv = JSON.parse(response.body)
    draft = conv["messages"].find { |m| m["direction"] == "draft" }

    assert_equal [], draft["default_cc"]
  end

  # ─── filters ──────────────────────────────────────────────────

  test "index filter=all returns all conversations with replies" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    UserReply.create!(
      user_email: email, user: user, inbox_status: "responded",
      raw_body: "Old reply", from_email: "verified@example.com",
      message_id: "<all-filter@mail.example.com>", processing_status: "processed",
      received_at: 2.days.ago
    )

    # With default filter (needs_review), responded reply shouldn't appear
    get admin_inbox_index_path(format: :json)
    data = JSON.parse(response.body)
    assert data["items"].none? { |i| i["id"] == email.conversation_id },
      "Responded reply should not appear in needs_review filter"

    # With filter=all, it should appear
    get admin_inbox_index_path(format: :json, filter: "all")
    data = JSON.parse(response.body)
    item = data["items"].find { |i| i["id"] == email.conversation_id }
    assert_not_nil item, "Responded reply should appear in all filter"
  end

  test "index filter=sent returns responded conversations" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    UserReply.create!(
      user_email: email, user: user, inbox_status: "responded",
      raw_body: "Thanks!", from_email: "verified@example.com",
      message_id: "<sent-filter@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )

    get admin_inbox_index_path(format: :json, filter: "sent")
    data = JSON.parse(response.body)
    item = data["items"].find { |i| i["id"] == email.conversation_id }
    assert_not_nil item, "Responded conversation should appear in sent filter"
  end

  test "index filter=skipped returns skipped conversations" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    UserReply.create!(
      user_email: email, user: user, inbox_status: "skipped",
      raw_body: "Spam!", from_email: "verified@example.com",
      message_id: "<skipped-filter@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )

    get admin_inbox_index_path(format: :json, filter: "skipped")
    data = JSON.parse(response.body)
    item = data["items"].find { |i| i["id"] == email.conversation_id }
    assert_not_nil item, "Skipped conversation should appear in skipped filter"

    # Should NOT appear in needs_review (skipped now excluded)
    get admin_inbox_index_path(format: :json)
    data = JSON.parse(response.body)
    assert data["items"].none? { |i| i["id"] == email.conversation_id },
      "Skipped conversation should not appear in needs_review filter"
  end

  # ─── Counts ──────────────────────────────────────────────────

  test "index JSON includes counts with correct keys" do
    user = users(:verified_user)

    # Create a needs_review conversation
    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Hello!", from_email: "verified@example.com",
      message_id: "<counts-test@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )

    get admin_inbox_index_path(format: :json)
    data = JSON.parse(response.body)

    counts = data["counts"]
    assert_not_nil counts, "Response should include counts"
    %w[needs_review approved skipped sending sent failed all].each do |key|
      assert counts.key?(key), "Counts should include '#{key}'"
      assert_kind_of Integer, counts[key]
    end

    assert counts["all"] >= 1, "All count should be at least 1"
    assert counts["needs_review"] >= 1, "needs_review count should be at least 1"
  end

  # ─── Pagination ──────────────────────────────────────────────

  test "index JSON includes pagination metadata" do
    get admin_inbox_index_path(format: :json)
    data = JSON.parse(response.body)

    assert_kind_of Integer, data["page"]
    assert_kind_of Integer, data["pages"]
    assert_includes [true, false], data["has_more"]
    assert_equal 1, data["page"]
    assert data["pages"] >= 1
  end

  # ─── Skip re-entry tests ────────────────────────────────

  test "new reply on skipped conversation makes it appear in needs_review" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi", generated_at: 2.days.ago, sent_at: 2.days.ago
    )
    # Old reply that was skipped
    UserReply.create!(
      user_email: email, user: user, inbox_status: "skipped",
      raw_body: "Not interested", from_email: "verified@example.com",
      message_id: "<skip-old@mail.example.com>", processing_status: "processed",
      received_at: 2.hours.ago
    )
    # New reply with needs_review (simulates webhook creating a new UserReply)
    UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Actually, I changed my mind!", from_email: "verified@example.com",
      message_id: "<skip-new@mail.example.com>", processing_status: "processed",
      received_at: 30.minutes.ago
    )

    get admin_inbox_index_path(format: :json)
    data = JSON.parse(response.body)
    item = data["items"].find { |i| i["id"] == email.conversation_id }
    assert_not_nil item, "Conversation with new needs_review reply should appear in To Review"
  end

  test "new reply after responded conversation reappears in needs_review" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi", generated_at: 2.days.ago, sent_at: 2.days.ago
    )
    # Old reply that was responded
    UserReply.create!(
      user_email: email, user: user, inbox_status: "responded",
      raw_body: "Thanks!", from_email: "verified@example.com",
      message_id: "<responded-old@mail.example.com>", processing_status: "processed",
      received_at: 2.hours.ago
    )
    # New follow-up reply
    UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "One more question...", from_email: "verified@example.com",
      message_id: "<responded-new@mail.example.com>", processing_status: "processed",
      received_at: 30.minutes.ago
    )

    get admin_inbox_index_path(format: :json)
    data = JSON.parse(response.body)
    item = data["items"].find { |i| i["id"] == email.conversation_id }
    assert_not_nil item, "Conversation with new reply should reappear in To Review"
  end

  # ─── Multi-reply filtering (latest reply wins) ──────────────

  test "conversation with old needs_review and newer skipped reply appears only in skipped filter" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi", generated_at: 2.days.ago, sent_at: 2.days.ago
    )
    # Old reply: needs_review (never acted on)
    UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Question", from_email: "verified@example.com",
      message_id: "<multi-old-nr@mail.example.com>", processing_status: "processed",
      received_at: 2.hours.ago
    )
    # Newer reply: skipped (this is the LATEST)
    UserReply.create!(
      user_email: email, user: user, inbox_status: "skipped",
      raw_body: "Nevermind", from_email: "verified@example.com",
      message_id: "<multi-new-skip@mail.example.com>", processing_status: "processed",
      received_at: 30.minutes.ago
    )

    # Should NOT appear in To Review (latest reply is skipped)
    get admin_inbox_index_path(format: :json)
    data = JSON.parse(response.body)
    assert data["items"].none? { |i| i["id"] == email.conversation_id },
      "Conversation with latest reply skipped should NOT appear in To Review"

    # SHOULD appear in skipped filter
    get admin_inbox_index_path(format: :json, filter: "skipped")
    data = JSON.parse(response.body)
    item = data["items"].find { |i| i["id"] == email.conversation_id }
    assert_not_nil item, "Conversation should appear in skipped filter based on latest reply"
  end

  test "conversation with old responded and newer needs_review reply appears in To Review not Sent" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi", generated_at: 2.days.ago, sent_at: 2.days.ago
    )
    # Old reply: responded (already handled)
    UserReply.create!(
      user_email: email, user: user, inbox_status: "responded",
      raw_body: "Thanks!", from_email: "verified@example.com",
      message_id: "<multi-old-resp@mail.example.com>", processing_status: "processed",
      received_at: 2.hours.ago
    )
    # Newer reply: needs_review (new follow-up)
    UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Wait, one more question", from_email: "verified@example.com",
      message_id: "<multi-new-nr@mail.example.com>", processing_status: "processed",
      received_at: 30.minutes.ago
    )

    # Should appear in To Review (latest reply is needs_review)
    get admin_inbox_index_path(format: :json)
    data = JSON.parse(response.body)
    item = data["items"].find { |i| i["id"] == email.conversation_id }
    assert_not_nil item, "Should appear in To Review based on latest reply"

    # Should NOT appear in sent
    get admin_inbox_index_path(format: :json, filter: "sent")
    data = JSON.parse(response.body)
    assert data["items"].none? { |i| i["id"] == email.conversation_id },
      "Should NOT appear in Sent when latest reply is needs_review"
  end

  test "conversation endpoint sanitizes html_body" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Test", from_email: "verified@example.com",
      html_body: '<p>Safe</p><script>alert("xss")</script><iframe src="evil"></iframe>',
      message_id: "<sanitize-test@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )

    get conversation_admin_inbox_index_path(format: :json, id: email.conversation_id)
    conv = JSON.parse(response.body)
    inbound = conv["messages"].find { |m| m["direction"] == "inbound" }

    assert_includes inbound["html_body"], "<p>Safe</p>"
    refute_includes inbound["html_body"], "<script>"
    refute_includes inbound["html_body"], "<iframe>"
  end

  # ─── Apple Mail HTML body promotion ──────────────────────

  test "conversation endpoint promotes HTML-in-body to html_body for old records" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    # Simulate old record: html_body is nil, but body contains raw HTML (pre-migration)
    UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: '<div style="font-family: Helvetica;"><p>Hello from Apple Mail!</p></div>',
      extracted_body: '<div style="font-family: Helvetica;"><p>Hello from Apple Mail!</p></div>',
      html_body: nil,
      from_email: "verified@example.com",
      message_id: "<old-html-body@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )

    get conversation_admin_inbox_index_path(format: :json, id: email.conversation_id)
    conv = JSON.parse(response.body)
    inbound = conv["messages"].find { |m| m["direction"] == "inbound" }

    # html_body should be promoted from body since it looks like HTML
    assert_not_nil inbound["html_body"]
    assert_includes inbound["html_body"], "<p>"
    assert_includes inbound["html_body"], "Hello from Apple Mail!"
  end

  test "conversation endpoint does not promote plain text to html_body" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Just a normal text reply, no HTML here.",
      extracted_body: "Just a normal text reply, no HTML here.",
      html_body: nil,
      from_email: "verified@example.com",
      message_id: "<plain-text@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )

    get conversation_admin_inbox_index_path(format: :json, id: email.conversation_id)
    conv = JSON.parse(response.body)
    inbound = conv["messages"].find { |m| m["direction"] == "inbound" }

    assert_nil inbound["html_body"]
  end

  test "conversation endpoint handles nil screening and nil response gracefully" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Hello!", from_email: "verified@example.com",
      message_id: "<noscreen@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )

    get conversation_admin_inbox_index_path(format: :json, id: email.conversation_id)
    conv = JSON.parse(response.body)

    assert_nil conv["user"]["affinity_score"]
    assert_nil conv["user"]["admin_summary"]
    assert_kind_of Array, conv["user"]["social_connections"]
    assert_kind_of Array, conv["user"]["memories"]

    # No draft message
    drafts = conv["messages"].select { |m| m["direction"] == "draft" }
    assert_equal 0, drafts.length
  end

  # ─── delivery_events ────────────────────────────────────────────

  test "conversation endpoint includes delivery_events for sent outbound emails" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi",
      generated_at: 1.day.ago, sent_at: 1.day.ago,
      sent_message_id: "re_inbox_delivery_test"
    )
    UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Thanks!", from_email: "verified@example.com",
      message_id: "<delivery-events-test@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )

    # Create delivery events
    EmailEvent.create!(resend_email_id: "re_inbox_delivery_test", event_type: "delivered", email_address: user.email_address, created_at: 23.hours.ago)
    EmailEvent.create!(resend_email_id: "re_inbox_delivery_test", event_type: "opened", email_address: user.email_address, created_at: 22.hours.ago)

    get conversation_admin_inbox_index_path(format: :json, id: email.conversation_id)
    conv = JSON.parse(response.body)

    outbound = conv["messages"].find { |m| m["direction"] == "outbound" }
    assert_not_nil outbound["delivery_events"], "Outbound message should include delivery_events"
    assert_equal 2, outbound["delivery_events"].length
    assert_equal "delivered", outbound["delivery_events"][0]["event_type"]
    assert_equal "opened", outbound["delivery_events"][1]["event_type"]
  end

  test "conversation endpoint omits delivery_events for emails without sent_message_id" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi",
      generated_at: 1.day.ago, sent_at: 1.day.ago
      # No sent_message_id
    )
    UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Thanks!", from_email: "verified@example.com",
      message_id: "<no-delivery-events@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )

    get conversation_admin_inbox_index_path(format: :json, id: email.conversation_id)
    conv = JSON.parse(response.body)

    outbound = conv["messages"].find { |m| m["direction"] == "outbound" }
    # Should not have delivery_events key when no sent_message_id
    assert_nil outbound["delivery_events"]
  end

  # ─── conversation endpoint 404 ───────────────────────────────

  test "conversation endpoint returns 404 for unknown conversation" do
    get conversation_admin_inbox_index_path(format: :json, id: 999999)
    assert_response :not_found

    data = JSON.parse(response.body)
    assert_equal "Not found", data["error"]
  end

  # ─── send_queued ─────────────────────────────────────────────────

  test "send_queued sends all approved responses via batch sender" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    reply = UserReply.create!(
      user_email: email, user: user, inbox_status: "approved",
      raw_body: "Thanks!", from_email: "verified@example.com",
      message_id: "<send-q-test@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )
    resp = UserEmail.create!(
      user: user, email_type: "response", status: "approved",
      generated_body: "Great!", in_response_to_reply: reply,
      conversation_id: email.id, approved_at: Time.current
    )

    batch_results = { sent: 1, failed: 0, skipped: 0, errors: [] }
    ResendBatchSender.any_instance.stubs(:send_batch!).returns(batch_results)

    post send_queued_admin_inbox_index_path, as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal 1, data["sent"]
  end

  test "send_queued with no approved responses returns sent 0" do
    batch_results = { sent: 0, failed: 0, skipped: 0, errors: [] }
    ResendBatchSender.any_instance.stubs(:send_batch!).returns(batch_results)

    post send_queued_admin_inbox_index_path, as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal 0, data["sent"]
  end

  test "send_queued returns 409 when advisory lock is held" do
    # Simulate another process holding the advisory lock
    ActiveRecord::Base.connection.stubs(:select_value).with(
      "SELECT pg_try_advisory_lock(#{Admin::InboxController::INBOX_SEND_LOCK_KEY})"
    ).returns(false)

    post send_queued_admin_inbox_index_path, as: :json
    assert_response :conflict
    data = JSON.parse(response.body)
    assert_equal "Send already in progress", data["error"]
  end

  # ─── rewrites ──────────────────────────────────────────────────

  test "rewrites renders successfully" do
    get rewrites_admin_inbox_index_path
    assert_response :success
    assert_select "h1", "Rewrites"
  end

  test "show renders user thread" do
    user = users(:verified_user)
    get admin_inbox_path(user)
    assert_response :success
  end

  # ─── skip_reply ──────────────────────────────────────────────────

  test "skip_reply marks reply as skipped" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    reply = UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Thanks!", from_email: "verified@example.com",
      message_id: "<skip-reply-test@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )

    post skip_reply_admin_inbox_index_path, params: { reply_id: reply.id }, as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "skipped", data["status"]

    reply.reload
    assert_equal "skipped", reply.inbox_status
    assert reply.admin_read_at.present?
  end

  # ─── unskip_reply ───────────────────────────────────────────────

  test "unskip_reply sets reply back to needs_review" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    reply = UserReply.create!(
      user_email: email, user: user, inbox_status: "skipped",
      raw_body: "Thanks!", from_email: "verified@example.com",
      message_id: "<unskip-reply-test@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )

    post unskip_reply_admin_inbox_index_path, params: { reply_id: reply.id }, as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "unskipped", data["status"]

    reply.reload
    assert_equal "needs_review", reply.inbox_status
  end

  # ─── generate_response ──────────────────────────────────────────

  test "generate_response queues ProcessUserReplyJob for pending reply" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    reply = UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Question about membership", from_email: "verified@example.com",
      message_id: "<gen-resp-pending@mail.example.com>", processing_status: "pending",
      received_at: 1.hour.ago
    )

    ProcessUserReplyJob.expects(:perform_later).with(reply.id).once
    GenerateResponseJob.expects(:perform_later).never

    post generate_response_admin_inbox_index_path, params: { reply_id: reply.id }, as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "generating", data["status"]
  end

  test "generate_response queues GenerateResponseJob directly for already-processed reply" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    reply = UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Question about membership", from_email: "verified@example.com",
      message_id: "<gen-resp-processed@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )

    ProcessUserReplyJob.expects(:perform_later).never
    GenerateResponseJob.expects(:perform_later).with(reply.id).once

    post generate_response_admin_inbox_index_path, params: { reply_id: reply.id }, as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "generating", data["status"]
  end

  test "generate_response returns already_exists when draft exists" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    reply = UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Thanks!", from_email: "verified@example.com",
      message_id: "<gen-resp-exists@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )
    resp = UserEmail.create!(
      user: user, email_type: "response", status: "generated",
      generated_body: "Great!", in_response_to_reply: reply,
      conversation_id: email.id
    )

    ProcessUserReplyJob.expects(:perform_later).never

    post generate_response_admin_inbox_index_path, params: { reply_id: reply.id }, as: :json
    assert_response :unprocessable_entity

    data = JSON.parse(response.body)
    assert_equal "already_exists", data["status"]
    assert_equal resp.id, data["response_id"]
  end

  test "requires admin" do
    sign_out
    get admin_inbox_index_path
    assert_response :redirect
  end

  # ─── Article Idea Detail ──────────────────────────────────────

  test "article_idea_detail returns idea data with user context" do
    idea = article_ideas(:enriched_unread_idea)
    user = idea.user

    user.create_applicant_screening!(
      screening_status: "completed",
      affinity_score: 72,
      admin_summary: "Active admin user",
      flags: [],
      profile_snapshot: {}
    )

    get article_idea_detail_admin_inbox_index_path(format: :json, id: idea.id)
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal idea.id, data["id"]
    assert_equal idea.body, data["body"]
    assert_equal "enriched", data["status"]
    assert_not_nil data["enrichment_data"]
    assert_not_nil data["created_at"]

    # User context
    u = data["user"]
    assert_equal user.id, u["id"]
    assert_kind_of String, u["name"]
    assert_equal 72, u["affinity_score"]
    assert_equal "Active admin user", u["admin_summary"]
  end

  test "article_idea_detail sets admin_read_at on first view" do
    idea = article_ideas(:enriched_unread_idea)
    assert_nil idea.admin_read_at

    get article_idea_detail_admin_inbox_index_path(format: :json, id: idea.id)
    assert_response :success

    idea.reload
    assert_not_nil idea.admin_read_at
  end

  test "article_idea_detail does not overwrite existing admin_read_at" do
    idea = article_ideas(:enriched_read_idea)
    original_read_at = idea.admin_read_at

    get article_idea_detail_admin_inbox_index_path(format: :json, id: idea.id)
    assert_response :success

    idea.reload
    # Should not have changed since admin_read_at was already set
    assert_in_delta original_read_at.to_f, idea.admin_read_at.to_f, 1.0
  end

  test "article_idea_detail includes past_ideas_count" do
    idea = article_ideas(:enriched_idea) # belongs to verified_user
    # verified_user has multiple ideas in fixtures

    get article_idea_detail_admin_inbox_index_path(format: :json, id: idea.id)
    assert_response :success

    data = JSON.parse(response.body)
    assert_kind_of Integer, data["user"]["past_ideas_count"]
    # verified_user has many ideas, at least some besides this one
    assert data["user"]["past_ideas_count"] >= 1
  end

  test "article_idea_detail includes post data when idea has generated post" do
    idea = article_ideas(:generated_idea)

    get article_idea_detail_admin_inbox_index_path(format: :json, id: idea.id)
    assert_response :success

    data = JSON.parse(response.body)
    assert_not_nil data["post_id"]
    assert_not_nil data["post_title"]
  end

  test "article_idea_detail returns 404 for unknown idea" do
    get article_idea_detail_admin_inbox_index_path(format: :json, id: 999999)
    assert_response :not_found
  end

  # ─── Skip Article Idea ──────────────────────────────────────

  test "skip_article_idea marks idea as skipped" do
    idea = article_ideas(:enriched_idea)

    post skip_article_idea_admin_inbox_index_path, params: { id: idea.id }, as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "skipped", data["status"]

    idea.reload
    assert_equal "skipped", idea.status
    assert_not_nil idea.admin_read_at
  end

  test "skip_article_idea works on pending idea" do
    idea = article_ideas(:pending_idea)

    post skip_article_idea_admin_inbox_index_path, params: { id: idea.id }, as: :json
    assert_response :success

    idea.reload
    assert_equal "skipped", idea.status
  end

  # ─── Unskip Article Idea ────────────────────────────────────

  test "unskip_article_idea sets idea back to enriching and re-enqueues job" do
    idea = article_ideas(:skipped_idea)

    ArticleIdeaEnrichmentJob.expects(:perform_later).with(idea.id).once

    post unskip_article_idea_admin_inbox_index_path, params: { id: idea.id }, as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "unskipped", data["status"]

    idea.reload
    assert_equal "enriching", idea.status
  end

  # ─── Generate From Idea ─────────────────────────────────────

  test "generate_from_idea creates post and links idea" do
    idea = article_ideas(:enriched_idea)

    # Stub both jobs that PostCreationService may enqueue
    PostReingestJob.stubs(:perform_later)
    PostRegenerationJob.stubs(:perform_later)

    post generate_from_idea_admin_inbox_index_path, params: { id: idea.id }, as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "generating", data["status"]
    assert_not_nil data["post_id"]

    idea.reload
    assert_equal "generating", idea.status
    assert_equal data["post_id"], idea.post_id
  end

  test "generate_from_idea passes selected URLs to prompt" do
    idea = article_ideas(:enriched_idea)

    PostReingestJob.stubs(:perform_later)
    PostRegenerationJob.stubs(:perform_later)

    post generate_from_idea_admin_inbox_index_path, params: {
      id: idea.id,
      selected_urls: ["https://example.com/article1", "https://example.com/article2"]
    }, as: :json
    assert_response :success

    data = JSON.parse(response.body)
    created_post = Post.find(data["post_id"])

    assert_includes created_post.user_prompt, idea.body
    assert_includes created_post.user_prompt, "https://example.com/article1"
    assert_includes created_post.user_prompt, "https://example.com/article2"
  end

  test "generate_from_idea passes tier to PostCreationService" do
    idea = article_ideas(:enriched_idea)

    PostReingestJob.stubs(:perform_later)
    # Expect lfg tier → max_thinking
    PostRegenerationJob.expects(:perform_later).with(anything, thinking_mode: "max_thinking", skip_discovery: false).once

    post generate_from_idea_admin_inbox_index_path, params: {
      id: idea.id,
      tier: "lfg"
    }, as: :json
    assert_response :success
  end

  # ─── Double-generate guard ──────────────────────────────────

  test "generate_from_idea returns already_generating if idea is generating" do
    idea = article_ideas(:generating_idea)

    PostCreationService.expects(:new).never

    post generate_from_idea_admin_inbox_index_path, params: { id: idea.id }, as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "already_generating", data["status"]
    assert_equal idea.post_id, data["post_id"]
  end

  test "generate_from_idea returns already_generating if idea is generated" do
    idea = article_ideas(:generated_idea)

    PostCreationService.expects(:new).never

    post generate_from_idea_admin_inbox_index_path, params: { id: idea.id }, as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "already_generating", data["status"]
  end

  # ─── Article ideas in inbox index ───────────────────────────

  test "inbox index JSON includes article idea items" do
    get admin_inbox_index_path(format: :json)
    assert_response :success

    data = JSON.parse(response.body)
    idea_items = data["items"].select { |i| i["type"] == "article_idea" }

    # We have fixture ideas in various states; at least some should appear in needs_review
    assert idea_items.any?, "Should have article idea items in inbox"

    idea_item = idea_items.first
    assert idea_item["id"].start_with?("idea_"), "Idea item ID should be prefixed with idea_"
    assert_equal "article_idea", idea_item["type"]
    assert_kind_of String, idea_item["label"]
    assert_kind_of String, idea_item["sub_label"]
    assert_kind_of String, idea_item["status"]
    assert_kind_of String, idea_item["latest_at"]
  end

  test "inbox index counts include article ideas" do
    get admin_inbox_index_path(format: :json)
    assert_response :success

    data = JSON.parse(response.body)
    counts = data["counts"]

    # Our fixtures include ideas in various states
    assert counts["all"] > 0
    assert counts["needs_review"] > 0
  end

  test "inbox index filter=skipped includes skipped article ideas" do
    get admin_inbox_index_path(format: :json, filter: "skipped")
    assert_response :success

    data = JSON.parse(response.body)
    idea_items = data["items"].select { |i| i["type"] == "article_idea" }
    skipped = idea_items.select { |i| i["status"] == "skipped" }
    assert skipped.any?, "Should have skipped article ideas in skipped filter"
  end

  test "inbox index filter=sent includes generated article ideas" do
    get admin_inbox_index_path(format: :json, filter: "sent")
    assert_response :success

    data = JSON.parse(response.body)
    idea_items = data["items"].select { |i| i["type"] == "article_idea" }
    sent = idea_items.select { |i| i["status"] == "sent" }
    assert sent.any?, "Should have generated (sent) article ideas in sent filter"
  end

  test "idea with rejected post does not appear in needs_review inbox" do
    idea = article_ideas(:generating_idea)
    idea.post.update_columns(article_idea_id: idea.id) # link both sides
    idea.post.reject!
    idea.reload
    assert_equal "skipped", idea.status

    get admin_inbox_index_path(format: :json)
    assert_response :success

    data = JSON.parse(response.body)
    idea_items = data["items"].select { |i| i["type"] == "article_idea" }
    idea_ids = idea_items.map { |i| i["id"] }
    refute_includes idea_ids, "idea_#{idea.id}", "Rejected-post idea should not appear in needs_review"
  end

  # ─── Non-admin rejected ─────────────────────────────────────

  test "non-admin cannot access article_idea_detail" do
    sign_out
    get article_idea_detail_admin_inbox_index_path(format: :json, id: article_ideas(:enriched_idea).id)
    assert_response :redirect
  end

  test "non-admin cannot skip article idea" do
    sign_out
    post skip_article_idea_admin_inbox_index_path, params: { id: article_ideas(:enriched_idea).id }, as: :json
    assert_response :redirect
  end

  test "non-admin cannot generate from idea" do
    sign_out
    post generate_from_idea_admin_inbox_index_path, params: { id: article_ideas(:enriched_idea).id }, as: :json
    assert_response :redirect
  end

  # ─── create_reminder ──────────────────────────────────────────

  test "create_reminder success creates reminder email and queues GenerateReminderJob" do
    user = users(:verified_user)

    # Build a sent response email (the source for the reminder)
    source_email = UserEmail.create!(
      user: user, email_type: "response", status: "sent",
      generated_body: "Thanks for writing in!", generated_subject: "Re: Housing update",
      generated_at: 3.days.ago, sent_at: 3.days.ago,
      final_to: ["verified@example.com"],
      final_cc: ["cc@example.com"]
    )
    reply = UserReply.create!(
      user_email: source_email, user: user, inbox_status: "responded",
      raw_body: "Thanks!", extracted_body: "Thanks!",
      from_email: "verified@example.com",
      message_id: "<reminder-test@mail.example.com>", processing_status: "processed",
      received_at: 4.days.ago
    )
    source_email.update!(in_response_to_reply: reply)

    GenerateReminderJob.expects(:perform_later).once

    assert_difference "UserEmail.where(email_type: 'reminder').count", 1 do
      post create_reminder_admin_inbox_index_path,
        params: { response_email_id: source_email.id }, as: :json
    end
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "generating", data["status"]
    assert_not_nil data["reminder_id"]
    assert_equal ["verified@example.com"], data["default_to"]
    assert_kind_of Array, data["default_cc"]

    reminder = UserEmail.find(data["reminder_id"])
    assert_equal "reminder", reminder.email_type
    assert_equal "generating", reminder.status
    assert_equal source_email.id, reminder.reminder_for_email_id
    assert_equal source_email.conversation_id, reminder.conversation_id
  end

  test "create_reminder rejects non-sent source email" do
    user = users(:verified_user)

    source_email = UserEmail.create!(
      user: user, email_type: "response", status: "generated",
      generated_body: "Draft response", generated_subject: "Re: Test",
      generated_at: 1.day.ago
    )

    GenerateReminderJob.expects(:perform_later).never

    post create_reminder_admin_inbox_index_path,
      params: { response_email_id: source_email.id }, as: :json
    assert_response :unprocessable_entity

    data = JSON.parse(response.body)
    assert_includes data["error"], "sent"
  end

  test "create_reminder rejects when active reminder draft exists" do
    user = users(:verified_user)

    source_email = UserEmail.create!(
      user: user, email_type: "response", status: "sent",
      generated_body: "Thanks!", generated_subject: "Re: Test",
      generated_at: 3.days.ago, sent_at: 3.days.ago
    )
    # Create an existing active reminder for this source
    UserEmail.create!(
      user: user, email_type: "reminder", status: "generating",
      reminder_for_email_id: source_email.id,
      conversation_id: source_email.conversation_id
    )

    GenerateReminderJob.expects(:perform_later).never

    post create_reminder_admin_inbox_index_path,
      params: { response_email_id: source_email.id }, as: :json
    assert_response :unprocessable_entity

    data = JSON.parse(response.body)
    assert_equal "already_exists", data["status"]
    assert_not_nil data["reminder_id"]
  end

  # ─── Blocked user auto-skip ─────────────────────────────────

  test "blocked user conversations show as skipped in inbox" do
    blocked = users(:blocked_user)

    # Create a conversation with a reply from the blocked user
    email = UserEmail.create!(
      user: blocked, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi",
      generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    UserReply.create!(
      user_email: email, user: blocked, inbox_status: "needs_review",
      raw_body: "Hello!", from_email: blocked.email_address,
      message_id: "<blocked-conv-test@mail.example.com>",
      processing_status: "processed", received_at: 1.hour.ago
    )

    get admin_inbox_index_path(format: :json)
    assert_response :success

    data = JSON.parse(response.body)

    # The blocked user's conversation should not appear in needs_review (default filter)
    conv_items = data["items"].select { |i| i["type"] == "conversation" }
    blocked_items = conv_items.select { |i| i["label"]&.include?(blocked.name) || i["sub_label"]&.include?(blocked.email_address) }
    assert_empty blocked_items, "Blocked user conversations should not appear in needs_review"
  end

  test "needs_review_count excludes blocked users" do
    blocked = users(:blocked_user)

    # Create a conversation reply from blocked user
    email = UserEmail.create!(
      user: blocked, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi",
      generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    UserReply.create!(
      user_email: email, user: blocked, inbox_status: "needs_review",
      raw_body: "Hello!", from_email: blocked.email_address,
      message_id: "<blocked-count-test@mail.example.com>",
      processing_status: "processed", received_at: 1.hour.ago
    )

    # Also create an article idea from blocked user
    ArticleIdea.create!(user: blocked, body: "Blocked idea", status: "enriched")

    count_with_blocked = Admin::InboxController.needs_review_count

    # Unblock and recount — should increase
    blocked.update_column(:blocked_at, nil)
    count_without_blocked = Admin::InboxController.needs_review_count

    assert count_without_blocked > count_with_blocked,
      "needs_review_count should increase after unblocking (was #{count_with_blocked}, now #{count_without_blocked})"
  end

  test "blocked user article ideas show as skipped in inbox" do
    blocked = users(:blocked_user)
    idea = ArticleIdea.create!(user: blocked, body: "Blocked user idea", status: "enriched")

    # Should not appear in needs_review
    get admin_inbox_index_path(format: :json)
    data = JSON.parse(response.body)
    idea_items = data["items"].select { |i| i["type"] == "article_idea" }
    blocked_ideas = idea_items.select { |i| i["id"] == "idea_#{idea.id}" }
    assert_empty blocked_ideas, "Blocked user article ideas should not appear in needs_review"

    # Should appear in skipped filter with status "skipped"
    get admin_inbox_index_path(format: :json, filter: "skipped")
    data = JSON.parse(response.body)
    idea_items = data["items"].select { |i| i["type"] == "article_idea" }
    blocked_ideas = idea_items.select { |i| i["id"] == "idea_#{idea.id}" }
    assert_equal 1, blocked_ideas.length, "Blocked user article ideas should appear in skipped filter"
    assert_equal "skipped", blocked_ideas.first["status"]
  end

  test "article idea detail is viewable for blocked user ideas" do
    blocked = users(:blocked_user)
    idea = ArticleIdea.create!(user: blocked, body: "Blocked idea", status: "enriched")

    # article_idea_detail should still work (admins need to view for debugging)
    get article_idea_detail_admin_inbox_index_path(format: :json, id: idea.id)
    assert_response :success
  end

  test "article idea action endpoints return 404 for blocked user ideas" do
    blocked = users(:blocked_user)
    idea = ArticleIdea.create!(user: blocked, body: "Blocked idea", status: "enriched")

    # skip_article_idea
    post skip_article_idea_admin_inbox_index_path(id: idea.id), as: :json
    assert_response :not_found

    # unskip_article_idea
    post unskip_article_idea_admin_inbox_index_path(id: idea.id), as: :json
    assert_response :not_found

    # generate_from_idea
    post generate_from_idea_admin_inbox_index_path(id: idea.id), as: :json
    assert_response :not_found
  end
end
