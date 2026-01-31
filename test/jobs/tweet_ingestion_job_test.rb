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
      content_bundle: bundle,  # Link XPost to bundle (happens during ingestion)
      raw_api_response: { "id" => "eval_test_001", "text" => "Evaluate me", "created_at" => 1.hour.ago.iso8601 }
    )

    # The job will fail to ingest (no API), but should still queue evaluation
    # for bundles linked to the XPosts we processed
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

  # ═══════════════════════════════════════════════════════════════════════════
  # REPOST/QUOTE TWEET EVALUATION TESTS
  # Bug: Bundles from reposts/quotes weren't being evaluated because the query
  # only looked for bundles where root.conversation_id matched, but reposts
  # create bundles with the REPOSTED user's tweet as root (different conv_id)
  # ═══════════════════════════════════════════════════════════════════════════

  test "repost bundle is evaluated even when root is from different conversation" do
    # Garry's repost has conversation_id "garry_conv"
    # But the reposted tweet (Naval's) has conversation_id "naval_conv"
    # The bundle's root is Naval's tweet, so root.conversation_id = "naval_conv"
    # Bug: job only looked for root.conversation_id = "garry_conv" → missed it!

    # Create Naval's tweet (the one being reposted)
    naval_source = ContentSource.create!(
      source_url: "https://x.com/naval/status/naval_tweet_001",
      source_type: :tweet,
      title: "Naval's tweet",
      raw_content: "Original tweet by Naval",
      conversation_id: "naval_conv",
      metadata: { "author_username" => "naval", "tweet_id" => "naval_tweet_001" }
    )

    # Create bundle with Naval's tweet as root (this is what happens for reposts)
    bundle = ContentBundle.create!(
      bundle_type: "thread",
      root_content_source: naval_source,
      post_worthy: nil  # unevaluated
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: naval_source, role: :root, position: 0)

    # Create Garry's repost XPost (different conversation_id!)
    xpost = XPost.create!(
      tweet_id: "garry_repost_001",
      author_username: "garrytan",
      text: "RT @naval: Original tweet by Naval",
      tweeted_at: 1.hour.ago,
      conversation_id: "garry_conv",  # Different from Naval's!
      garrylist_worthy: true,
      classified_at: Time.current,
      content_bundle: bundle,  # Link to the bundle we created
      raw_api_response: {
        "id" => "garry_repost_001",
        "text" => "RT @naval: Original tweet",
        "created_at" => 1.hour.ago.iso8601,
        "conversation_id" => "garry_conv"
      }
    )

    # The job should queue evaluation for the bundle even though
    # bundle.root.conversation_id != "garry_conv"
    assert_enqueued_with(job: EvaluatePostWorthinessJob, args: [bundle.id]) do
      TweetIngestionJob.perform_now(@garry.id, "garry_conv", ["garry_repost_001"])
    end
  end

  test "quote tweet bundle is evaluated even when quoted tweet is from different conversation" do
    # Similar to repost: Garry quotes someone, bundle root may have different conversation_id

    quoted_source = ContentSource.create!(
      source_url: "https://x.com/pmarca/status/pmarca_tweet_001",
      source_type: :tweet,
      title: "pmarca's tweet",
      raw_content: "Original tweet by pmarca",
      conversation_id: "pmarca_conv",
      metadata: { "author_username" => "pmarca", "tweet_id" => "pmarca_tweet_001" }
    )

    garry_source = ContentSource.create!(
      source_url: "https://x.com/garrytan/status/garry_quote_001",
      source_type: :tweet,
      title: "Garry's quote",
      raw_content: "My thoughts on this",
      conversation_id: "garry_quote_conv",
      metadata: { "author_username" => "garrytan", "tweet_id" => "garry_quote_001" }
    )

    # For quote tweets, Garry's tweet is the root (unlike reposts)
    bundle = ContentBundle.create!(
      bundle_type: "quote_thread",
      root_content_source: garry_source,
      post_worthy: nil  # unevaluated
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: garry_source, role: :root, position: 0)
    ContentBundleItem.create!(content_bundle: bundle, content_source: quoted_source, role: :quoted, position: 1)

    xpost = XPost.create!(
      tweet_id: "garry_quote_001",
      author_username: "garrytan",
      text: "My thoughts on this",
      tweeted_at: 1.hour.ago,
      conversation_id: "garry_quote_conv",
      garrylist_worthy: true,
      classified_at: Time.current,
      content_bundle: bundle,
      raw_api_response: {
        "id" => "garry_quote_001",
        "text" => "My thoughts",
        "created_at" => 1.hour.ago.iso8601,
        "conversation_id" => "garry_quote_conv"
      }
    )

    assert_enqueued_with(job: EvaluatePostWorthinessJob, args: [bundle.id]) do
      TweetIngestionJob.perform_now(@garry.id, "garry_quote_conv", ["garry_quote_001"])
    end
  end
end
