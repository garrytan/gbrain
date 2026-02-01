require "test_helper"

class PostWorthinessEvaluatorTest < ActiveSupport::TestCase
  setup do
    @x_account = x_accounts(:garrytan)
    @tweet_counter = 9900000000000000000  # Use high IDs to avoid fixture conflicts
  end

  def next_tweet_id
    @tweet_counter += 1
    @tweet_counter.to_s
  end

  def create_bundle_with_source(content: "Test political content about policy")
    tweet_id = next_tweet_id
    source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://x.com/garrytan/status/#{tweet_id}",
      title: "Test tweet",
      raw_content: content,
      published_at: Time.current
    )

    bundle = ContentBundle.create!(
      root_content_source: source,
      bundle_type: :single
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: source, role: :root, position: 0)

    bundle
  end

  test "evaluate! calls LLM and marks bundle as worthy" do
    bundle = create_bundle_with_source(content: "Important policy discussion about housing")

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
    bundle = create_bundle_with_source(content: "Just some random personal content")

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
    bundle = create_bundle_with_source

    # Mock LLM to return no tool use
    LlmClient.any_instance.stubs(:chat).returns({ tool_use: nil })

    evaluator = PostWorthinessEvaluator.new(bundle)
    result = evaluator.evaluate!

    assert_equal false, result
    assert_equal false, bundle.reload.post_worthy
    assert_equal "No tool response", bundle.post_worthy_reasoning
  end

  test "all content goes to LLM evaluation including replies" do
    tweet_id = next_tweet_id
    source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://x.com/garrytan/status/#{tweet_id}",
      title: "Test reply",
      raw_content: "This is a reply with important policy content",
      published_at: Time.current,
      metadata: { "in_reply_to_user_id" => "123456" }  # This is a reply
    )

    bundle = ContentBundle.create!(
      root_content_source: source,
      bundle_type: :single
    )
    ContentBundleItem.create!(content_bundle: bundle, content_source: source, role: :root, position: 0)

    # LLM should be called for replies too
    LlmClient.any_instance.expects(:chat).returns({
      tool_use: [{ input: { worthy: true, reasoning: "Important policy reply" } }]
    })

    evaluator = PostWorthinessEvaluator.new(bundle)
    result = evaluator.evaluate!

    assert_equal true, result
  end
end
