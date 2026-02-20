require "test_helper"

class Admin::DigestsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  # ============================================
  # Index
  # ============================================

  test "index renders digest runs" do
    get admin_digests_path
    assert_response :success
    assert_match "Email Digests", response.body
  end

  test "index requires admin" do
    delete session_path
    sign_in_as(users(:verified_user))
    get admin_digests_path
    assert_redirected_to root_path
  end

  # ============================================
  # Show
  # ============================================

  test "show renders digest reviewer" do
    run = digest_runs(:ready_for_review_run)
    get admin_digest_path(run)
    assert_response :success
    assert_match "DigestReviewer", response.body
  end

  test "show renders in fullscreen mode without sidebar" do
    run = digest_runs(:ready_for_review_run)
    get admin_digest_path(run)
    assert_response :success
    assert_select "body.admin-fullscreen"
    assert_select ".admin-fullscreen-bar"
    assert_select ".admin-fullscreen-bar a", text: /Back to Admin/
    assert_select ".admin-fullscreen-bar .page-title", text: "Digest Review"
    assert_select ".admin-sidebar", false, "Sidebar should not render in fullscreen mode"
  end

  test "show builds embeddable media from published posts with featured images" do
    run = digest_runs(:ready_for_review_run)
    # Ensure at least one published post has a featured_content_media
    post_with_media = Post.published.joins(:featured_content_media).first
    skip "No published posts with featured media in fixtures" unless post_with_media

    get admin_digest_path(run)
    assert_response :success
  end

  # ============================================
  # Create
  # ============================================

  test "create starts digest generation" do
    stub_digest_writer_response(subject: "Test", body: "Hi\n\n-Garry")

    assert_difference "DigestRun.count", 1 do
      post admin_digests_path, params: { frequency: "weekly", audience: "active" }
    end
    assert_redirected_to admin_digest_path(DigestRun.last)
  end

  test "create with json responds with run data" do
    stub_digest_writer_response(subject: "Test", body: "Hi\n\n-Garry")

    post admin_digests_path, params: { frequency: "weekly" }, as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert data["id"].present?
    assert_equal "generating", data["status"]
  end

  # ============================================
  # Generation Status
  # ============================================

  test "generation_status returns progress json" do
    run = digest_runs(:generating_run)
    get generation_status_admin_digest_path(run), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_includes data.keys, "progress"
    assert_includes data.keys, "complete"
  end

  # ============================================
  # Send Queued
  # ============================================

  test "send_queued sends approved emails" do
    run = digest_runs(:sent_run)
    post send_queued_admin_digest_path(run), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "sending", data["status"]
  end

  # ============================================
  # Regenerate
  # ============================================

  test "regenerate re-queues pending emails" do
    run = digest_runs(:ready_for_review_run)
    pending_count = run.digest_emails.where(status: %w[pending generated]).count

    post regenerate_admin_digest_path(run), params: { scope: "pending" }, as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "generating", data["status"]
  end

  test "create with custom period dates" do
    stub_digest_writer_response(subject: "Test", body: "Hi\n\n-Garry")

    period_start = 14.days.ago.strftime("%Y-%m-%dT%H:%M")
    period_end = 1.day.ago.strftime("%Y-%m-%dT%H:%M")

    assert_difference "DigestRun.count", 1 do
      post admin_digests_path, params: {
        frequency: "weekly", audience: "active",
        period_start: period_start, period_end: period_end
      }
    end

    run = DigestRun.last
    assert_not_nil run.period_start
    assert_not_nil run.period_end
    # Verify the custom dates were used (within a minute of what we sent)
    assert_in_delta 14.days.ago.to_f, run.period_start.to_f, 60
    assert_in_delta 1.day.ago.to_f, run.period_end.to_f, 60
  end

  test "index shows default period dates" do
    get admin_digests_path
    assert_response :success
    assert_select "input[name='period_start']"
    assert_select "input[name='period_end']"
  end

  test "create with sample audience" do
    stub_digest_writer_response(subject: "Test", body: "Hi\n\n-Garry")

    assert_difference "DigestRun.count", 1 do
      post admin_digests_path, params: { frequency: "weekly", audience: "sample" }
    end

    run = DigestRun.last
    assert_equal "sample", run.audience
    assert run.total_count <= 20
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
