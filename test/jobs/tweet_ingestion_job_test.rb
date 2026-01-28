require "test_helper"

class TweetIngestionJobTest < ActiveSupport::TestCase
  include ActiveJob::TestHelper

  setup do
    @garry = x_accounts(:garrytan)
  end

  test "job is queued to low queue" do
    assert_equal "low", TweetIngestionJob.new.queue_name
  end

  test "perform rescues errors per-tweet and does not raise" do
    xpost = XPost.create!(
      tweet_id: "error_test_001",
      author_username: "garrytan",
      text: "Tweet that will cause an error",
      tweeted_at: 1.hour.ago,
      conversation_id: "conv_300",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "error_test_001", "text" => "Error tweet", "created_at" => 1.hour.ago.iso8601 }
    )

    # ThreadIngestionService will fail because there's no real X API in test,
    # but the per-tweet rescue should prevent the job from raising
    assert_nothing_raised do
      TweetIngestionJob.perform_now(@garry.id, "conv_300", ["error_test_001"])
    end
  end

  test "perform queues EvaluatePostWorthinessJob for unevaluated bundles" do
    source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/eval_test_001",
      source_type: :tweet,
      title: "Test tweet",
      raw_content: "Test content",
      conversation_id: "conv_400"
    )

    bundle = ContentBundle.create!(
      bundle_type: "thread",
      root_content_source: source,
      post_worthy: nil  # unevaluated
    )

    xpost = XPost.create!(
      tweet_id: "eval_test_001",
      author_username: "garrytan",
      text: "Evaluate me",
      tweeted_at: 1.hour.ago,
      conversation_id: "conv_400",
      garrylist_worthy: true,
      classified_at: Time.current,
      raw_api_response: { "id" => "eval_test_001", "text" => "Evaluate me", "created_at" => 1.hour.ago.iso8601 }
    )

    # The job will fail to ingest (no API), but should still queue evaluation
    # for bundles with matching conversation_id
    assert_enqueued_with(job: EvaluatePostWorthinessJob, args: [bundle.id]) do
      TweetIngestionJob.perform_now(@garry.id, "conv_400", ["eval_test_001"])
    end
  end

  test "perform only processes should_ingest tweets" do
    # Create a non-worthy tweet (should be excluded by should_ingest scope)
    xpost = XPost.create!(
      tweet_id: "not_worthy_001",
      author_username: "garrytan",
      text: "Not worthy tweet",
      tweeted_at: 1.hour.ago,
      conversation_id: "conv_500",
      garrylist_worthy: false,
      classified_at: Time.current,
      raw_api_response: { "id" => "not_worthy_001", "text" => "Not worthy", "created_at" => 1.hour.ago.iso8601 }
    )

    initial_source_count = ContentSource.count

    assert_nothing_raised do
      TweetIngestionJob.perform_now(@garry.id, "conv_500", ["not_worthy_001"])
    end

    # No new sources should be created since the tweet was filtered out
    assert_equal initial_source_count, ContentSource.count
  end
end
