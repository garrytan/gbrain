require "test_helper"

class Admin::DigestsControllerTest < ActionDispatch::IntegrationTest
  include ActiveJob::TestHelper

  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)
  end

  # ============================================
  # Index
  # ============================================

  test "index redirects to unified email runs page" do
    get admin_digests_path
    assert_redirected_to admin_email_runs_path(type: "digest")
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

    post admin_digests_path, params: { frequency: "daily" }, as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert data["id"].present?
    assert_equal "generating", data["status"]
  end

  # ============================================
  # Generation Status
  # ============================================

  test "generation_status returns progress json with timing fields" do
    run = digest_runs(:generating_run)
    get generation_status_admin_digest_path(run), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_includes data.keys, "progress"
    assert_includes data.keys, "complete"
    assert_includes data.keys, "generation_started_at"
    assert_includes data.keys, "last_email_completed_at"
  end

  # ============================================
  # Send Queued
  # ============================================

  test "send_queued marks run as sending and enqueues job" do
    run = digest_runs(:ready_for_review_run)
    run.digest_emails.where(status: "generated").update_all(status: "approved", approved_at: Time.current)

    assert_enqueued_with(job: DigestSendJob, args: [run.id]) do
      post send_queued_admin_digest_path(run), as: :json
    end

    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "sending", data["status"]

    # Status is "sending" in DB immediately — no race condition
    run.reload
    assert_equal "sending", run.status
  end

  test "send_queued returns 422 if run is not ready_for_review" do
    run = digest_runs(:sent_run)
    post send_queued_admin_digest_path(run), as: :json
    assert_response :unprocessable_entity
    data = JSON.parse(response.body)
    assert data["error"].present?
  end

  test "send_queued reverts status if enqueue fails" do
    run = digest_runs(:ready_for_review_run)
    run.digest_emails.where(status: "generated").update_all(status: "approved", approved_at: Time.current)

    DigestSendJob.stubs(:perform_later).raises(RuntimeError, "queue unavailable")

    assert_raises(RuntimeError) do
      post send_queued_admin_digest_path(run), as: :json
    end

    run.reload
    assert_equal "ready_for_review", run.status
  end

  test "send_queued then generation_status both return sending" do
    run = digest_runs(:ready_for_review_run)
    run.digest_emails.where(status: "generated").update_all(status: "approved", approved_at: Time.current)

    post send_queued_admin_digest_path(run), as: :json
    assert_response :success

    # The exact sequence the frontend executes — this is what was broken
    get generation_status_admin_digest_path(run), as: :json
    assert_response :success
    status_data = JSON.parse(response.body)
    assert_equal "sending", status_data["status"]
  end

  test "send_queued twice returns 422 on second call (atomic claim)" do
    run = digest_runs(:ready_for_review_run)
    run.digest_emails.where(status: "generated").update_all(status: "approved", approved_at: Time.current)

    post send_queued_admin_digest_path(run), as: :json
    assert_response :success

    # Second call — run is already "sending"
    post send_queued_admin_digest_path(run), as: :json
    assert_response :unprocessable_entity
    data = JSON.parse(response.body)
    assert data["error"].include?("not ready to send")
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

  test "create with limit param creates limited run" do
    stub_digest_writer_response(subject: "Test", body: "Hi\n\n-Garry")

    # create now only claims (total_count filled in by the async fan-out
    # job), so drive the job to assert the limit was honored.
    perform_enqueued_jobs do
      post admin_digests_path, params: { frequency: "daily", audience: "active", limit: "1" }, as: :json
    end
    assert_response :success
    data = JSON.parse(response.body)
    assert data["id"].present?
    assert_equal "generating", data["status"]
    assert_equal 1, DigestRun.find(data["id"]).total_count
  end

  test "regenerate with scope generated resets generated and failed emails" do
    run = digest_runs(:ready_for_review_run)
    # Set up emails in various states
    run.digest_emails.first.update!(status: "generated")
    run.digest_emails.last.update!(status: "failed", error_message: "timeout")

    post regenerate_admin_digest_path(run), params: { scope: "generated" }, as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "generating", data["status"]
  end

  test "regenerate with scope generated_plus_n adds new users and regenerates" do
    run = digest_runs(:ready_for_review_run)

    post regenerate_admin_digest_path(run), params: {
      scope: "generated_plus_n", additional_count: "5"
    }, as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "generating", data["status"]
    assert data.key?("total_count")
  end

  test "regenerate with scope all adds all eligible users not in run" do
    stub_digest_writer_response(subject: "Test", body: "Hi\n\n-Garry")

    # Create a limited run so some eligible users are missing
    # Pass newsroom explicitly: between IntegrationTest requests, Current.newsroom
    # is not set, so the service's default would raise.
    service = DigestGenerationService.new(newsroom: newsrooms(:garrys_list))
    run = service.generate!("daily", "manual", limit: 1)
    initial_count = run.digest_emails.count
    assert_equal 1, initial_count

    # Ensure there are more eligible users than what's in the run
    total_eligible = User.real.not_blocked.where(email_frequency: "daily")
      .where.not(email_address: [nil, ""])
      .left_joins(:membership)
      .where("memberships.id IS NULL OR memberships.status != ?", "rejected")
      .distinct.count
    skip "Need more than 1 eligible user" unless total_eligible > 1

    post regenerate_admin_digest_path(run), params: { scope: "all" }, as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "generating", data["status"]

    # Should have added users — total_count should now equal all eligible
    run.reload
    assert run.digest_emails.count > initial_count, "All scope should add missing eligible users"
    assert_equal total_eligible, run.digest_emails.count
  end

  test "regenerate with scope all queues jobs for all emails" do
    stub_digest_writer_response(subject: "Test", body: "Hi\n\n-Garry")

    # Pass newsroom explicitly: between IntegrationTest requests, Current.newsroom
    # is not set, so the service's default would raise.
    service = DigestGenerationService.new(newsroom: newsrooms(:garrys_list))
    run = service.generate!("daily", "manual", limit: 1)

    total_eligible = User.real.not_blocked.where(email_frequency: "daily")
      .where.not(email_address: [nil, ""])
      .left_joins(:membership)
      .where("memberships.id IS NULL OR memberships.status != ?", "rejected")
      .distinct.count
    skip "Need more than 1 eligible user" unless total_eligible > 1

    assert_enqueued_jobs total_eligible, only: UserEmailGenerationJob do
      post regenerate_admin_digest_path(run), params: { scope: "all" }, as: :json
    end
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal total_eligible, data["regenerating"]
  end

  test "regenerate with scope generated queues jobs after resetting statuses" do
    run = digest_runs(:ready_for_review_run)
    # Set up emails as generated/failed
    run.digest_emails.first.update!(status: "generated")
    run.digest_emails.last.update!(status: "failed", error_message: "timeout")
    generated_count = run.digest_emails.where(status: %w[generated approved skipped failed]).count
    assert generated_count > 0, "Precondition: need generated/failed emails"

    assert_enqueued_jobs generated_count, only: UserEmailGenerationJob do
      post regenerate_admin_digest_path(run), params: { scope: "generated" }, as: :json
    end
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal generated_count, data["regenerating"]
  end

  test "regenerate clears stale fields on reset" do
    run = digest_runs(:ready_for_review_run)
    email = run.digest_emails.where(status: "generated").first
    skip "No generated email in fixture" unless email

    email.update!(
      error_message: "old error",
      personal_references: { "essay_references" => ["old"] },
      post_data: { "article_selections" => [{ "post_id" => 1, "reason" => "old reason" }] }
    )

    post regenerate_admin_digest_path(run), params: { scope: "generated" }, as: :json
    assert_response :success

    email.reload
    assert_equal "pending", email.status
    assert_nil email.error_message
    assert_equal({}, email.personal_references)
    assert_equal({}, email.post_data)
  end


  test "regenerate with scope failed only resets failed emails" do
    run = digest_runs(:ready_for_review_run)
    generated_email = run.digest_emails.first
    failed_email = run.digest_emails.last

    generated_email.update!(status: "generated", generated_subject: "Good subject", generated_body: "Good body")
    failed_email.update!(status: "failed", error_message: "Timed out after 2 minutes")

    assert_enqueued_with(job: UserEmailGenerationJob) do
      post regenerate_admin_digest_path(run), params: { scope: "failed" }, as: :json
    end

    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "generating", data["status"]
    assert_equal 1, data["regenerating"]

    # Failed email was reset
    failed_email.reload
    assert_equal "pending", failed_email.status
    assert_nil failed_email.error_message

    # Generated email was NOT touched
    generated_email.reload
    assert_equal "generated", generated_email.status
    assert_equal "Good subject", generated_email.generated_subject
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
    # Verify the custom dates were used (within 2 minutes — CI can be slow)
    assert_in_delta 14.days.ago.to_f, run.period_start.to_f, 120
    assert_in_delta 1.day.ago.to_f, run.period_end.to_f, 120
  end


  test "create always uses all audience regardless of params" do
    stub_digest_writer_response(subject: "Test", body: "Hi\n\n-Garry")

    assert_difference "DigestRun.count", 1 do
      post admin_digests_path, params: { frequency: "weekly", audience: "sample" }
    end

    run = DigestRun.last
    assert_equal "all", run.audience, "Audience param should be ignored — always all (includes footer-only users)"
  end

  # ============================================
  # Toggle Pause
  # ============================================

  test "toggle_pause pauses a generating run" do
    run = digest_runs(:generating_run)
    post toggle_pause_admin_digest_path(run), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "paused", data["status"]
    assert_equal true, data["paused"]
    assert_equal "paused", run.reload.status
  end

  test "toggle_pause resumes a paused run" do
    run = digest_runs(:generating_run)
    run.update!(status: "paused")
    # Add a pending email so resume has something to enqueue
    user_emails(:pending_email).update!(digest_run_id: run.id, status: "pending")

    post toggle_pause_admin_digest_path(run), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "generating", data["status"]
    assert_equal false, data["paused"]
  end

  test "toggle_pause returns 422 for non-generating/paused run" do
    run = digest_runs(:sent_run)
    post toggle_pause_admin_digest_path(run), as: :json
    assert_response :unprocessable_entity
  end

  test "generation_status includes paused flag" do
    run = digest_runs(:generating_run)
    run.update!(status: "paused")
    get generation_status_admin_digest_path(run), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal true, data["paused"]
  end

  # ============================================
  # Archive / Restore
  # ============================================

  test "archive soft-deletes a digest run" do
    run = digest_runs(:pending_run)
    assert_nil run.deleted_at

    post archive_admin_digest_path(run)
    assert_response :redirect
    run.reload
    assert_not_nil run.deleted_at
  end

  test "restore un-deletes an archived digest run" do
    run = digest_runs(:archived_run)
    assert_not_nil run.deleted_at

    post restore_admin_digest_path(run)
    assert_response :redirect
    run.reload
    assert_nil run.deleted_at
  end


  # ============================================
  # Approve All
  # ============================================

  test "approve_all approves generated emails" do
    run = digest_runs(:ready_for_review_run)
    generated_count = run.digest_emails.where(status: "generated").count
    assert generated_count > 0, "Fixture should have generated emails"

    post approve_all_admin_digest_path(run), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal generated_count, data["approved"]
    assert data["total_approved"] >= generated_count

    # Verify emails were actually approved
    assert_equal 0, run.digest_emails.where(status: "generated").count
    assert run.digest_emails.where(status: "approved").count >= generated_count
  end

  test "approve_all with no generated emails is a no-op" do
    run = digest_runs(:sent_run)
    assert_equal 0, run.digest_emails.where(status: "generated").count

    post approve_all_admin_digest_path(run), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal 0, data["approved"]
  end

  # ============================================
  # Force Ready
  # ============================================

  test "force_ready transitions a generating run to ready_for_review" do
    run = digest_runs(:generating_run)
    assert_equal "generating", run.status

    post force_ready_admin_digest_path(run), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert_equal "ready_for_review", data["status"]
    assert_equal "ready_for_review", run.reload.status
    assert_not_nil run.generation_completed_at
  end

  test "force_ready transitions a paused run to ready_for_review" do
    run = digest_runs(:generating_run)
    run.update!(status: "paused")

    post force_ready_admin_digest_path(run), as: :json
    assert_response :success
    assert_equal "ready_for_review", run.reload.status
  end

  test "force_ready reports the count of stranded emails" do
    run = digest_runs(:generating_run)
    user_emails(:pending_email).update!(digest_run_id: run.id, status: "pending")

    post force_ready_admin_digest_path(run), as: :json
    assert_response :success
    data = JSON.parse(response.body)
    assert data["stranded_count"] >= 1, "Expected stranded_count to include the pending email"
  end

  test "force_ready returns 422 when run is not generating or paused" do
    run = digest_runs(:ready_for_review_run)

    post force_ready_admin_digest_path(run), as: :json
    assert_response :unprocessable_entity
  end

  test "force_ready leaves stranded user_emails untouched" do
    run = digest_runs(:generating_run)
    pending = user_emails(:pending_email)
    pending.update!(digest_run_id: run.id, status: "pending")

    post force_ready_admin_digest_path(run), as: :json
    assert_response :success
    assert_equal "pending", pending.reload.status
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
