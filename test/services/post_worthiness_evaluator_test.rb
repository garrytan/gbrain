require "test_helper"

class PostWorthinessEvaluatorTest < ActiveSupport::TestCase
  uses_factory_llm_stubs!

  setup do
    @x_account = x_accounts(:garrytan)
    @tweet_counter = 9900000000000000000  # Use high IDs to avoid fixture conflicts
  end

  def next_tweet_id
    @tweet_counter += 1
    @tweet_counter.to_s
  end

  def create_tweet_with_xpost(in_reply_to: nil, likes: 50, retweets: 5, quotes: 0)
    tweet_id = next_tweet_id
    source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://x.com/garrytan/status/#{tweet_id}",
      title: "Test tweet",
      published_at: Time.current
    )

    raw_response = {
      "id" => tweet_id,
      "text" => "Test tweet text",
      "public_metrics" => {
        "like_count" => likes,
        "retweet_count" => retweets,
        "quote_count" => quotes
      }
    }
    raw_response["in_reply_to_user_id"] = in_reply_to if in_reply_to

    XPost.create!(
      tweet_id: tweet_id,
      author_username: "garrytan",
      text: "Test tweet text",
      tweeted_at: Time.current,
      raw_api_response: raw_response,
      x_account: @x_account
    )

    bundle = ContentBundle.create!(
      root_content_source: source,
      bundle_type: :single
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: source, role: :root, position: 0)

    bundle
  end

  test "reply_tweet? returns true for tweets with in_reply_to_user_id" do
    bundle = create_tweet_with_xpost(in_reply_to: "999888777")
    evaluator = PostWorthinessEvaluator.new(bundle)
    assert evaluator.send(:reply_tweet?), "Should detect reply tweet"
  end

  test "reply_tweet? returns false for original tweets" do
    bundle = create_tweet_with_xpost(in_reply_to: nil)
    evaluator = PostWorthinessEvaluator.new(bundle)
    assert_not evaluator.send(:reply_tweet?), "Should not detect original tweet as reply"
  end

  test "remarkable_engagement? returns true when likes exceed threshold" do
    bundle = create_tweet_with_xpost(in_reply_to: "999", likes: 1500, retweets: 50, quotes: 10)
    evaluator = PostWorthinessEvaluator.new(bundle)
    assert evaluator.send(:remarkable_engagement?), "Should detect remarkable engagement (likes >= 1000)"
  end

  test "remarkable_engagement? returns true when retweets exceed threshold" do
    bundle = create_tweet_with_xpost(in_reply_to: "999", likes: 200, retweets: 600, quotes: 5)
    evaluator = PostWorthinessEvaluator.new(bundle)
    assert evaluator.send(:remarkable_engagement?), "Should detect remarkable engagement (retweets >= 500)"
  end

  test "remarkable_engagement? returns true when quotes exceed threshold" do
    bundle = create_tweet_with_xpost(in_reply_to: "999", likes: 200, retweets: 50, quotes: 150)
    evaluator = PostWorthinessEvaluator.new(bundle)
    assert evaluator.send(:remarkable_engagement?), "Should detect remarkable engagement (quotes >= 100)"
  end

  test "remarkable_engagement? returns false when engagement is below all thresholds" do
    bundle = create_tweet_with_xpost(in_reply_to: "999", likes: 50, retweets: 10, quotes: 2)
    evaluator = PostWorthinessEvaluator.new(bundle)
    assert_not evaluator.send(:remarkable_engagement?), "Should not detect remarkable engagement"
  end

  test "evaluate! auto-rejects reply without remarkable engagement" do
    bundle = create_tweet_with_xpost(in_reply_to: "999888777", likes: 20, retweets: 2, quotes: 0)
    evaluator = PostWorthinessEvaluator.new(bundle)
    result = evaluator.evaluate!

    assert_equal false, result
    assert_equal false, bundle.reload.post_worthy
    assert_match /Reply without remarkable engagement/, bundle.post_worthy_reasoning
    assert_not_nil bundle.worthiness_evaluated_at
  end

  test "evaluate! does not auto-reject original tweets" do
    bundle = create_tweet_with_xpost(in_reply_to: nil, likes: 100, retweets: 10, quotes: 2)
    evaluator = PostWorthinessEvaluator.new(bundle)

    # Original tweets should NOT be auto-rejected - they go to LLM evaluation
    assert_not evaluator.send(:reply_tweet?), "Original tweet should not be flagged as reply"
  end

  test "evaluate! sends viral reply to LLM evaluation" do
    bundle = create_tweet_with_xpost(in_reply_to: "999888777", likes: 2000, retweets: 50, quotes: 10)

    # Mock LLM - should be called for viral reply
    LlmClient.any_instance.expects(:chat).returns({
      tool_use: [{ input: { worthy: true, reasoning: "Viral reply with important content" } }]
    })

    evaluator = PostWorthinessEvaluator.new(bundle)
    result = evaluator.evaluate!

    assert_equal true, result
    assert_equal true, bundle.reload.post_worthy
  end

  test "evaluate! calls LLM and marks bundle as worthy" do
    bundle = create_tweet_with_xpost(in_reply_to: nil, likes: 100, retweets: 10, quotes: 2)

    # Mock LLM to return worthy
    LlmClient.any_instance.stubs(:chat).returns({
      tool_use: [{ input: { worthy: true, reasoning: "Relevant political content" } }]
    })

    evaluator = PostWorthinessEvaluator.new(bundle)
    result = evaluator.evaluate!

    assert_equal true, result
    assert_equal true, bundle.reload.post_worthy
    assert_equal "Relevant political content", bundle.post_worthy_reasoning
    assert_not_nil bundle.worthiness_evaluated_at
  end

  test "evaluate! calls LLM and marks bundle as not worthy" do
    bundle = create_tweet_with_xpost(in_reply_to: nil, likes: 100, retweets: 10, quotes: 2)

    # Mock LLM to return not worthy
    LlmClient.any_instance.stubs(:chat).returns({
      tool_use: [{ input: { worthy: false, reasoning: "Personal content, not political" } }]
    })

    evaluator = PostWorthinessEvaluator.new(bundle)
    result = evaluator.evaluate!

    assert_equal false, result
    assert_equal false, bundle.reload.post_worthy
    assert_equal "Personal content, not political", bundle.post_worthy_reasoning
    assert_not_nil bundle.worthiness_evaluated_at
  end

  test "evaluate! handles missing tool response" do
    bundle = create_tweet_with_xpost(in_reply_to: nil, likes: 100, retweets: 10, quotes: 2)

    # Mock LLM to return no tool use
    LlmClient.any_instance.stubs(:chat).returns({ tool_use: nil })

    evaluator = PostWorthinessEvaluator.new(bundle)
    result = evaluator.evaluate!

    assert_equal false, result
    assert_equal false, bundle.reload.post_worthy
    assert_equal "No tool response", bundle.post_worthy_reasoning
  end
end
