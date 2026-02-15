require "test_helper"

class Admin::InboxControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as @admin
  end

  test "index renders successfully" do
    get admin_inbox_index_path
    assert_response :success
    assert_select "h1", "Inbox"
  end

  test "index returns JSON with reply data" do
    get admin_inbox_index_path(format: :json)
    assert_response :success

    data = JSON.parse(response.body)
    assert_kind_of Array, data
  end

  test "index JSON includes complete reply structure with all nested fields" do
    user = users(:verified_user)

    # Create screening
    user.create_applicant_screening!(
      screening_status: "completed",
      affinity_score: 45,
      admin_summary: "SF teacher, moderate Dem.",
      flags: [],
      profile_snapshot: {}
    )

    # Create social connection
    user.social_connections.create!(provider: "x", uid: "x_99", username: "sfteacher", verified_at: Time.current)

    # Create memory
    user.memories.create!(
      memory_type: "fact",
      category: "personal",
      content: "Lives in the Sunset district",
      confidence: 85
    )

    # Create email + reply in needs_review status
    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi there", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    reply = UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Thanks Garry!", extracted_body: "Thanks Garry!",
      from_email: "verified@example.com", subject: "Re: Welcome!",
      message_id: "<test@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )

    # Create response email
    response_email = UserEmail.create!(
      user: user, email_type: "response", status: "generated",
      generated_body: "Great to have you.", generated_at: Time.current,
      in_response_to_reply: reply, conversation_id: email.id
    )

    get admin_inbox_index_path(format: :json)
    assert_response :success

    data = JSON.parse(response.body)
    entry = data.find { |r| r["id"] == reply.id }
    assert_not_nil entry, "Reply should appear in inbox"

    # Top-level fields
    assert_equal user.id, entry["user_id"]
    assert_kind_of String, entry["user_name"]
    assert_kind_of String, entry["user_email"]
    assert_equal "Thanks Garry!", entry["body"]
    assert_equal "needs_review", entry["inbox_status"]
    assert_equal 45, entry["affinity_score"]
    assert_equal "SF teacher, moderate Dem.", entry["admin_summary"]

    # Social connections
    scs = entry["social_connections"]
    assert_kind_of Array, scs
    scs.each do |sc|
      assert sc.key?("provider"), "Missing 'provider'"
      assert sc.key?("username"), "Missing 'username'"
      assert sc.key?("profile_url"), "Missing 'profile_url'"
    end

    # Memories must be category+content strings (not objects)
    mems = entry["memories"]
    assert_kind_of Array, mems
    assert mems.length >= 1
    mems.each do |m|
      assert_kind_of String, m["category"], "Memory category must be a string"
      assert_kind_of String, m["content"], "Memory content must be a string"
    end

    # Response email
    resp = entry["response"]
    assert_not_nil resp
    assert resp.key?("id")
    assert resp.key?("body")
    assert resp.key?("generated_body")
    assert resp.key?("status")
    assert_equal "generated", resp["status"]
  end

  test "index JSON handles nil screening and nil response gracefully" do
    user = users(:verified_user)

    email = UserEmail.create!(
      user: user, email_type: "welcome", status: "sent",
      generated_subject: "Welcome!", generated_body: "Hi", generated_at: 1.day.ago, sent_at: 1.day.ago
    )
    reply = UserReply.create!(
      user_email: email, user: user, inbox_status: "needs_review",
      raw_body: "Hello!", from_email: "verified@example.com",
      message_id: "<noscreen@mail.example.com>", processing_status: "processed",
      received_at: 1.hour.ago
    )

    get admin_inbox_index_path(format: :json)
    data = JSON.parse(response.body)
    entry = data.find { |r| r["id"] == reply.id }

    assert_nil entry["affinity_score"]
    assert_nil entry["admin_summary"]
    assert_nil entry["response"]
    assert_kind_of Array, entry["social_connections"]
    assert_kind_of Array, entry["memories"]
  end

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

  test "requires admin" do
    sign_out
    get admin_inbox_index_path
    assert_response :redirect
  end
end
