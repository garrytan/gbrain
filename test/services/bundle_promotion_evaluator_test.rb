require "test_helper"

class BundlePromotionEvaluatorTest < ActiveSupport::TestCase
  uses_factory_llm_stubs!

  setup do
    @worthy_source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://x.com/garrytan/status/9990000001",
      title: "Prop M business tax hike",
      published_at: Time.current
    )
    @worthy_bundle = ContentBundle.create!(
      root_content_source: @worthy_source,
      bundle_type: :single,
      post_worthy: true,
      worthiness_evaluated_at: Time.current,
      topic_summary: "San Francisco Prop M business tax hike threatens tech companies",
      embedding: Array.new(1536) { 0.1 }
    )
    ContentBundleItem.create!(
      content_bundle: @worthy_bundle,
      content_source: @worthy_source,
      role: :root,
      position: 0
    )

    @rejected_source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://x.com/garrytan/status/9990000002",
      title: "SF CEO tax proposal",
      published_at: Time.current
    )
    @rejected_bundle = ContentBundle.create!(
      root_content_source: @rejected_source,
      bundle_type: :single,
      post_worthy: false,
      worthiness_evaluated_at: Time.current,
      topic_summary: "San Francisco CEO tax proposal targets high earners",
      embedding: Array.new(1536) { 0.1 }
    )
    ContentBundleItem.create!(
      content_bundle: @rejected_bundle,
      content_source: @rejected_source,
      role: :root,
      position: 0
    )
  end

  test "evaluate! promotes candidate when LLM says yes" do
    LlmClient.any_instance.stubs(:chat).returns({
      tool_use: [{ input: { promote: true, reasoning: "Related tax policy, good companion post" } }]
    })

    evaluator = BundlePromotionEvaluator.new(@worthy_bundle)
    promoted = evaluator.evaluate!

    assert_equal 1, promoted.length
    assert_equal @rejected_bundle, promoted.first

    @rejected_bundle.reload
    assert_equal true, @rejected_bundle.post_worthy
    assert_match /Promoted:/, @rejected_bundle.post_worthy_reasoning
    assert_not_nil @rejected_bundle.promoted_at
    assert_equal @worthy_bundle, @rejected_bundle.promoted_by
  end

  test "evaluate! does not promote when LLM says no" do
    LlmClient.any_instance.stubs(:chat).returns({
      tool_use: [{ input: { promote: false, reasoning: "Only tangentially related" } }]
    })

    evaluator = BundlePromotionEvaluator.new(@worthy_bundle)
    promoted = evaluator.evaluate!

    assert_empty promoted
    assert_equal false, @rejected_bundle.reload.post_worthy
    assert_nil @rejected_bundle.promoted_at
  end

  test "evaluate! skips already promoted bundles" do
    @rejected_bundle.update!(promoted_at: 1.hour.ago, promoted_by: @worthy_bundle)

    evaluator = BundlePromotionEvaluator.new(@worthy_bundle)
    promoted = evaluator.evaluate!

    assert_empty promoted
  end

  test "evaluate! returns empty when worthy bundle has no embedding" do
    @worthy_bundle.update_column(:embedding, nil)

    evaluator = BundlePromotionEvaluator.new(@worthy_bundle)
    promoted = evaluator.evaluate!

    assert_empty promoted
  end

  test "evaluate! handles missing tool response gracefully" do
    LlmClient.any_instance.stubs(:chat).returns({ tool_use: nil })

    evaluator = BundlePromotionEvaluator.new(@worthy_bundle)
    promoted = evaluator.evaluate!

    assert_empty promoted
  end

  test "generate_embedding! creates topic summary and embedding" do
    bundle = ContentBundle.create!(
      root_content_source: @worthy_source,
      bundle_type: :single,
      post_worthy: true
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: @worthy_source,
      role: :root,
      position: 0
    )

    LlmClient.any_instance.stubs(:chat).returns({ content: "SF Prop M tax hike analysis" })
    EmbeddingService.stubs(:embed).returns(Array.new(1536) { 0.5 })

    BundlePromotionEvaluator.generate_embedding!(bundle)

    bundle.reload
    assert_equal "SF Prop M tax hike analysis", bundle.topic_summary
    assert_not_nil bundle.embedding
  end

  test "generate_embedding! skips bundles that already have embeddings" do
    @worthy_bundle.update!(embedding: Array.new(1536) { 0.3 })

    LlmClient.any_instance.expects(:chat).never
    EmbeddingService.expects(:embed).never

    BundlePromotionEvaluator.generate_embedding!(@worthy_bundle)
  end

  test "promoted_by association links bundles" do
    @rejected_bundle.update!(promoted_by: @worthy_bundle, promoted_at: Time.current)

    assert_equal @worthy_bundle, @rejected_bundle.promoted_by
    assert_includes @worthy_bundle.promoted_bundles, @rejected_bundle
  end
end
