require "test_helper"

class ProcessTweetJobTest < ActiveSupport::TestCase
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

    # Mock ThreadIngestionService
    mock_service = mock("ThreadIngestionService")
    mock_service.stubs(:ingest_tweet_with_context).returns(true)
    mock_service.stubs(:processed_tweets).returns({ "test_tweet_001" => @mock_source })
    mock_service.stubs(:created_bundle).returns(@mock_bundle)
    ThreadIngestionService.stubs(:new).returns(mock_service)

    # Stub external services
    PostWorthinessEvaluator.any_instance.stubs(:evaluate!).returns(true)
    PostGenerationService.any_instance.stubs(:generate!).returns(
      Post.create!(title: "Generated Post", status: :draft, author: User.garry_tan)
    )
  end

  test "job class loads without error" do
    assert_kind_of Class, ProcessTweetJob
    assert ProcessTweetJob < ApplicationJob
  end

  test "job includes GracefulShutdown" do
    assert ProcessTweetJob.ancestors.include?(GracefulShutdown)
  end

  test "job includes IngestLoggable" do
    assert ProcessTweetJob.ancestors.include?(IngestLoggable)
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
      x_account: @garry
    )

    ProcessTweetJob.perform_now(xpost.id, xpost.conversation_id)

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

    ProcessTweetJob.perform_now(xpost.id, xpost.conversation_id)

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

    ProcessTweetJob.perform_now(xpost.id, xpost.conversation_id)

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

    ProcessTweetJob.perform_now(xpost.id, xpost.conversation_id)

    # Should complete without re-ingesting
    xpost.reload
    assert_includes %w[complete worthy], xpost.processing_step
  end
end
