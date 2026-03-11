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

    assert_response :not_found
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

    assert_response :not_found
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

  test "retry resets failed ContentMedia and ContentSources" do
    # Create a failed ContentMedia in the bundle
    failed_media = ContentMedia.create!(
      content_source: @source,
      media_type: :video,
      original_url: "https://example.com/video-#{SecureRandom.hex(4)}.mp4",
      processing_status: :error,
      last_error: "413 too large",
      error_count: 3
    )

    # Create a failed ContentSource in the bundle
    failed_source = ContentSource.create!(
      source_url: "https://example.com/article-#{SecureRandom.hex(4)}",
      source_type: :article,
      crawl_status: :crawl_error,
      last_error: "Connection timeout",
      error_count: 2
    )
    ContentBundleItem.create!(
      content_bundle: @bundle,
      content_source: failed_source,
      role: :linked_article,
      position: 1
    )

    # XPost in failed state
    @xpost.update!(processing_step: :failed, processing_error: "Bundle incomplete")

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

    # Verify ContentMedia was reset
    failed_media.reload
    assert_equal "pending", failed_media.processing_status
    assert_nil failed_media.last_error
    assert_equal 0, failed_media.error_count

    # Verify ContentSource was reset
    failed_source.reload
    assert_equal "crawl_pending", failed_source.crawl_status
    assert_nil failed_source.last_error
    assert_equal 0, failed_source.error_count

    # Verify XPost was reset
    @xpost.reload
    assert_equal "parallel_io", @xpost.processing_step
    assert_nil @xpost.processing_error

    # Verify flash message mentions resets
    assert_match /failed media/, flash[:notice]
    assert_match /failed sources/, flash[:notice]
  end

  test "retry resets XPost from checking_completeness state" do
    @xpost.update!(processing_step: :checking_completeness)

    run = ProcessingRun.create!(
      job_id: SecureRandom.uuid,
      job_type: "ProcessJob",
      status: "failed",
      x_post: @xpost,
      started_at: Time.current
    )

    post retry_admin_processing_run_path(run)

    @xpost.reload
    assert_equal "parallel_io", @xpost.processing_step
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
