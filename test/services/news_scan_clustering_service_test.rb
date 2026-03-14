require "test_helper"

class NewsScanClusteringServiceTest < ActiveSupport::TestCase
  setup do
    # Unstub for these tests — we mock at a lower level
    AnthropicAdapter.any_instance.unstub(:chat)

    @scan = NewsScan.create!
    @channel = channels(:housing)
    @service = NewsScanClusteringService.new(verbose: false)

    # Create test articles
    @article1 = @scan.news_scan_articles.create!(
      channel: @channel,
      url: "https://sfchronicle.com/housing-reform",
      title: "SF Board Approves Zoning Reform",
      author: "Jane Doe",
      published_date: 1.day.ago,
      exa_summary: "The Board voted to upzone the west side.",
      exa_text: "Full article text about zoning reform..."
    )
    @article2 = @scan.news_scan_articles.create!(
      channel: @channel,
      url: "https://sfgate.com/housing-advocates",
      title: "Housing Advocates Celebrate",
      exa_summary: "YIMBY groups celebrate the vote.",
      exa_text: "Advocates say this is the biggest win in decades..."
    )
    @article3 = @scan.news_scan_articles.create!(
      channel: @channel,
      url: "https://missionlocal.org/sunset-pushback",
      title: "Sunset Residents Push Back on Zoning",
      exa_summary: "Neighborhood groups organize against upzoning.",
      exa_text: "Sunset district residents voiced concerns at the hearing..."
    )
  end

  test "cluster! creates NewsScanCluster records from LLM response" do
    stub_llm_response(clusters: [
      {
        headline: "SF Board Approves Sweeping Zoning Reform",
        angle: "policy impact",
        why_interesting: "The Board just voted to upzone 40% of SF's west side — biggest since 1978.",
        worthiness_score: 92,
        article_ids: [@article1.id, @article2.id, @article3.id],
        evidence_preview: [
          { title: "SF Board Approves Zoning Reform", url: "https://sfchronicle.com/housing-reform", date: "2026-02-20", key_quote: "Board passes sweeping upzoning bill" }
        ],
        editorial_brief: "Cover the upzoning vote. This is the biggest housing policy win in SF in decades."
      }
    ])

    clusters = @service.cluster!(news_scan: @scan, channel: @channel, articles: [@article1, @article2, @article3])

    assert_equal 1, clusters.length

    cluster = clusters.first
    assert_equal "SF Board Approves Sweeping Zoning Reform", cluster.headline
    assert_equal "policy impact", cluster.angle
    assert_equal 92, cluster.worthiness_score
    assert_equal [@article1.id, @article2.id, @article3.id].sort, cluster.article_ids.sort
    assert_equal false, cluster.dismissed?
    assert cluster.why_interesting.present?
    assert cluster.editorial_brief.present?
    assert cluster.evidence_preview.is_a?(Array)
  end

  test "cluster! auto-dismisses clusters with score below 40" do
    stub_llm_response(clusters: [
      {
        headline: "Minor Local Event",
        worthiness_score: 30,
        article_ids: [@article1.id]
      }
    ])

    clusters = @service.cluster!(news_scan: @scan, channel: @channel, articles: [@article1])

    assert_equal 1, clusters.length
    assert clusters.first.dismissed?
    assert_equal "hidden", clusters.first.score_color
  end

  test "cluster! handles multiple clusters" do
    stub_llm_response(clusters: [
      {
        headline: "Zoning Reform Victory",
        worthiness_score: 90,
        article_ids: [@article1.id, @article2.id]
      },
      {
        headline: "Neighborhood Resistance",
        worthiness_score: 65,
        article_ids: [@article3.id]
      }
    ])

    clusters = @service.cluster!(news_scan: @scan, channel: @channel, articles: [@article1, @article2, @article3])

    assert_equal 2, clusters.length
    assert_equal "Zoning Reform Victory", clusters.first.headline
    assert_equal "Neighborhood Resistance", clusters.second.headline
  end

  test "cluster! filters out article_ids not in the provided articles" do
    stub_llm_response(clusters: [
      {
        headline: "Test Cluster",
        worthiness_score: 80,
        article_ids: [@article1.id, 99999]  # 99999 doesn't belong
      }
    ])

    clusters = @service.cluster!(news_scan: @scan, channel: @channel, articles: [@article1])

    assert_equal [@article1.id], clusters.first.article_ids
  end

  test "cluster! returns empty array when LLM returns no tool response" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "I can't produce clusters.",
      tool_use: nil,
      stop_reason: "end_turn",
      metadata: {}
    })

    clusters = @service.cluster!(news_scan: @scan, channel: @channel, articles: [@article1, @article2, @article3])

    assert_equal [], clusters
  end

  test "cluster! returns empty array when LLM returns invalid format" do
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{ id: "tool_1", name: "produce_briefing", input: { "clusters" => "not an array" } }],
      stop_reason: "tool_use",
      metadata: {}
    })

    clusters = @service.cluster!(news_scan: @scan, channel: @channel, articles: [@article1, @article2, @article3])

    assert_equal [], clusters
  end

  test "cluster! skips clusters with blank headline" do
    stub_llm_response(clusters: [
      { headline: "", worthiness_score: 80, article_ids: [@article1.id] },
      { headline: "Valid Headline", worthiness_score: 75, article_ids: [@article2.id] }
    ])

    clusters = @service.cluster!(news_scan: @scan, channel: @channel, articles: [@article1, @article2])

    assert_equal 1, clusters.length
    assert_equal "Valid Headline", clusters.first.headline
  end

  test "cluster! clamps worthiness_score to 0-100 range" do
    stub_llm_response(clusters: [
      { headline: "Over 100", worthiness_score: 150, article_ids: [@article1.id] },
      { headline: "Below 0", worthiness_score: -10, article_ids: [@article2.id] }
    ])

    clusters = @service.cluster!(news_scan: @scan, channel: @channel, articles: [@article1, @article2])

    assert_equal 100, clusters.first.worthiness_score
    assert_equal 0, clusters.second.worthiness_score
  end

  # ═══════════════════════════════════════════════════════════════
  # cluster_for_story! — story-targeted clustering
  # ═══════════════════════════════════════════════════════════════

  test "cluster_for_story! creates clusters with story association and no channel" do
    story = Story.create!(title: "SF Mayor Race", tldr: "The race heats up", status: "published")

    stub_llm_response(clusters: [
      {
        headline: "New Candidate Enters Race",
        worthiness_score: 88,
        article_ids: [@article1.id, @article2.id],
        why_interesting: "Directly updates the mayor race narrative"
      }
    ])

    clusters = @service.cluster_for_story!(news_scan: @scan, story: story, articles: [@article1, @article2])

    assert_equal 1, clusters.length
    cluster = clusters.first
    assert_equal story, cluster.story
    assert_nil cluster.channel
    assert_equal "New Candidate Enters Race", cluster.headline
    assert_equal 88, cluster.worthiness_score
  end

  test "cluster_for_story! auto-dismisses low-relevance clusters" do
    story = Story.create!(title: "SF Mayor Race", status: "published")

    stub_llm_response(clusters: [
      { headline: "Unrelated", worthiness_score: 25, article_ids: [@article1.id] }
    ])

    clusters = @service.cluster_for_story!(news_scan: @scan, story: story, articles: [@article1])
    assert clusters.first.dismissed?
  end

  test "cluster_for_story! returns empty array when LLM returns no response" do
    story = Story.create!(title: "SF Mayor Race", status: "published")

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "Can't cluster.", tool_use: nil, stop_reason: "end_turn", metadata: {}
    })

    clusters = @service.cluster_for_story!(news_scan: @scan, story: story, articles: [@article1, @article2, @article3])
    assert_equal [], clusters
  end

  test "build_story_prompt includes story context and relevance scoring" do
    story = Story.create!(title: "SF Mayor Race", tldr: "The race heats up", status: "published")

    prompt = @service.send(:build_story_prompt, story, [@article1, @article2])

    # Story context
    assert_includes prompt, "SF Mayor Race"
    assert_includes prompt, "The race heats up"

    # Relevance scoring (not generic worthiness)
    assert_includes prompt, "RELEVANCE TO THIS STORY"
    assert_not_includes prompt, "Worthiness Criteria"

    # Editorial voice still present
    assert_includes prompt, "Editorial Voice"

    # Article details
    assert_includes prompt, "SF Board Approves Zoning Reform"
    assert_includes prompt, "Article 1"
  end

  test "build_story_prompt includes existing post titles" do
    author = users(:admin_user)
    story = Story.create!(title: "SF Mayor Race", status: "published")
    existing_post = Post.create!(title: "Early Poll Results", author: author, status: "published", visibility: "public")
    story.add_post!(existing_post)

    prompt = @service.send(:build_story_prompt, story, [@article1])

    assert_includes prompt, "ALREADY COVERED"
    assert_includes prompt, "Early Poll Results"
  end

  # ═══════════════════════════════════════════════════════════════
  # build_prompt — channel-targeted (existing)
  # ═══════════════════════════════════════════════════════════════

  test "build_prompt includes channel context and article details" do
    prompt = @service.send(:build_prompt, @channel, [@article1, @article2])

    # Channel info
    assert_includes prompt, "Housing & YIMBY"
    assert_includes prompt, "issue"

    # Article details
    assert_includes prompt, "SF Board Approves Zoning Reform"
    assert_includes prompt, "https://sfchronicle.com/housing-reform"
    assert_includes prompt, "Article 1"
    assert_includes prompt, "Article 2"

    # Worthiness criteria
    assert_includes prompt, "Worthiness Criteria"
    assert_includes prompt, "Politics at any level"

    # Voice guide
    assert_includes prompt, "Editorial Voice"
  end

  private

  def stub_llm_response(clusters:)
    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "",
      tool_use: [{
        id: "tool_1",
        name: "produce_briefing",
        input: { "clusters" => clusters.map { |c| c.transform_keys(&:to_s) } }
      }],
      stop_reason: "tool_use",
      metadata: { model: "claude-sonnet-4-6", input_tokens: 1000, output_tokens: 500 }
    })
  end
end
