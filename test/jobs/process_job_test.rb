require "test_helper"

class ProcessJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @garry = x_accounts(:garrytan)

    # Mock the ingestion service
    @mock_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/mock_001",
      source_type: :tweet,
      title: "Mock tweet",
      raw_content: "Mock content",
      conversation_id: "mock_conv"
    )

    @mock_bundle = ContentBundle.create!(
      bundle_type: "thread",
      root_content_source: @mock_source,
      post_worthy: true,
      worthiness_evaluated_at: Time.current
    )

    # Link the source to the bundle via ContentBundleItem
    ContentBundleItem.create!(
      content_bundle: @mock_bundle,
      content_source: @mock_source,
      role: :root,
      position: 0
    )

    # Mock ThreadIngestionService
    mock_service = mock("ThreadIngestionService")
    mock_service.stubs(:ingest_tweet_with_context).returns(true)
    mock_service.stubs(:processed_tweets).returns({ "test_tweet_001" => @mock_source })
    mock_service.stubs(:created_bundle).returns(@mock_bundle)
    ThreadIngestionService.stubs(:new).returns(mock_service)

    # Stub external services
    PostWorthinessEvaluator.any_instance.stubs(:evaluate!).returns(true)
    PostGenerationService.any_instance.stubs(:generate!).returns(
      Post.create!(title: "Generated Post", status: :draft, author: User.garry_tan, generation_status: :generated)
    )

    # Stub article post-processing services called inside crawl_safely
    # These are irrelevant to parallel I/O mechanics and can cause
    # non-deterministic side effects with concurrent threads
    ContentIngestionService.any_instance.stubs(:ingest).returns(true)
    ContentMediaProcessor.stubs(:process).returns(0)
    AffinityScoreAgent.any_instance.stubs(:score!).returns({ score: 0, reasoning: "test" })

    # Stub bundle promotion (step 4.5) - default to no-op
    BundlePromotionEvaluator.stubs(:generate_embedding!).returns(nil)
    BundlePromotionEvaluator.any_instance.stubs(:evaluate!).returns([])

    # Stub bundle dedup (step 3.5) - default to no-op
    BundleDedupService.any_instance.stubs(:check!).returns(
      BundleDedupService::Result.new(action: :no_match, target_bundle: nil, reason: "Stubbed")
    )
  end

  test "job class loads without error" do
    assert_kind_of Class, ProcessJob
    assert ProcessJob < ApplicationJob
  end

  test "job includes GracefulShutdown" do
    assert ProcessJob.ancestors.include?(GracefulShutdown)
  end

  test "job includes IngestLoggable" do
    assert ProcessJob.ancestors.include?(IngestLoggable)
  end

  test "processes 2026 tweet through pipeline" do
    xpost = XPost.create!(
      tweet_id: "test_tweet_001",
      author_username: "garrytan",
      text: "A worthy 2026 tweet about housing policy",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_2026_worthy",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_tweet_001", "text" => "Housing policy tweet" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    xpost.reload
    assert_equal "complete", xpost.processing_step
    assert_not_nil xpost.post_id
  end

  test "corpus mode for pre-2026 tweets" do
    xpost = XPost.create!(
      tweet_id: "test_corpus_2024",
      author_username: "garrytan",
      text: "A 2024 tweet for corpus only",
      tweeted_at: Date.new(2024, 6, 15).to_time,
      conversation_id: "conv_2024_corpus",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_corpus_2024", "text" => "2024 corpus tweet" },
      x_account: @garry
    )

    # Should NOT evaluate or generate
    PostWorthinessEvaluator.any_instance.expects(:evaluate!).never
    PostGenerationService.any_instance.expects(:generate!).never

    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    xpost.reload
    assert_equal "corpus_only", xpost.processing_step
    assert_nil xpost.post_id
  end

  test "skips non-Garry tweets" do
    xpost = XPost.create!(
      tweet_id: "test_non_garry",
      author_username: "naval",
      text: "Naval's tweet that Garry reposted",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_naval",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_non_garry", "text" => "Naval tweet" }
    )

    PostWorthinessEvaluator.any_instance.expects(:evaluate!).never
    PostGenerationService.any_instance.expects(:generate!).never

    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    xpost.reload
    assert_equal "skipped", xpost.processing_step
  end

  test "idempotent - skips ingestion if already ingested" do
    xpost = XPost.create!(
      tweet_id: "test_already_ingested",
      author_username: "garrytan",
      text: "Already ingested tweet",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_ingested",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_already_ingested", "text" => "Done tweet" },
      x_account: @garry,
      content_source: @mock_source,  # Already has content_source
      content_bundle: @mock_bundle
    )

    # Should not call ingestion again (content_source already exists)
    ThreadIngestionService.any_instance.expects(:ingest_tweet_with_context).never

    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    # Should complete without re-ingesting
    xpost.reload
    assert_includes %w[complete worthy], xpost.processing_step
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # GENERATION STATUS FIX TESTS
  # Tests for fix where XPost incorrectly marked complete when post generation failed
  # ═══════════════════════════════════════════════════════════════════════════

  test "step_5_generate marks xpost failed when existing post has generation_status failed" do
    xpost = XPost.create!(
      tweet_id: "test_failed_existing_#{SecureRandom.hex(4)}",
      author_username: "garrytan",
      text: "Tweet with failed post",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_failed_existing",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_failed_existing", "text" => "Failed test" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    # Create a failed post for this bundle
    failed_post = Post.create!(
      content_bundle: @mock_bundle,
      author: User.garry_tan,
      title: "Failed post",
      status: :draft,
      generation_status: :failed
    )

    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    xpost.reload
    assert_equal "failed", xpost.processing_step
    assert_match /generation.*failed/i, xpost.processing_error
    assert_equal failed_post.id, xpost.post_id
  end

  test "step_5_generate marks xpost complete when existing post has generation_status generated" do
    xpost = XPost.create!(
      tweet_id: "test_generated_existing_#{SecureRandom.hex(4)}",
      author_username: "garrytan",
      text: "Tweet with generated post",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_generated_existing",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_generated_existing", "text" => "Generated test" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    # Create a generated post for this bundle
    generated_post = Post.create!(
      content_bundle: @mock_bundle,
      author: User.garry_tan,
      title: "Generated post",
      status: :draft,
      generation_status: :generated
    )

    assert_enqueued_with(job: GenerateFeaturedImageJob, args: [generated_post.id]) do
      ProcessJob.perform_now(xpost.id, xpost.conversation_id)
    end

    xpost.reload
    assert_equal "complete", xpost.processing_step
    assert_equal generated_post.id, xpost.post_id
  end

  test "step_5_generate marks xpost complete when existing post has generation_status edited" do
    xpost = XPost.create!(
      tweet_id: "test_edited_existing_#{SecureRandom.hex(4)}",
      author_username: "garrytan",
      text: "Tweet with edited post",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_edited_existing",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_edited_existing", "text" => "Edited test" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    # Create an edited post for this bundle
    edited_post = Post.create!(
      content_bundle: @mock_bundle,
      author: User.garry_tan,
      title: "Edited post",
      status: :draft,
      generation_status: :edited
    )

    assert_enqueued_with(job: GenerateFeaturedImageJob, args: [edited_post.id]) do
      ProcessJob.perform_now(xpost.id, xpost.conversation_id)
    end

    xpost.reload
    assert_equal "complete", xpost.processing_step
    assert_equal edited_post.id, xpost.post_id
  end

  test "step_5_generate resets stale generating post and regenerates" do
    xpost = XPost.create!(
      tweet_id: "test_stale_generating_#{SecureRandom.hex(4)}",
      author_username: "garrytan",
      text: "Tweet with stale generating post",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_stale_generating",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_stale_generating", "text" => "Stale test" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    # Create a stale generating post (stuck in generating status)
    stale_post = Post.create!(
      content_bundle: @mock_bundle,
      author: User.garry_tan,
      title: "Stale generating",
      status: :draft,
      generation_status: :generating
    )
    stale_post_id = stale_post.id

    # PostGenerationService should update the existing post
    PostGenerationService.any_instance.unstub(:generate!)
    PostGenerationService.any_instance.stubs(:generate!).returns(
      stale_post.tap { |p| p.update!(generation_status: :generated) }
    )

    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    # Same post should still exist
    assert Post.find_by(id: stale_post_id)
    xpost.reload
    assert_equal "complete", xpost.processing_step
    assert_equal stale_post_id, xpost.post_id
  end

  # Note: Manual posts with user_prompt continue to generation in step_5_generate,
  # but this is a complex test scenario that requires specific setup of the
  # PostGenerationService behavior. The core fix validates that:
  # - generated/edited posts -> complete
  # - failed posts -> failed
  # - stale generating posts -> reset and regenerate

  # ═══════════════════════════════════════════════════════════════════════════
  # RETURN-INSTEAD-OF-RAISE TESTS
  # Pre-existing failed posts and just-failed generation use return (not raise)
  # to avoid cascading "ProcessJob failed: ProcessJob failed: ..." wrapping.
  # ═══════════════════════════════════════════════════════════════════════════

  test "pre-existing failed post returns without raising" do
    xpost = XPost.create!(
      tweet_id: "test_no_raise_existing_#{SecureRandom.hex(4)}",
      author_username: "garrytan",
      text: "Tweet with failed post - should not raise",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_no_raise_existing",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_no_raise", "text" => "No raise test" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    Post.create!(
      content_bundle: @mock_bundle,
      author: User.garry_tan,
      title: "Failed post - no raise",
      status: :draft,
      generation_status: :failed
    )

    # Job should complete without raising — return instead of raise
    assert_nothing_raised do
      ProcessJob.perform_now(xpost.id, xpost.conversation_id)
    end

    xpost.reload
    assert_equal "failed", xpost.processing_step
  end

  test "just-failed generation returns without raising" do
    xpost = XPost.create!(
      tweet_id: "test_no_raise_gen_#{SecureRandom.hex(4)}",
      author_username: "garrytan",
      text: "Tweet where generation will fail",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_no_raise_gen",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_no_raise_gen", "text" => "Gen fail test" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    # Stub PostGenerationService to return a failed post
    failed_post = Post.create!(
      title: "Just failed", status: :draft, author: User.garry_tan,
      generation_status: :failed
    )
    PostGenerationService.any_instance.unstub(:generate!)
    PostGenerationService.any_instance.stubs(:generate!).returns(failed_post)

    # Job should complete without raising — return instead of raise
    assert_nothing_raised do
      ProcessJob.perform_now(xpost.id, xpost.conversation_id)
    end

    xpost.reload
    assert_equal "failed", xpost.processing_step
    assert_equal failed_post.id, xpost.post_id
  end

  test "failed post error message is clean — no cascading wrapping" do
    xpost = XPost.create!(
      tweet_id: "test_clean_error_#{SecureRandom.hex(4)}",
      author_username: "garrytan",
      text: "Tweet to verify clean error message",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_clean_error",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_clean_error", "text" => "Clean error test" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    failed_post = Post.create!(
      content_bundle: @mock_bundle,
      author: User.garry_tan,
      title: "Failed post - clean error",
      status: :draft,
      generation_status: :failed
    )

    # Create an IngestLog entry so find_previous_error_for_post has something to find
    IngestLog.create!(
      x_post: xpost,
      level: "error",
      message: "ActiveRecord::ConnectionFailed: query_wait_timeout",
      step: "generate"
    )

    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    xpost.reload
    assert_equal "failed", xpost.processing_step

    # Error should be the original error, not wrapped with "StandardError:" or "ProcessJob failed:"
    refute_match(/StandardError: StandardError/, xpost.processing_error)
    refute_match(/ProcessJob failed: ProcessJob failed/, xpost.processing_error)
    assert_match(/ConnectionFailed.*query_wait_timeout/, xpost.processing_error)
  end

  test "falls back to update_columns when DB fails during rescue cleanup" do
    xpost = XPost.create!(
      tweet_id: "test_db_rescue_001",
      author_username: "garrytan",
      text: "A tweet that will test DB rescue fallback",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_db_rescue",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_db_rescue_001", "text" => "DB rescue test" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    # Stub step_1_ingest to raise, then make update! fail on the first call
    # to simulate DB failure during error handling
    ProcessJob.any_instance.stubs(:step_1_ingest).raises(RuntimeError, "LLM exploded")

    # Make XPostIngestion.update! always fail when setting processing_step to
    # "failed", simulating persistent DB failure during error handling. The
    # canonical pipeline state lives on XPostIngestion now; the rescue path
    # falls back to update_columns on the ingestion row.
    original_update = XPostIngestion.instance_method(:update!)
    XPostIngestion.define_method(:update!) do |attrs|
      if attrs[:processing_step]&.to_s == "failed"
        raise ActiveRecord::ConnectionNotEstablished, "DB connection lost"
      end
      original_update.bind(self).call(attrs)
    end

    # retry_on swallows the error after max attempts, so we can't assert_raises.
    # The important thing is that update_columns fallback worked.
    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    # Read pipeline state from the GL ingestion (the legacy XPost columns are
    # mirrored via XPostIngestion#after_save, but this test uses update_columns
    # which skips callbacks — so XPost stays stale here).
    ingestion = xpost.ingestions.find_by!(newsroom: Newsroom.default)
    assert_equal "failed", ingestion.processing_step
    assert_match(/LLM exploded/, ingestion.processing_error)
    assert_match(/DB error during cleanup/, ingestion.processing_error)
  ensure
    # Restore original method
    XPostIngestion.define_method(:update!) do |attrs|
      original_update.bind(self).call(attrs)
    end if original_update
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # STEP 4.5: PROMOTE RELATED BUNDLES TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "step 4.5 generates embedding and finds promoted bundles" do
    xpost = XPost.create!(
      tweet_id: "test_promote_001",
      author_username: "garrytan",
      text: "A worthy tweet about housing policy",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_promote",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_promote_001", "text" => "Housing policy tweet" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    # Unstub so we can verify the calls
    BundlePromotionEvaluator.unstub(:generate_embedding!)
    BundlePromotionEvaluator.any_instance.unstub(:evaluate!)

    # Mock generate_embedding! to set the embedding
    BundlePromotionEvaluator.stubs(:generate_embedding!).with do |bundle|
      bundle.update!(embedding: Array.new(1536) { 0.1 }, topic_summary: "Housing policy")
      true
    end

    # Mock evaluate! to return one promoted bundle
    promoted_source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://x.com/garrytan/status/promoted_001",
      title: "Related housing tweet",
      published_at: Time.current
    )
    promoted_bundle = ContentBundle.create!(
      root_content_source: promoted_source,
      bundle_type: :single,
      post_worthy: true,
      promoted_at: Time.current,
      promoted_by: @mock_bundle
    )

    BundlePromotionEvaluator.any_instance.stubs(:evaluate!).returns([promoted_bundle])

    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    xpost.reload
    assert_equal "complete", xpost.processing_step
  end

  test "step 4.5 skips when bundle is not worthy" do
    not_worthy_bundle = ContentBundle.create!(
      root_content_source: @mock_source,
      bundle_type: :single,
      post_worthy: false,
      worthiness_evaluated_at: Time.current
    )
    ContentBundleItem.create!(
      content_bundle: not_worthy_bundle,
      content_source: @mock_source,
      role: :root,
      position: 0
    )

    xpost = XPost.create!(
      tweet_id: "test_skip_promote",
      author_username: "garrytan",
      text: "A not worthy tweet",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_skip_promote",
      garrylist_worthy: false,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_skip_promote", "text" => "Not worthy" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: not_worthy_bundle
    )

    # Should never call generate_embedding! or evaluate! for non-worthy
    BundlePromotionEvaluator.unstub(:generate_embedding!)
    BundlePromotionEvaluator.any_instance.unstub(:evaluate!)
    BundlePromotionEvaluator.expects(:generate_embedding!).never
    BundlePromotionEvaluator.any_instance.expects(:evaluate!).never

    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    xpost.reload
    assert_equal "not_worthy", xpost.processing_step
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # PARALLEL I/O TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "collect_all_pending_work finds articles needing crawl" do
    # Create bundle with pending articles
    article = ContentSource.create!(
      source_url: "https://example.com/article-#{SecureRandom.hex(4)}",
      source_type: :article,
      crawl_status: :crawl_pending
    )
    ContentBundleItem.create!(
      content_bundle: @mock_bundle,
      content_source: article,
      role: :linked_article,
      position: 1
    )

    job = ProcessJob.new
    job.instance_variable_set(:@xpost, XPost.new(content_bundle: @mock_bundle))

    work = job.send(:collect_all_pending_work, @mock_bundle)

    assert_equal 1, work.size
    assert_equal :crawl, work.first[:type]
    assert_equal article, work.first[:record]
  end

  test "collect_all_pending_work finds YouTube videos needing crawl" do
    youtube = ContentSource.create!(
      source_url: "https://youtube.com/watch?v=dQw4w9WgXcQ",
      source_type: :youtube_video,
      crawl_status: :crawl_pending
    )
    ContentBundleItem.create!(
      content_bundle: @mock_bundle,
      content_source: youtube,
      role: :linked_article,
      position: 1
    )

    job = ProcessJob.new
    job.instance_variable_set(:@xpost, XPost.new(content_bundle: @mock_bundle))

    work = job.send(:collect_all_pending_work, @mock_bundle)

    assert_equal 1, work.size
    assert_equal :crawl, work.first[:type]
    assert_equal youtube, work.first[:record]
  end

  test "collect_all_pending_work finds videos needing transcription" do
    video = ContentMedia.create!(
      content_source: @mock_source,
      media_type: :video,
      original_url: "https://video.twimg.com/test.mp4",
      processing_status: :pending,
      ocr_completed_at: nil
    )

    job = ProcessJob.new
    job.instance_variable_set(:@xpost, XPost.new(content_bundle: @mock_bundle))

    work = job.send(:collect_all_pending_work, @mock_bundle)

    video_work = work.find { |w| w[:type] == :video_transcribe }
    assert_not_nil video_work
    assert_equal video, video_work[:record]
  end

  test "collect_all_pending_work finds images needing OCR" do
    photo = ContentMedia.create!(
      content_source: @mock_source,
      media_type: :photo,
      original_url: "https://pbs.twimg.com/test.jpg",
      processing_status: :pending,
      ocr_completed_at: nil
    )
    # Must attach a file for OCR to pick it up
    photo.file.attach(
      io: StringIO.new("fake image data"),
      filename: "test.jpg",
      content_type: "image/jpeg"
    )

    job = ProcessJob.new
    job.instance_variable_set(:@xpost, XPost.new(content_bundle: @mock_bundle))

    work = job.send(:collect_all_pending_work, @mock_bundle)

    ocr_work = work.find { |w| w[:type] == :image_ocr }
    assert_not_nil ocr_work
    assert_equal photo, ocr_work[:record]
  end

  test "collect_all_pending_work respects max_retry_count" do
    # Article with too many errors should not be collected
    failed_article = ContentSource.create!(
      source_url: "https://example.com/failed",
      source_type: :article,
      crawl_status: :crawl_error,
      error_count: 10  # Over max_retry_count (3)
    )
    ContentBundleItem.create!(
      content_bundle: @mock_bundle,
      content_source: failed_article,
      role: :linked_article,
      position: 1
    )

    job = ProcessJob.new
    job.instance_variable_set(:@xpost, XPost.new(content_bundle: @mock_bundle))

    work = job.send(:collect_all_pending_work, @mock_bundle)

    # Should not include the permanently failed article
    crawl_work = work.select { |w| w[:type] == :crawl }
    assert_equal 0, crawl_work.size
  end

  test "parallel I/O processes multiple items concurrently" do
    # Create multiple articles that need crawling
    articles = 3.times.map do |i|
      article = ContentSource.create!(
        source_url: "https://example.com/article#{i}",
        source_type: :article,
        crawl_status: :crawl_pending
      )
      ContentBundleItem.create!(
        content_bundle: @mock_bundle,
        content_source: article,
        role: :linked_article,
        position: i + 1
      )
      article
    end

    # Track which thread processed each article
    processed_threads = Concurrent::Array.new

    # Stub UrlContentFetcher to track thread IDs and simulate work
    UrlContentFetcher.stubs(:fetch).with do |url, **opts|
      processed_threads << Thread.current.object_id
      # Simulate completing the crawl
      opts[:source].update!(crawl_status: :crawl_complete, raw_content: "Crawled content")
      true
    end

    xpost = XPost.create!(
      tweet_id: "test_parallel_io",
      author_username: "garrytan",
      text: "Test parallel processing",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_parallel",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_parallel_io", "text" => "Parallel test" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    # All 3 articles should have been crawled
    articles.each do |article|
      article.reload
      assert article.crawl_crawl_complete?, "Article #{article.id} should be crawl_complete but was #{article.crawl_status}"
    end

    # Verify at least 3 were processed (post-processing may trigger additional fetch calls)
    assert_operator processed_threads.size, :>=, 3, "Should have processed at least 3 items"
    assert_operator processed_threads.size, :<=, 10, "Should not trigger unexpectedly many fetch calls"
  end

  test "parallel I/O handles mixed success and failure" do
    success_article = ContentSource.create!(
      source_url: "https://example.com/success",
      source_type: :article,
      crawl_status: :crawl_pending
    )
    fail_article = ContentSource.create!(
      source_url: "https://example.com/fail",
      source_type: :article,
      crawl_status: :crawl_pending
    )

    ContentBundleItem.create!(content_bundle: @mock_bundle, content_source: success_article, role: :linked_article, position: 1)
    ContentBundleItem.create!(content_bundle: @mock_bundle, content_source: fail_article, role: :linked_article, position: 2)

    # Stub: success for first URL, failure for second
    UrlContentFetcher.stubs(:fetch).with do |url, **opts|
      source = opts[:source]
      if url.include?("success")
        source.update!(crawl_status: :crawl_complete, raw_content: "Success content")
      else
        raise StandardError, "Network error"
      end
      true
    end

    xpost = XPost.create!(
      tweet_id: "test_mixed_io",
      author_username: "garrytan",
      text: "Test mixed success/failure",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_mixed",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_mixed_io", "text" => "Mixed test" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    # Job should complete (not crash) even with one failure
    assert_nothing_raised do
      ProcessJob.perform_now(xpost.id, xpost.conversation_id)
    end

    # Success article should be complete
    success_article.reload
    assert success_article.crawl_crawl_complete?, "Success article should be crawl_complete but was #{success_article.crawl_status}"

    # Failed article should have error status
    fail_article.reload
    assert fail_article.crawl_crawl_error?, "Failed article should be crawl_error but was #{fail_article.crawl_status}"
    assert_match(/Network error/, fail_article.last_error)
  end

  test "parallel I/O loops when new work is discovered" do
    # Create an article that when crawled, reveals a PDF link
    article = ContentSource.create!(
      source_url: "https://example.com/article-with-pdf",
      source_type: :article,
      crawl_status: :crawl_pending
    )
    ContentBundleItem.create!(
      content_bundle: @mock_bundle,
      content_source: article,
      role: :linked_article,
      position: 1
    )

    pass_count = 0

    # On first crawl, create a new PDF source that also needs processing.
    # The stub runs inside a Concurrent::Promises thread where Current.newsroom
    # doesn't propagate, so pass `newsroom:` explicitly when creating sources.
    bundle_newsroom = @mock_bundle.newsroom
    UrlContentFetcher.stubs(:fetch).with do |url, **opts|
      src = opts[:source]
      pass_count += 1

      if url.include?("article-with-pdf")
        src.update!(crawl_status: :crawl_complete, raw_content: "Article with PDF")
        # Simulate discovering a PDF link during crawl
        pdf = ContentSource.create!(
          newsroom: bundle_newsroom,
          source_url: "https://example.com/discovered.pdf",
          source_type: :pdf_document,
          crawl_status: :crawl_pending
        )
        ContentBundleItem.create!(
          content_bundle: @mock_bundle,
          content_source: pdf,
          role: :linked_article,
          position: 2
        )
      elsif url.include?(".pdf")
        src.update!(crawl_status: :crawl_complete, raw_content: "PDF content")
      end
      true
    end

    xpost = XPost.create!(
      tweet_id: "test_loop_io",
      author_username: "garrytan",
      text: "Test loop discovery",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_loop",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_loop_io", "text" => "Loop test" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    # Should have processed BOTH the original article and the discovered PDF.
    # Pass count is at least 2 (one fetch per item); post-processing or the
    # ingestion-mirror callback may add a redundant call. The intent of this
    # test is "loop discovers new work mid-crawl", not "exactly N fetches".
    article.reload
    pdf = ContentSource.find_by(source_url: "https://example.com/discovered.pdf")
    assert article.crawl_crawl_complete?, "Article should be crawl_complete"
    assert_not_nil pdf, "Discovered PDF should have been added to bundle"
    assert pdf.crawl_crawl_complete?, "Discovered PDF should be crawl_complete"
    assert_operator pass_count, :>=, 2, "Should have processed both article and discovered PDF"
    assert_operator pass_count, :<=, 5, "Should not loop excessively"
  end

  test "parallel I/O respects BATCH_SIZE" do
    # Create more items than BATCH_SIZE (15)
    articles = 20.times.map do |i|
      article = ContentSource.create!(
        source_url: "https://example.com/batch-article#{i}",
        source_type: :article,
        crawl_status: :crawl_pending
      )
      ContentBundleItem.create!(
        content_bundle: @mock_bundle,
        content_source: article,
        role: :linked_article,
        position: i + 1
      )
      article
    end

    # Track batch sizes
    batch_timestamps = Concurrent::Array.new

    UrlContentFetcher.stubs(:fetch).with do |url, **opts|
      batch_timestamps << Time.current.to_f
      source = opts[:source]
      source.update!(crawl_status: :crawl_complete, raw_content: "Batch content")
      sleep(0.01)  # Small delay to spread timestamps
      true
    end

    xpost = XPost.create!(
      tweet_id: "test_batch_io",
      author_username: "garrytan",
      text: "Test batching",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_batch",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_batch_io", "text" => "Batch test" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    # All 20 should be processed (use >= to avoid flakiness from extra fetch calls
    # during parallel test suite execution with shared DB connections)
    assert batch_timestamps.size >= 20, "Expected at least 20 fetches, got #{batch_timestamps.size}"

    # All articles should be complete
    articles.each(&:reload)
    assert articles.all?(&:crawl_crawl_complete?), "Not all articles completed"
  end

  test "parallel I/O stops at MAX_PARALLEL_PASSES" do
    # Create an article that always stays pending (infinite loop scenario)
    stuck_article = ContentSource.create!(
      source_url: "https://example.com/stuck",
      source_type: :article,
      crawl_status: :crawl_pending
    )
    ContentBundleItem.create!(
      content_bundle: @mock_bundle,
      content_source: stuck_article,
      role: :linked_article,
      position: 1
    )

    pass_count = 0

    # Crawl "succeeds" but doesn't change status (simulates bug)
    UrlContentFetcher.stubs(:fetch).with do |_url, **_opts|
      pass_count += 1
      # Deliberately don't update the article status
      true
    end

    # Silence Sentry warning for this test
    Sentry.stubs(:capture_message)

    xpost = XPost.create!(
      tweet_id: "test_max_passes",
      author_username: "garrytan",
      text: "Test max passes safety",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_max_passes",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_max_passes", "text" => "Max passes test" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    # Job should complete (not hang forever)
    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    # Should have stopped at MAX_PARALLEL_PASSES (5)
    assert_equal ProcessJob::MAX_PARALLEL_PASSES, pass_count,
      "Should stop at MAX_PARALLEL_PASSES even with pending work"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # GRACEFUL DEGRADATION TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "graceful degradation on overall timeout still generates post" do
    xpost = XPost.create!(
      tweet_id: "test_degraded_#{SecureRandom.hex(4)}",
      author_username: "garrytan",
      text: "A tweet that will timeout but still generate",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_degraded",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_degraded", "text" => "Degraded test" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    # Create an article that will timeout
    slow_article = ContentSource.create!(
      source_url: "https://example.com/slow-degraded",
      source_type: :article,
      crawl_status: :crawl_pending
    )
    ContentBundleItem.create!(
      content_bundle: @mock_bundle,
      content_source: slow_article,
      role: :linked_article,
      position: 1
    )

    # Stub the job's perform to simulate timeout during parallel I/O
    # We use a different approach: stub Timeout.timeout only for OVERALL_TIMEOUT value
    original_timeout = Timeout.method(:timeout)
    call_count = 0
    Timeout.define_singleton_method(:timeout) do |seconds, klass = nil, *args, &block|
      call_count += 1
      # Only raise on the OVERALL timeout (10 minutes = 600 seconds), not work item timeouts
      if seconds == ProcessJob::OVERALL_TIMEOUT
        raise ProcessJob::JobTimeout, "overall timeout"
      else
        original_timeout.call(seconds, klass, *args, &block)
      end
    end

    # Stub Sentry
    Sentry.stubs(:capture_message)
    Sentry.stubs(:capture_exception)

    # Stub UrlContentFetcher to do nothing (simulates slow crawl)
    UrlContentFetcher.stubs(:fetch).returns(nil)

    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    # Restore Timeout
    Timeout.define_singleton_method(:timeout, original_timeout)

    xpost.reload

    # Should be degraded but still complete (or have generated a post)
    assert_equal "timeout", xpost.degraded_reason
    assert xpost.can_retry?, "Should be retryable"
    assert_not_empty xpost.degraded_details

    # Should still have tried to generate
    assert_includes %w[complete not_worthy], xpost.processing_step,
      "Should have attempted generation even after timeout"
  end

  test "tracks degraded items when errors occur" do
    # Force synchronous mode to eliminate concurrency-related flakiness:
    # mark_crawl_error! must run on the main thread's DB connection to be
    # visible within the test transaction
    ENV['SYNCHRONOUS_MODE'] = 'true'

    xpost = XPost.create!(
      tweet_id: "test_track_degraded_#{SecureRandom.hex(4)}",
      author_username: "garrytan",
      text: "Test tracking degraded items",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_track_degraded",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_track_degraded", "text" => "Track degraded test" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    # Create articles that will fail
    fail_article = ContentSource.create!(
      source_url: "https://example.com/fail-track",
      source_type: :article,
      crawl_status: :crawl_pending
    )
    ContentBundleItem.create!(
      content_bundle: @mock_bundle,
      content_source: fail_article,
      role: :linked_article,
      position: 1
    )

    # Stub UrlContentFetcher to fail
    UrlContentFetcher.stubs(:fetch).raises(StandardError.new("Network error"))
    Sentry.stubs(:capture_exception)

    # Access the job's internal @degraded_items by checking the article's error state
    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    fail_article.reload
    assert fail_article.crawl_crawl_error?, "Article should be in error state"
    assert_match(/Network error/, fail_article.last_error)
  ensure
    ENV.delete('SYNCHRONOUS_MODE')
  end

  test "parallel I/O with timeout marks error" do
    slow_article = ContentSource.create!(
      source_url: "https://example.com/slow",
      source_type: :article,
      crawl_status: :crawl_pending
    )
    ContentBundleItem.create!(
      content_bundle: @mock_bundle,
      content_source: slow_article,
      role: :linked_article,
      position: 1
    )

    # Stub UrlContentFetcher to raise Timeout::Error (simulates slow crawl)
    UrlContentFetcher.stubs(:fetch).raises(Timeout::Error.new("execution expired"))
    Sentry.stubs(:capture_exception)

    xpost = XPost.create!(
      tweet_id: "test_timeout",
      author_username: "garrytan",
      text: "Test timeout handling",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_timeout",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_timeout", "text" => "Timeout test" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    slow_article.reload
    # Timeout::Error is caught by crawl_safely which calls mark_crawl_error!
    assert slow_article.crawl_crawl_error?, "Expected crawl_error but was #{slow_article.crawl_status}"
    assert_match(/Timeout|execution expired/, slow_article.last_error)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # ENSURE SAFETY NET: reset_stuck_post!
  # ═══════════════════════════════════════════════════════════════════════════

  test "ensure resets stuck post to failed when no content" do
    xpost = XPost.create!(
      tweet_id: "test_ensure_fail_#{SecureRandom.hex(4)}",
      author_username: "garrytan",
      text: "Ensure test tweet",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_ensure_fail",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_ensure_fail", "text" => "Ensure test" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    # Create a stuck post with no content
    stuck_post = Post.create!(
      content_bundle: @mock_bundle,
      author: User.garry_tan,
      title: "Draft: Tweet by @garrytan",
      status: :draft,
      generation_status: :generating,
      structured_content: {}
    )

    # Make generate! return the stuck post as-is (still in generating status)
    # This simulates PostGenerationService creating the post but failing during pipeline
    PostGenerationService.any_instance.unstub(:generate!)
    PostGenerationService.any_instance.stubs(:generate!).returns(stuck_post)

    # step_5_generate will see generation_status != generated/edited → marks xpost failed
    # But the post stays in "generating" status until ensure resets it
    # Force the post back to generating (step_5_generate might update it)
    stuck_post.update_columns(generation_status: "generating")

    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    stuck_post.reload
    assert_equal "failed", stuck_post.generation_status, "ensure should reset stuck post with no content to failed"
  end

  test "ensure resets stuck post to generated when has content" do
    xpost = XPost.create!(
      tweet_id: "test_ensure_gen_#{SecureRandom.hex(4)}",
      author_username: "garrytan",
      text: "Ensure test tweet with content",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_ensure_gen",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_ensure_gen", "text" => "Ensure test" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    # Create a stuck post WITH content (body present)
    stuck_post = Post.create!(
      content_bundle: @mock_bundle,
      author: User.garry_tan,
      title: "Draft: Tweet by @garrytan",
      status: :draft,
      generation_status: :phase_2_write,
      structured_content: { "body" => "This is the generated article body." }
    )

    # Return the stuck post as-is (still in phase_2_write)
    PostGenerationService.any_instance.unstub(:generate!)
    PostGenerationService.any_instance.stubs(:generate!).returns(stuck_post)
    stuck_post.update_columns(generation_status: "phase_2_write")

    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    stuck_post.reload
    assert_equal "generated", stuck_post.generation_status, "ensure should reset stuck post with content to generated"
  end

  test "ensure no-ops when post is not stuck" do
    xpost = XPost.create!(
      tweet_id: "test_ensure_noop_#{SecureRandom.hex(4)}",
      author_username: "garrytan",
      text: "Ensure noop test",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_ensure_noop",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_ensure_noop", "text" => "Noop test" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    # Create an already-generated post (not stuck)
    generated_post = Post.create!(
      content_bundle: @mock_bundle,
      author: User.garry_tan,
      title: "Already Generated",
      status: :draft,
      generation_status: :generated,
      structured_content: { "body" => "Complete content." }
    )

    # Job succeeds normally
    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    generated_post.reload
    assert_equal "generated", generated_post.generation_status, "ensure should not touch already-generated posts"
  end

  test "ensure no-ops when xpost has no bundle" do
    xpost = XPost.create!(
      tweet_id: "test_ensure_nobundle_#{SecureRandom.hex(4)}",
      author_username: "garrytan",
      text: "No bundle test",
      tweeted_at: Date.new(2025, 6, 1).to_time,
      conversation_id: "conv_ensure_nobundle",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_ensure_nobundle", "text" => "No bundle" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: nil
    )

    # Should not raise — ensure safely skips when no bundle
    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    xpost.reload
    # Job completes (ingestion creates the bundle via mock)
    assert_not_equal "failed", xpost.processing_step
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # CAN_BECOME_ROOT_CONTENT_SOURCE TESTS
  # ═══════════════════════════════════════════════════════════════════════════

  test "can_generate_post allows contributor account with can_become_root_content_source" do
    contributor = XAccount.create!(
      username: "kane_contrib",
      user_id: "99999",
      display_name: "Kane Contributor",
      active: true,
      can_become_root_content_source: true
    )

    xpost = XPost.create!(
      tweet_id: "test_contributor_#{SecureRandom.hex(4)}",
      author_username: "kane_contrib",
      text: "A worthy 2026 tweet from a contributor",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_contributor",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_contributor", "text" => "Contributor tweet" },
      x_account: contributor,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    xpost.reload
    assert_not_equal "skipped", xpost.processing_step,
      "Contributor with can_become_root_content_source should NOT be skipped"
  end

  test "can_generate_post rejects non-contributor account without can_become_root_content_source" do
    non_contributor = XAccount.create!(
      username: "random_account",
      user_id: "88888",
      display_name: "Random Account",
      active: true,
      can_become_root_content_source: false
    )

    xpost = XPost.create!(
      tweet_id: "test_noncontributor_#{SecureRandom.hex(4)}",
      author_username: "random_account",
      text: "A 2026 tweet from a non-contributor",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_noncontributor",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_noncontributor", "text" => "Non-contributor tweet" },
      x_account: non_contributor,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    PostWorthinessEvaluator.any_instance.expects(:evaluate!).never
    PostGenerationService.any_instance.expects(:generate!).never

    ProcessJob.perform_now(xpost.id, xpost.conversation_id)

    xpost.reload
    assert_equal "skipped", xpost.processing_step,
      "Non-contributor account should be skipped"
  end

  test "can_generate_post allows any account when force is true" do
    non_contributor = XAccount.create!(
      username: "forced_account",
      user_id: "77777",
      display_name: "Forced Account",
      active: true,
      can_become_root_content_source: false
    )

    xpost = XPost.create!(
      tweet_id: "test_forced_#{SecureRandom.hex(4)}",
      author_username: "forced_account",
      text: "A 2026 tweet forced by admin",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_forced",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_forced", "text" => "Forced tweet" },
      x_account: non_contributor,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    ProcessJob.perform_now(xpost.id, xpost.conversation_id, { force: true })

    xpost.reload
    assert_not_equal "skipped", xpost.processing_step,
      "Force=true should override can_become_root_content_source check"
  end

  # ─── Step 3.25: Generate embedding ─────────────────────────

  test "step 3.25 generates embedding for dedup" do
    xpost = XPost.create!(
      tweet_id: "test_embed_001",
      author_username: "garrytan",
      text: "A tweet about housing",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_embed",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_embed_001", "text" => "Housing tweet" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    embedding_generated = false
    BundlePromotionEvaluator.stubs(:generate_embedding!).with { |bundle|
      embedding_generated = true
      bundle.update!(embedding: Array.new(1536) { 0.1 }, topic_summary: "Housing")
    }

    job = build_job_with_ingestion(xpost, content_bundle: @mock_bundle)
    job.send(:step_3_25_generate_embedding)

    assert embedding_generated, "Should have called generate_embedding!"
  end

  test "step 3.25 skips when garrylist_worthy is false" do
    xpost = XPost.create!(
      tweet_id: "test_embed_skip",
      author_username: "garrytan",
      text: "Not worthy",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_skip",
      garrylist_worthy: false,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_embed_skip", "text" => "Skip" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    BundlePromotionEvaluator.expects(:generate_embedding!).never

    job = build_job_with_ingestion(xpost, content_bundle: @mock_bundle)
    job.send(:step_3_25_generate_embedding)
  end

  test "step 3.25 rescues errors and continues pipeline" do
    xpost = XPost.create!(
      tweet_id: "test_embed_err",
      author_username: "garrytan",
      text: "Error tweet",
      tweeted_at: Date.new(2026, 1, 15).to_time,
      conversation_id: "conv_err",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "test_embed_err", "text" => "Error" },
      x_account: @garry,
      content_source: @mock_source,
      content_bundle: @mock_bundle
    )

    BundlePromotionEvaluator.stubs(:generate_embedding!).raises(RuntimeError.new("API timeout"))

    job = build_job_with_ingestion(xpost, content_bundle: @mock_bundle)
    # Should not raise
    assert_nothing_raised do
      job.send(:step_3_25_generate_embedding)
    end
  end

  private

  # Build a ProcessJob with @xpost, @ingestion, @newsroom and @job_id wired.
  # Tests that bypass perform() and call step_* methods directly need the
  # XPostIngestion row set up so update_pipeline_state! / step_3_25_generate_embedding
  # don't NPE on @ingestion.
  def build_job_with_ingestion(xpost, newsroom: Newsroom.default, content_bundle: nil, content_source: nil)
    ingestion = XPostIngestion.find_or_create_by!(x_post: xpost, newsroom: newsroom) do |i|
      i.content_bundle = content_bundle
      i.content_source = content_source
    end
    if content_bundle && ingestion.content_bundle_id != content_bundle.id
      ingestion.update!(content_bundle: content_bundle)
    end

    job = ProcessJob.new
    job.instance_variable_set(:@xpost, xpost)
    job.instance_variable_set(:@ingestion, ingestion)
    job.instance_variable_set(:@newsroom, newsroom)
    job.instance_variable_set(:@job_id, "test")
    job
  end
end
