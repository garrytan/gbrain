require "test_helper"

class RelatedBundleDiscoveryTest < ActiveSupport::TestCase
  uses_factory_llm_stubs!

  setup do
    # Shared content source (article) that creates overlap between bundles
    @shared_source = ContentSource.create!(
      source_type: :article,
      source_url: "https://sfchronicle.com/housing-policy-2026",
      title: "SF Housing Policy 2026",
      published_at: Time.current,
      garrylist_worthy: true
    )

    # Current bundle (the one we're generating a post for)
    @current_source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://x.com/garrytan/status/8880000001",
      title: "YIMBY housing victory in SF",
      published_at: Time.current
    )
    @current_bundle = ContentBundle.create!(
      root_content_source: @current_source,
      bundle_type: :single,
      post_worthy: true,
      topic_summary: "YIMBY housing reform victory in San Francisco",
      embedding: Array.new(1536) { 0.1 }
    )
    ContentBundleItem.create!(content_bundle: @current_bundle, content_source: @current_source, role: :root, position: 0)
    ContentBundleItem.create!(content_bundle: @current_bundle, content_source: @shared_source, role: :linked_article, position: 1)

    # Related bundle (shares the same article source)
    @related_source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://x.com/user/status/8880000002",
      title: "Oakland follows SF on housing reform",
      published_at: Time.current
    )
    @related_bundle = ContentBundle.create!(
      root_content_source: @related_source,
      bundle_type: :single,
      post_worthy: true,
      topic_summary: "Oakland adopts similar housing reform policies",
      embedding: Array.new(1536) { 0.1 },
      formatted_context: "Oakland is following SF's lead on housing reform..."
    )
    ContentBundleItem.create!(content_bundle: @related_bundle, content_source: @related_source, role: :root, position: 0)
    ContentBundleItem.create!(content_bundle: @related_bundle, content_source: @shared_source, role: :linked_article, position: 1)

    # Unrelated bundle (no shared sources, distant embedding)
    @unrelated_source = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://x.com/user/status/8880000003",
      title: "AI regulation in Europe",
      published_at: Time.current
    )
    @unrelated_bundle = ContentBundle.create!(
      root_content_source: @unrelated_source,
      bundle_type: :single,
      post_worthy: true,
      topic_summary: "European AI regulation framework",
      embedding: Array.new(1536) { |i| i.even? ? 0.9 : -0.9 }
    )
    ContentBundleItem.create!(content_bundle: @unrelated_bundle, content_source: @unrelated_source, role: :root, position: 0)

    # Default Haiku stub: return evaluation for any candidates
    stub_haiku_evaluation
  end

  test "discovers bundles via source overlap" do
    discovery = RelatedBundleDiscovery.new(@current_bundle)
    results = discovery.discover

    bundle_ids = results.map { |r| r[:bundle_id] }
    assert_includes bundle_ids, @related_bundle.id
  end

  test "excludes current bundle from results" do
    discovery = RelatedBundleDiscovery.new(@current_bundle)
    results = discovery.discover

    bundle_ids = results.map { |r| r[:bundle_id] }
    refute_includes bundle_ids, @current_bundle.id
  end

  test "excludes explicitly excluded bundle ids" do
    discovery = RelatedBundleDiscovery.new(@current_bundle, excluded_bundle_ids: [@related_bundle.id])
    results = discovery.discover

    bundle_ids = results.map { |r| r[:bundle_id] }
    refute_includes bundle_ids, @related_bundle.id
  end

  test "returns empty when no candidates found" do
    # Remove shared source link so no overlap
    ContentBundleItem.where(content_bundle: @related_bundle, content_source: @shared_source).destroy_all
    # Nil out embeddings so no semantic match
    @related_bundle.update_column(:embedding, nil)
    @unrelated_bundle.update_column(:embedding, nil)

    discovery = RelatedBundleDiscovery.new(@current_bundle)
    results = discovery.discover

    assert_empty results
  end

  test "filters candidates below min_relevance_score" do
    # Stub Haiku to return low scores
    LlmClient.any_instance.stubs(:chat).returns({
      tool_use: [{
        input: {
          candidates: [
            { bundle_id: @related_bundle.id, relevance_score: 3, argument_role: "supporting_evidence", how_it_helps: "Barely related" }
          ]
        }
      }]
    })

    discovery = RelatedBundleDiscovery.new(@current_bundle)
    results = discovery.discover

    assert_empty results
  end

  test "returns results with correct structure" do
    discovery = RelatedBundleDiscovery.new(@current_bundle)
    results = discovery.discover

    assert results.any?
    result = results.first
    assert_kind_of Integer, result[:bundle_id]
    assert_kind_of Integer, result[:relevance_score]
    assert_includes RelatedBundleDiscovery::ARGUMENT_ROLES, result[:argument_role]
    assert_kind_of String, result[:how_it_helps]
    assert_kind_of Array, result[:best_source_ids]
  end

  test "caps candidates at max_candidates config" do
    # Create many bundles that share the source
    8.times do |i|
      source = ContentSource.create!(
        source_type: :tweet,
        source_url: "https://x.com/user/status/cap_test_#{i}",
        title: "Cap test #{i}",
        published_at: Time.current
      )
      bundle = ContentBundle.create!(
        root_content_source: source,
        bundle_type: :single,
        post_worthy: true,
        topic_summary: "Related topic #{i}",
        embedding: Array.new(1536) { 0.1 },
        formatted_context: "Content about housing reform #{i}"
      )
      ContentBundleItem.create!(content_bundle: bundle, content_source: source, role: :root, position: 0)
      ContentBundleItem.create!(content_bundle: bundle, content_source: @shared_source, role: :linked_article, position: 1)
    end

    # Stub with high scores for all
    LlmClient.any_instance.stubs(:chat).returns({
      tool_use: [{
        input: {
          candidates: ContentBundle.where.not(id: @current_bundle.id).limit(10).map do |b|
            { bundle_id: b.id, relevance_score: 8, argument_role: "case_study", how_it_helps: "Useful" }
          end
        }
      }]
    })

    discovery = RelatedBundleDiscovery.new(@current_bundle)
    results = discovery.discover

    # max_bundles is 5
    assert results.size <= 5
  end

  test "handles nil tool_use response gracefully" do
    LlmClient.any_instance.stubs(:chat).returns({ tool_use: nil })

    discovery = RelatedBundleDiscovery.new(@current_bundle)
    results = discovery.discover

    assert_empty results
  end

  test "handles LLM error gracefully" do
    LlmClient.any_instance.stubs(:chat).raises(StandardError.new("API error"))

    discovery = RelatedBundleDiscovery.new(@current_bundle)
    results = discovery.discover

    assert_empty results
  end

  test "uses topic_summary when present for current bundle" do
    @current_bundle.update!(topic_summary: "YIMBY housing reform")

    LlmClient.any_instance.expects(:chat).with do |args|
      args[:messages].first[:content].include?("YIMBY housing reform")
    end.returns({
      tool_use: [{ input: { candidates: [] } }]
    })

    RelatedBundleDiscovery.new(@current_bundle).discover
  end

  test "falls back to formatted_context_for_ai when topic_summary is nil" do
    @current_bundle.update!(topic_summary: nil)
    # formatted_context_for_ai will be generated by ContentBundleFormatter

    LlmClient.any_instance.expects(:chat).with do |args|
      # Should contain some content (from formatted_context_for_ai, not topic_summary)
      args[:messages].first[:content].present?
    end.returns({
      tool_use: [{ input: { candidates: [] } }]
    })

    RelatedBundleDiscovery.new(@current_bundle).discover
  end

  test "sorts results by relevance_score descending" do
    # Create another related bundle
    source2 = ContentSource.create!(
      source_type: :tweet,
      source_url: "https://x.com/user/status/8880000004",
      title: "Another housing topic",
      published_at: Time.current
    )
    bundle2 = ContentBundle.create!(
      root_content_source: source2,
      bundle_type: :single,
      post_worthy: true,
      topic_summary: "More housing reform details",
      embedding: Array.new(1536) { 0.1 },
      formatted_context: "More housing info"
    )
    ContentBundleItem.create!(content_bundle: bundle2, content_source: source2, role: :root, position: 0)
    ContentBundleItem.create!(content_bundle: bundle2, content_source: @shared_source, role: :linked_article, position: 1)

    LlmClient.any_instance.stubs(:chat).returns({
      tool_use: [{
        input: {
          candidates: [
            { bundle_id: @related_bundle.id, relevance_score: 6, argument_role: "supporting_evidence", how_it_helps: "Some support" },
            { bundle_id: bundle2.id, relevance_score: 9, argument_role: "case_study", how_it_helps: "Strong case study" }
          ]
        }
      }]
    })

    discovery = RelatedBundleDiscovery.new(@current_bundle)
    results = discovery.discover

    assert_equal 2, results.size
    assert_equal bundle2.id, results.first[:bundle_id]
    assert_equal @related_bundle.id, results.last[:bundle_id]
  end

  private

  def stub_haiku_evaluation
    LlmClient.any_instance.stubs(:chat).returns({
      tool_use: [{
        input: {
          candidates: [
            {
              bundle_id: @related_bundle.id,
              relevance_score: 8,
              argument_role: "case_study",
              how_it_helps: "Oakland's adoption provides a strong case study for SF housing reform",
              best_source_ids: [@related_source.id]
            }
          ]
        }
      }]
    })
  end
end
