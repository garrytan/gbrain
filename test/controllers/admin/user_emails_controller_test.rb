require "test_helper"

class Admin::UserEmailsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
    @run = digest_runs(:ready_for_review_run)
    @email = user_emails(:pending_email)
  end

  # ============================================
  # Index (summary list)
  # ============================================

  test "index returns email summaries with counts" do
    get admin_digest_emails_path(@run), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert data.key?("items"), "Expected response to have 'items' key"
    assert data.key?("counts"), "Expected response to have 'counts' key"
    assert data["items"].is_a?(Array)
    assert data["items"].first.key?("user_name")
    assert data["items"].first.key?("status")
    # Counts should have all tab keys
    %w[to_review skipped sent all].each do |key|
      assert data["counts"].key?(key), "Expected counts to have '#{key}' key"
    end
  end

  test "index filters by status tab" do
    get admin_digest_emails_path(@run, filter: "sent"), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    data["items"].each do |item|
      assert_equal "sent", item["status"], "Expected only sent items in 'sent' filter"
    end
  end

  test "index searches by user name" do
    email = @run.digest_emails.includes(:user).first
    name = email.user.display_name
    get admin_digest_emails_path(@run, q: name), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert data["items"].any? { |i| i["user_name"] == name }, "Expected search to find user by name"
  end

  # ============================================
  # Show (full detail)
  # ============================================

  test "show returns full email detail" do
    email = user_emails(:generated_email)
    get admin_digest_email_path(@run, email), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal email.id, data["id"]
    assert data.key?("user_context")
    assert data.key?("llm_model")
  end

  test "show includes user context fields" do
    email = user_emails(:generated_email)
    user = email.user

    # Create screening data for the user
    ApplicantScreening.create!(user: user, screening_status: "completed", affinity_score: 72, admin_summary: "YIMBY founder, pro-housing")

    # Create a social connection
    SocialConnection.create!(user: user, provider: "x", username: "testuser", profile_url: "https://x.com/testuser", uid: "sc_test_123", verified_at: Time.current)

    # Create a memory
    UserMemory.create!(user: user, memory_type: "fact", category: "issue", content: "Supports housing reform", confidence: 85, reinforcement_count: 1, last_reinforced_at: Time.current)

    get admin_digest_email_path(@run, email), as: :json
    assert_response :success
    data = JSON.parse(response.body)

    assert_equal 72, data["affinity_score"]
    assert_equal "YIMBY founder, pro-housing", data["admin_summary"]
    assert_kind_of Array, data["social_connections"]
    assert_equal 1, data["social_connections"].length
    assert_equal "x", data["social_connections"][0]["provider"]
    assert_equal "testuser", data["social_connections"][0]["username"]
    assert_kind_of Array, data["memories"]
    assert data["memories"].any? { |m| m["category"] == "issue" && m["content"] == "Supports housing reform" }
  end

  test "show includes delivery_events for sent email with sent_message_id" do
    email = user_emails(:sent_email)
    run = email.digest_run
    email.update!(sent_message_id: "re_test_delivery_123")

    # Create delivery events
    EmailEvent.create!(resend_email_id: "re_test_delivery_123", event_type: "delivered", email_address: email.user.email_address, created_at: 1.hour.ago)
    EmailEvent.create!(resend_email_id: "re_test_delivery_123", event_type: "opened", email_address: email.user.email_address, created_at: 30.minutes.ago)

    get admin_digest_email_path(run, email), as: :json
    assert_response :success
    data = JSON.parse(response.body)

    assert_kind_of Array, data["delivery_events"]
    assert_equal 2, data["delivery_events"].length
    assert_equal "delivered", data["delivery_events"][0]["event_type"]
    assert_equal "opened", data["delivery_events"][1]["event_type"]
    assert data["delivery_events"][0]["at"].present?
  end

  test "show returns empty delivery_events when no sent_message_id" do
    email = user_emails(:generated_email)
    get admin_digest_email_path(@run, email), as: :json
    assert_response :success
    data = JSON.parse(response.body)

    assert_kind_of Array, data["delivery_events"]
    assert_equal 0, data["delivery_events"].length
  end

  test "show returns personal_references in JSON response" do
    email = user_emails(:generated_email)
    email.update!(personal_references: { "essay_references" => ["why_join"], "memory_references" => ["Works in tech"] })

    get admin_digest_email_path(@run, email), as: :json
    assert_response :success
    data = JSON.parse(response.body)

    assert data.key?("personal_references"), "Expected personal_references in show response"
    assert_equal ["why_join"], data["personal_references"]["essay_references"]
    assert_equal ["Works in tech"], data["personal_references"]["memory_references"]
  end

  test "show returns nil scores and empty arrays when user has no context data" do
    email = user_emails(:generated_email)
    get admin_digest_email_path(@run, email), as: :json
    assert_response :success
    data = JSON.parse(response.body)

    # No screening exists for this user by default
    assert_nil data["affinity_score"]
    assert_nil data["admin_summary"]
    assert_kind_of Array, data["social_connections"]
    assert_kind_of Array, data["memories"]
  end

  # ============================================
  # Update (edit subject/body)
  # ============================================

  test "update saves final subject and body" do
    email = user_emails(:generated_email)
    patch admin_digest_email_path(@run, email), params: {
      final_subject: "Edited subject",
      final_body: "Edited body"
    }, as: :json
    assert_response :success
    email.reload
    assert_equal "Edited subject", email.final_subject
    assert_equal "Edited body", email.final_body
  end

  # ============================================
  # Approve
  # ============================================

  test "approve marks email as approved" do
    email = user_emails(:generated_email)
    post approve_admin_digest_email_path(@run, email), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "approved", data["status"]
    email.reload
    assert_equal "approved", email.status
    assert_not_nil email.approved_at
  end

  # ============================================
  # Skip
  # ============================================

  test "skip marks email as skipped" do
    post skip_admin_digest_email_path(@run, @email), as: :json
    assert_response :success
    @email.reload
    assert_equal "skipped", @email.status
  end

  test "skip from approved decrements approved_count" do
    email = user_emails(:generated_email)
    email.update!(status: "approved")
    @run.update_column(:approved_count, 1)

    post skip_admin_digest_email_path(@run, email), as: :json
    assert_response :success
    email.reload
    assert_equal "skipped", email.status
    @run.reload
    assert_equal 0, @run.approved_count
  end

  test "skip from generated does not decrement approved_count" do
    email = user_emails(:generated_email)
    @run.update_column(:approved_count, 2)

    post skip_admin_digest_email_path(@run, email), as: :json
    assert_response :success
    email.reload
    assert_equal "skipped", email.status
    @run.reload
    assert_equal 2, @run.approved_count
  end

  # ============================================
  # Unskip
  # ============================================

  test "unskip changes skipped email back to generated" do
    email = user_emails(:skipped_email)

    post unskip_admin_digest_email_path(@run, email), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "generated", data["status"]
    email.reload
    assert_equal "generated", email.status
  end

  # ============================================
  # Send Single
  # ============================================

  test "send_single sets sending status and queues email" do
    email = user_emails(:generated_email)
    DigestMailJob.expects(:perform_later).with(email.id).once

    post send_single_admin_digest_email_path(@run, email), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "sending", data["status"]
    email.reload
    assert_equal "sending", email.status
    assert_not_nil email.approved_at
  end

  # ============================================
  # Regenerate
  # ============================================

  test "regenerate resets email and enqueues generation job" do
    email = user_emails(:generated_email)
    UserEmailGenerationJob.expects(:perform_later).with(email.id).once

    post regenerate_admin_digest_email_path(@run, email), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "pending", data["status"]
    email.reload
    assert_equal "pending", email.status
    assert_nil email.generated_subject
    assert_nil email.generated_body
  end

  test "regenerate from approved decrements approved_count" do
    email = user_emails(:generated_email)
    email.update!(status: "approved")
    @run.update_column(:approved_count, 3)
    UserEmailGenerationJob.expects(:perform_later).with(email.id).once

    post regenerate_admin_digest_email_path(@run, email), as: :json
    assert_response :success
    email.reload
    assert_equal "pending", email.status
    @run.reload
    assert_equal 2, @run.approved_count
  end

  # ============================================
  # Reset
  # ============================================

  test "reset clears final fields" do
    email = user_emails(:approved_email)
    # Set up as belonging to the right run
    run = email.digest_run

    post reset_admin_digest_email_path(run, email), as: :json
    assert_response :success
    email.reload
    assert_nil email.final_subject
    assert_nil email.final_body
    assert_nil email.diff
  end

  # ============================================
  # Preview
  # ============================================

  test "preview renders email body as HTML" do
    email = user_emails(:generated_email)
    post preview_admin_digest_email_path(@run, email), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert data.key?("html"), "Expected html key in response"
    assert data["html"].present?, "Expected non-empty HTML for email with body"
  end

  test "preview accepts custom body param" do
    email = user_emails(:generated_email)
    post preview_admin_digest_email_path(@run, email),
      params: { body: "Custom preview body" }, as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert data.key?("html")
  end

  test "preview returns empty html for blank body" do
    @email.update!(generated_body: nil)

    post preview_admin_digest_email_path(@run, @email), as: :json
    assert_response :success

    data = JSON.parse(response.body)
    assert_equal "", data["html"]
  end

  # ============================================
  # Simulate Reply (dev-only)
  # ============================================

  test "simulate_reply creates a digest reply" do
    email = user_emails(:sent_email)
    run = email.digest_run
    ProcessUserReplyJob.expects(:perform_later).once

    assert_difference "UserReply.count", 1 do
      post simulate_reply_admin_digest_email_path(run, email),
        params: { body: "I love the housing coverage!" }, as: :json
    end

    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "created", data["status"]

    reply = UserReply.last
    assert_equal "I love the housing coverage!", reply.raw_body
    assert_equal email.user, reply.user
    assert_equal "pending", reply.processing_status
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
