require "test_helper"

class Admin::ProcessingRunsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    sign_in_as(@admin)

    # Create base fixtures
    @source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/#{SecureRandom.hex(8)}",
      source_type: "tweet",
      title: "Test tweet",
      raw_content: "Test content"
    )
    @bundle = ContentBundle.create!(root_content_source: @source, bundle_type: :single)
    @post = Post.create!(
      title: "Test Post",
      status: "draft",
      visibility: "public",
      author: @admin,
      content_bundle: @bundle
    )
    @xpost = XPost.create!(
      tweet_id: SecureRandom.hex(10),
      author_username: "garrytan",
      text: "Test tweet",
      x_account: x_accounts(:garrytan),
      tweeted_at: Time.current,
      raw_api_response: {},
      post: @post,
      content_bundle: @bundle
    )
  end

  # ─────────────────────────────────────────────────────────
  # Index tests
  # ─────────────────────────────────────────────────────────

  test "index shows processing runs" do
    run = ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      job_type: "ProcessJob",
      status: "complete",
      x_post: @xpost,
      started_at: Time.current
    )

    get admin_processing_runs_path

    assert_response :success
    assert_match "Processing Runs", response.body
  end

  test "index requires admin" do
    sign_out_and_sign_in_as(users(:verified_user))

    get admin_processing_runs_path

    assert_response :redirect
  end

  # ─────────────────────────────────────────────────────────
  # Reingest action tests
  # ─────────────────────────────────────────────────────────

  test "reingest queues PostReingestJob when run has direct post" do
    run = ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      job_type: "PostReingestJob",
      status: "complete",
      post: @post,
      started_at: Time.current
    )

    assert_enqueued_with(job: PostReingestJob, args: [@post.id]) do
      post reingest_admin_processing_run_path(run)
    end

    assert_redirected_to admin_processing_runs_path
    assert_match /Reingest queued for Post ##{@post.id}/, flash[:notice]
  end

  test "reingest queues PostReingestJob when run has post via xpost" do
    run = ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      job_type: "ProcessJob",
      status: "complete",
      x_post: @xpost,
      started_at: Time.current
    )

    assert_enqueued_with(job: PostReingestJob, args: [@post.id]) do
      post reingest_admin_processing_run_path(run)
    end

    assert_redirected_to admin_processing_runs_path
    assert_match /Reingest queued/, flash[:notice]
  end

  test "reingest shows error when no post associated" do
    xpost_without_post = XPost.create!(
      tweet_id: SecureRandom.hex(10),
      author_username: "garrytan",
      text: "Tweet without post",
      x_account: x_accounts(:garrytan),
      tweeted_at: Time.current,
      raw_api_response: {}
    )
    run = ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      job_type: "ProcessJob",
      status: "failed",
      x_post: xpost_without_post,
      started_at: Time.current
    )

    assert_no_enqueued_jobs(only: PostReingestJob) do
      post reingest_admin_processing_run_path(run)
    end

    assert_redirected_to admin_processing_runs_path
    assert_match /No post associated/, flash[:alert]
  end

  test "reingest requires admin" do
    sign_out_and_sign_in_as(users(:verified_user))
    run = ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      job_type: "ProcessJob",
      status: "complete",
      post: @post,
      started_at: Time.current
    )

    assert_no_enqueued_jobs(only: PostReingestJob) do
      post reingest_admin_processing_run_path(run)
    end

    assert_response :redirect
  end

  # ─────────────────────────────────────────────────────────
  # Retry action tests
  # ─────────────────────────────────────────────────────────

  test "retry requeues failed ProcessJob" do
    run = ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      job_type: "ProcessJob",
      status: "failed",
      x_post: @xpost,
      started_at: Time.current
    )

    assert_enqueued_with(job: ProcessJob) do
      post retry_admin_processing_run_path(run)
    end

    assert_redirected_to admin_processing_runs_path
    assert_match /Re-queued ProcessJob/, flash[:notice]
  end

  test "retry requeues timed out ProcessJob" do
    run = ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      job_type: "ProcessJob",
      status: "timeout",
      x_post: @xpost,
      started_at: Time.current
    )

    assert_enqueued_with(job: ProcessJob) do
      post retry_admin_processing_run_path(run)
    end

    assert_redirected_to admin_processing_runs_path
  end

  test "retry rejects complete runs" do
    run = ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      job_type: "ProcessJob",
      status: "complete",
      x_post: @xpost,
      started_at: Time.current
    )

    assert_no_enqueued_jobs(only: ProcessJob) do
      post retry_admin_processing_run_path(run)
    end

    assert_redirected_to admin_processing_runs_path
    assert_match /can only retry/i, flash[:alert]
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end

  def sign_out_and_sign_in_as(user)
    delete session_path
    sign_in_as(user)
  end
end
