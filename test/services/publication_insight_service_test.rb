require "test_helper"

class PublicationInsightServiceTest < ActiveSupport::TestCase
  setup do
    # Use isolated publication to avoid fixture pollution (growsf_pub has 2 existing analyses)
    @publication = Publication.create!(
      name: "Insight Test Pub",
      slug: "insight-test-#{SecureRandom.hex(4)}",
      root_url: "https://insight-test.example.com",
      source_type: "article"
    )
  end

  # ── Test 1: Happy path with 20+ articles ──

  test "generate! with 20+ articles creates completed insight with observations" do
    create_articles(22)

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "1. Pattern one about sourcing.\n2. Pattern two about bias.\n3. Pattern three about quality."
    })

    insight = PublicationInsightService.new(@publication).generate!

    assert_not_nil insight
    assert_equal "completed", insight.status
    assert_equal 3, insight.observations.length
    assert_equal "Pattern one about sourcing.", insight.observations[0]
    assert_equal "sonnet", insight.model_used
    assert_not_nil insight.generated_at
    assert_nil insight.last_error
    assert_equal 22, insight.stats_snapshot["total_analyzed"]
    assert_equal @publication.name, insight.stats_snapshot["publication_name"]
  end

  # ── Test 2: Below threshold returns nil ──

  test "generate! with fewer than 20 articles returns nil" do
    # Isolated publication has 0 articles — well below threshold
    insight = PublicationInsightService.new(@publication).generate!

    assert_nil insight
    # No insight record should be created
    assert_nil PublicationInsight.find_by(publication: @publication)
  end

  # ── Test 3: Upsert — updates existing insight ──

  test "generate! when insight already exists updates it" do
    create_articles(20)

    existing = PublicationInsight.create!(
      publication: @publication,
      status: "completed",
      observations: ["Old observation"],
      generated_at: 60.days.ago
    )

    AnthropicAdapter.any_instance.stubs(:chat).returns({
      content: "1. Fresh pattern.\n2. New finding.\n3. Updated observation."
    })

    insight = PublicationInsightService.new(@publication).generate!

    assert_equal existing.id, insight.id
    assert_equal "completed", insight.status
    assert_equal 3, insight.observations.length
    assert_equal "Fresh pattern.", insight.observations[0]
    assert insight.generated_at > 1.minute.ago
  end

  # ── Test 4: LLM returns well-formatted numbered list ──

  test "parse_observations handles numbered and bulleted formats" do
    create_articles(20)

    llm_response = <<~TEXT
      1. First observation about bias patterns.
      2. Second observation about sourcing quality.
      - Third observation using bullet.
      * Fourth observation using asterisk.
      • Fifth observation using unicode bullet.
    TEXT

    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: llm_response })

    insight = PublicationInsightService.new(@publication).generate!

    assert_equal 5, insight.observations.length
    assert_equal "First observation about bias patterns.", insight.observations[0]
    assert_equal "Third observation using bullet.", insight.observations[2]
    assert_equal "Fifth observation using unicode bullet.", insight.observations[4]
  end

  # ── Test 5: LLM returns empty/garbage → status failed ──

  test "generate! when LLM returns empty content stores empty observations" do
    create_articles(20)

    AnthropicAdapter.any_instance.stubs(:chat).returns({ content: "" })

    insight = PublicationInsightService.new(@publication).generate!

    assert_equal "completed", insight.status
    assert_equal [], insight.observations
  end

  # ── Test 6: AnthropicAdapter raises → status failed, last_error set ──

  test "generate! when AnthropicAdapter raises sets failed status" do
    create_articles(20)

    AnthropicAdapter.any_instance.stubs(:chat).raises(RuntimeError.new("API rate limited"))

    assert_raises(RuntimeError) do
      PublicationInsightService.new(@publication).generate!
    end

    insight = PublicationInsight.find_by(publication: @publication)
    assert_not_nil insight
    assert_equal "failed", insight.status
    assert_equal "API rate limited", insight.last_error
  end

  # ── Test: Stats collection includes expected keys ──

  test "collect_stats builds all expected stat keys" do
    create_articles(20)

    service = PublicationInsightService.new(@publication)
    stats = service.send(:collect_stats)

    assert_equal @publication.name, stats[:publication_name]
    assert_equal 20, stats[:total_analyzed]
    assert stats.key?(:avg_bias)
    assert stats.key?(:avg_quality)
    assert stats.key?(:one_sided_pct)
    assert stats.key?(:quality_distribution)
    assert stats.key?(:top_revered)
    assert stats.key?(:top_hated)
    assert stats.key?(:top_violations)
    assert stats.key?(:top_topics)
    assert stats.key?(:writer_summary)
  end

  private

  def create_articles(count)
    @test_sources = []
    @test_analyses = []

    count.times do |i|
      source = ContentSource.create!(
        source_url: "https://example.com/insight-test-#{i}-#{SecureRandom.hex(4)}",
        source_type: :article,
        publication: @publication,
        author: ["Alice Reporter", "Bob Journalist", "Charlie Editor"][i % 3],
        title: "Insight Test Article #{i}"
      )
      @test_sources << source

      analysis = ArticleAnalysis.create!(
        content_source: source,
        publication: @publication,
        status: "completed",
        bias_score: -20 + (i % 7) * 8,
        quality_score: 40 + (i % 5) * 12,
        figure_sentiments: [
          { "name" => "Mayor Breed", "sentiment" => i.even? ? "positive" : "negative", "intensity" => 3 },
          { "name" => "Dean Preston", "sentiment" => i.even? ? "negative" : "positive", "intensity" => 2 }
        ],
        topic_tags: [["housing", "policing", "education", "transit"][i % 4]],
        violation_scores: {
          "source_imbalance" => { "severity" => i % 3, "evidence" => i % 3 > 0 ? ["one-sided"] : [] },
          "loaded_language" => { "severity" => i % 2, "evidence" => i % 2 > 0 ? ["charged phrase"] : [] }
        },
        sourcing_analysis: {
          "quoted_sources" => [{ "name" => "City official" }],
          "missing_perspectives" => i.even? ? ["Opposition voices"] : [],
          "one_sided" => i % 4 == 0
        }
      )
      @test_analyses << analysis
    end
  end

  teardown do
    @test_analyses&.each(&:destroy)
    @test_sources&.each(&:destroy)
    PublicationInsight.where(publication: @publication).delete_all
    @publication&.destroy
  end
end
