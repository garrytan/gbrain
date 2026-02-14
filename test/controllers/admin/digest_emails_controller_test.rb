require "test_helper"

class Admin::DigestEmailsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
    @run = digest_runs(:ready_for_review_run)
    @email = digest_emails(:pending_email)
  end

  # ============================================
  # Index (summary list)
  # ============================================

  test "index returns email summaries as json" do
    get admin_digest_emails_path(@run), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert data.is_a?(Array)
    assert data.first.key?("user_name")
    assert data.first.key?("status")
  end

  # ============================================
  # Show (full detail)
  # ============================================

  test "show returns full email detail" do
    email = digest_emails(:generated_email)
    get admin_digest_email_path(@run, email), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal email.id, data["id"]
    assert data.key?("user_context")
    assert data.key?("llm_model")
  end

  # ============================================
  # Update (edit subject/body)
  # ============================================

  test "update saves final subject and body" do
    email = digest_emails(:generated_email)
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
    email = digest_emails(:generated_email)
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

  # ============================================
  # Send Single
  # ============================================

  test "send_single sets sending status and queues email" do
    email = digest_emails(:generated_email)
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
    email = digest_emails(:generated_email)
    DigestEmailGenerationJob.expects(:perform_later).with(email.id).once

    post regenerate_admin_digest_email_path(@run, email), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "pending", data["status"]
    email.reload
    assert_equal "pending", email.status
    assert_nil email.generated_subject
    assert_nil email.generated_body
  end

  # ============================================
  # Reset
  # ============================================

  test "reset clears final fields" do
    email = digest_emails(:approved_email)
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
  # Simulate Reply (dev-only)
  # ============================================

  test "simulate_reply creates a digest reply" do
    email = digest_emails(:sent_email)
    run = email.digest_run
    ProcessDigestReplyJob.expects(:perform_later).once

    assert_difference "DigestReply.count", 1 do
      post simulate_reply_admin_digest_email_path(run, email),
        params: { body: "I love the housing coverage!" }, as: :json
    end

    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "created", data["status"]

    reply = DigestReply.last
    assert_equal "I love the housing coverage!", reply.raw_body
    assert_equal email.user, reply.user
    assert_equal "pending", reply.processing_status
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
