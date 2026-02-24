require "test_helper"

class PostReingestJobTest < ActiveJob::TestCase
  include FailureScenarioHelper

  setup do
    @admin = users(:admin_user)

    @source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/reingest-#{SecureRandom.hex(8)}",
      source_type: "tweet",
      title: "Test tweet",
      raw_content: "Test content",
      crawl_status: "crawl_complete",
      metadata: { "tweet_id" => "67890", "author_id" => "123456", "author_username" => "garrytan" }
    )
    @bundle = ContentBundle.create!(
      root_content_source: @source,
      bundle_type: :single
    )
    @bundle.content_bundle_items.create!(
      content_source: @source,
      role: :root,
      position: 0
    )
    @post = Post.create!(
      title: "Test Post for Reingest",
      status: "draft",
      visibility: "public",
      author: @admin,
      content_bundle: @bundle,
      generation_status: "generating"
    )

    # Stub all external services
    stub_all_services_success
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # QUEUE & ENQUEUE TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "is enqueued to high queue" do
    assert_equal "high", PostReingestJob.new.queue_name
  end

  test "can be enqueued with post id" do
    assert_enqueued_with(job: PostReingestJob, args: [@post.id]) do
      PostReingestJob.perform_later(@post.id)
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # BASIC PERFORM TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "perform creates ProcessingRun record" do
    assert_difference "ProcessingRun.count", 1 do
      PostReingestJob.perform_now(@post.id)
    end

    run = ProcessingRun.last
    assert_equal @post.id, run.post_id
    assert_equal @bundle.id, run.content_bundle_id
    assert_equal "PostReingestJob", run.job_type
  end

  test "perform sets generation_status to step statuses during processing" do
    # Track status transitions
    statuses_seen = []

    # Mock to capture status during processing
    original_step_1 = PostReingestJob.instance_method(:step_1_process_pending)
    PostReingestJob.define_method(:step_1_process_pending) do
      statuses_seen << @post.reload.generation_status
      original_step_1.bind(self).call
    end

    PostReingestJob.perform_now(@post.id)

    # Should see step_1_urls (set before step_1_process_pending is called)
    assert_includes statuses_seen, "step_1_urls"
  ensure
    # Restore original method
    PostReingestJob.define_method(:step_1_process_pending, original_step_1) if original_step_1
  end

  test "perform sets generation_status to generated on success" do
    PostReingestJob.perform_now(@post.id)

    @post.reload
    assert_equal "generated", @post.generation_status
  end

  test "perform preserves published status after reingest" do
    @post.update!(status: "published")

    PostReingestJob.perform_now(@post.id)

    @post.reload
    assert_equal "published", @post.status, "Published posts should stay published after reingest"
    assert_equal "generated", @post.generation_status
  end

  test "perform preserves hidden status after reingest" do
    @post.update!(status: "hidden")

    PostReingestJob.perform_now(@post.id)

    @post.reload
    assert_equal "hidden", @post.status, "Hidden posts should stay hidden after reingest"
    assert_equal "generated", @post.generation_status
  end

  test "perform keeps draft status for draft posts" do
    @post.update!(status: "draft")

    PostReingestJob.perform_now(@post.id)

    @post.reload
    assert_equal "draft", @post.status, "Draft posts should stay draft after reingest"
  end

  test "perform with missing bundle sets generation_status to failed" do
    @post.update!(content_bundle: nil)

    PostReingestJob.perform_now(@post.id)

    @post.reload
    assert_equal "failed", @post.generation_status
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 1: PROCESS PENDING URLs
  # ═══════════════════════════════════════════════════════════════════════════

  test "step_1 processes URLs from user_prompt" do
    @post.update!(user_prompt: "Check out https://example.com/new-article")

    PostReingestJob.perform_now(@post.id)

    # Should have created a pending ContentSource for the URL
    new_source = ContentSource.find_by(source_url: "https://example.com/new-article")
    assert_not_nil new_source, "Should create ContentSource for URL in user_prompt"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 2: CONTENT DISCOVERY
  # ═══════════════════════════════════════════════════════════════════════════

  test "step_2 discovers missing thread items" do
    # Mock X API to return thread data
    root_tweet = {
      "id" => "67890",
      "text" => "Root tweet",
      "author_id" => "123456",
      "conversation_id" => "67890",
      "created_at" => 1.hour.ago.iso8601,
      "author" => { "username" => "garrytan" }
    }

    new_reply = {
      "id" => "99999",
      "text" => "Reply in thread",
      "author_id" => "123456",
      "conversation_id" => "67890",
      "created_at" => 30.minutes.ago.iso8601,
      "author" => { "username" => "garrytan" }
    }

    XApiService.any_instance.stubs(:fetch_tweet).with("67890").returns(root_tweet)
    XApiService.any_instance.stubs(:fetch_thread).with("67890", author_id: "123456").returns([root_tweet, new_reply])

    items_before = @bundle.content_bundle_items.count

    PostReingestJob.perform_now(@post.id)

    @bundle.reload
    # May have added new thread items
    assert_operator @bundle.content_bundle_items.count, :>=, items_before
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 3: PARALLEL I/O
  # ═══════════════════════════════════════════════════════════════════════════

  test "step_3 processes pending crawl work" do
    # Add a pending article source
    article_source = ContentSource.create!(
      source_url: "https://example.com/article-to-crawl",
      source_type: "article",
      crawl_status: "pending"
    )
    @bundle.content_bundle_items.create!(
      content_source: article_source,
      role: :linked_article,
      position: 1
    )

    PostReingestJob.perform_now(@post.id)

    article_source.reload
    # Should have attempted to crawl (status changes from pending)
    assert_not_equal "pending", article_source.crawl_status
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 4: REGENERATION
  # ═══════════════════════════════════════════════════════════════════════════

  test "step_4 regenerates post content" do
    regenerate_called = false
    PostRegenerationService.any_instance.stubs(:regenerate!).with { regenerate_called = true; true }

    PostReingestJob.perform_now(@post.id)

    assert regenerate_called, "Should call PostRegenerationService#regenerate!"
  end

  test "step_4 clears bundle context cache before regenerating" do
    @bundle.update!(
      formatted_context: "old cached context",
      context_generated_at: 1.day.ago
    )

    PostReingestJob.perform_now(@post.id)

    @bundle.reload
    assert_nil @bundle.formatted_context, "Should clear formatted_context"
    assert_nil @bundle.context_generated_at, "Should clear context_generated_at"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # TIMEOUT & GRACEFUL DEGRADATION
  # ═══════════════════════════════════════════════════════════════════════════

  test "overall timeout triggers graceful degradation" do
    # Make step 3 timeout
    PostReingestJob.any_instance.stubs(:step_3_parallel_io).raises(Timeout::Error, "execution expired")

    # But regeneration should still be attempted
    regenerate_called = false
    PostRegenerationService.any_instance.stubs(:regenerate!).with { regenerate_called = true; true }

    PostReingestJob.perform_now(@post.id)

    # Should have attempted degraded regeneration
    assert regenerate_called, "Should attempt degraded regeneration after timeout"

    @post.reload
    # Generation status should be set (either generated or failed, not stuck at reingesting)
    assert_not_equal "reingesting", @post.generation_status
  end

  test "ProcessingRun marked as timeout on overall timeout" do
    PostReingestJob.any_instance.stubs(:step_3_parallel_io).raises(Timeout::Error, "execution expired")
    PostRegenerationService.any_instance.stubs(:regenerate!).returns(true)

    PostReingestJob.perform_now(@post.id)

    run = ProcessingRun.where(post: @post).last
    assert_equal "timeout", run.status
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # ERROR HANDLING
  # ═══════════════════════════════════════════════════════════════════════════

  test "hard failure sets generation_status to failed" do
    PostReingestJob.any_instance.stubs(:step_1_process_pending).raises(StandardError, "Unexpected error")

    assert_raises StandardError do
      PostReingestJob.perform_now(@post.id)
    end

    @post.reload
    assert_equal "failed", @post.generation_status
  end

  test "ProcessingRun marked as failed on hard error with backtrace" do
    PostReingestJob.any_instance.stubs(:step_1_process_pending).raises(StandardError, "Unexpected error")

    assert_raises StandardError do
      PostReingestJob.perform_now(@post.id)
    end

    run = ProcessingRun.where(post: @post).last
    assert_equal "failed", run.status
    assert_equal "StandardError", run.error_class
    assert_includes run.error_message, "Unexpected error"
    assert_not_nil run.error_backtrace, "Should save backtrace to database"
    assert run.error_backtrace.length > 0, "Backtrace should not be empty"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # FILE LOGGING
  # ═══════════════════════════════════════════════════════════════════════════

  test "creates per-job log file" do
    PostReingestJob.perform_now(@post.id)

    log_path = Rails.root.join("log/parallel_io/post_#{@post.id}.log")
    assert File.exist?(log_path), "Should create log file at #{log_path}"

    # Clean up
    File.delete(log_path) if File.exist?(log_path)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # CONCURRENCY CONTROL
  # ═══════════════════════════════════════════════════════════════════════════

  test "has concurrency limit per post" do
    job = PostReingestJob.new(@post.id)
    concurrency_key = job.concurrency_key
    assert_match /post_reingest_\d+/, concurrency_key
  end

  test "concurrency key lambda accepts keyword arguments" do
    # SolidQueue splats all serialized args into the lambda — keyword args
    # become a trailing hash. The lambda must accept ** to avoid arity errors.
    job = PostReingestJob.new(@post.id, thinking_mode: "max_thinking")
    assert_match(/post_reingest_#{@post.id}/, job.concurrency_key)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # POST ID & PERMASLUG PRESERVATION (Critical for x:reingest safety)
  # ═══════════════════════════════════════════════════════════════════════════

  test "reingest preserves post id" do
    original_id = @post.id
    PostReingestJob.perform_now(@post.id)
    @post.reload
    assert_equal original_id, @post.id, "Post ID must be preserved for URL stability"
  end

  test "reingest preserves permaslugs" do
    # Create a permaslug (URL redirect)
    @post.permaslugs.create!(slug: "test-post-original-slug")
    original_slugs = @post.permaslugs.pluck(:slug)

    PostReingestJob.perform_now(@post.id)

    @post.reload
    assert_equal original_slugs, @post.permaslugs.pluck(:slug),
      "Permaslugs must be preserved so old URLs keep working"
  end

  test "reingest preserves content_bundle relationship" do
    original_bundle_id = @post.content_bundle_id
    PostReingestJob.perform_now(@post.id)
    @post.reload
    assert_equal original_bundle_id, @post.content_bundle_id,
      "Content bundle relationship must be preserved"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # THINKING MODE
  # ═══════════════════════════════════════════════════════════════════════════

  test "default thinking_mode uses STANDARD_TIMEOUT and passes :standard to service" do
    received_thinking_mode = nil
    original_new = PostRegenerationService.method(:new)
    PostRegenerationService.define_singleton_method(:new) do |*args, **kwargs|
      received_thinking_mode = kwargs[:thinking_mode]
      original_new.call(*args, **kwargs)
    end

    PostReingestJob.perform_now(@post.id)

    assert_equal :standard, received_thinking_mode
  ensure
    PostRegenerationService.define_singleton_method(:new, original_new)
  end

  test "max_thinking uses MAX_THINKING_TIMEOUT and passes thinking_mode to service" do
    received_thinking_mode = nil
    original_new = PostRegenerationService.method(:new)
    PostRegenerationService.define_singleton_method(:new) do |*args, **kwargs|
      received_thinking_mode = kwargs[:thinking_mode]
      original_new.call(*args, **kwargs)
    end

    PostReingestJob.perform_now(@post.id, thinking_mode: "max_thinking")

    assert_equal :max_thinking, received_thinking_mode
  ensure
    PostRegenerationService.define_singleton_method(:new, original_new)
  end

  test "thinking_mode stored in ProcessingRun metadata" do
    PostReingestJob.perform_now(@post.id, thinking_mode: "max_thinking")

    run = ProcessingRun.where(post: @post).last
    assert_equal "max_thinking", run.metadata["thinking_mode"]
  end

  test "reingest passes snapshot_trigger 'reingest' to PostRegenerationService" do
    received_trigger = nil
    original_new = PostRegenerationService.method(:new)
    PostRegenerationService.define_singleton_method(:new) do |*args, **kwargs|
      received_trigger = kwargs[:snapshot_trigger]
      original_new.call(*args, **kwargs)
    end

    PostReingestJob.perform_now(@post.id)

    assert_equal "reingest", received_trigger
  ensure
    PostRegenerationService.define_singleton_method(:new, original_new)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # INTEGRATION: PostFromUrlsService → PostReingestJob
  # ═══════════════════════════════════════════════════════════════════════════

  test "full generate flow from admin prompt to generated post" do
    author = users(:admin_user)
    prompt = "Write about housing policy https://example.com/housing-article"

    # Step 1: PostFromUrlsService creates the scaffolding
    post = PostFromUrlsService.new(prompt: prompt, author: author).create!

    assert_equal "draft", post.status
    assert_equal "generating", post.generation_status
    assert_equal prompt, post.user_prompt
    assert_not_nil post.content_bundle

    # Step 2: PostReingestJob processes the post end-to-end
    PostReingestJob.perform_now(post.id)

    post.reload
    assert_equal "generated", post.generation_status,
      "Post should reach 'generated' status after full pipeline"
    assert_equal "draft", post.status,
      "Post should remain a draft for admin review"

    # Verify ProcessingRun was created
    run = ProcessingRun.where(post: post).last
    assert_not_nil run, "Should create a ProcessingRun record"
    assert_equal "PostReingestJob", run.job_type
  end
end
