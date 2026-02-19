require "test_helper"

class PublicationAnalyticsServiceTest < ActiveSupport::TestCase
  setup do
    @publication = Publication.create!(
      name: "Analytics Test Pub",
      slug: "analytics-test-#{SecureRandom.hex(4)}",
      root_url: "https://analytics-test.example.com",
      source_type: "article"
    )
  end

  # ── compute_all returns all expected keys ──

  test "compute_all returns all expected keys" do
    create_articles(5)
    result = PublicationAnalyticsService.new(@publication).compute_all

    expected_keys = %i[stats figure_rankings topic_distribution violation_fingerprint
                       quality_distribution egregious_articles writer_stats
                       writer_rankings writer_profiles]
    assert_equal expected_keys.sort, result.keys.sort
  end

  # ── stats computes correct averages ──

  test "stats computes correct averages from articles" do
    create_articles(5)
    result = PublicationAnalyticsService.new(@publication).compute_all
    stats = result[:stats]

    assert_equal 5, stats[:total_analyzed]
    assert stats[:avg_bias].is_a?(Integer)
    assert stats[:avg_quality].is_a?(Integer)
    assert stats[:one_sided_pct].is_a?(Integer)
    assert stats[:one_sided_pct] >= 0 && stats[:one_sided_pct] <= 100
  end

  # ── figure_rankings normalizes names ──

  test "figure_rankings normalizes names and groups by sentiment" do
    create_articles(5)
    result = PublicationAnalyticsService.new(@publication).compute_all
    rankings = result[:figure_rankings]

    assert rankings.key?(:revered)
    assert rankings.key?(:hated)
    # Our test data has Mayor Breed (positive on even) and Dean Preston (negative on even)
    rankings[:revered].each do |f|
      assert f[:name].present?
      assert f[:count] > 0
      assert f[:pct] >= 50
    end
  end

  # ── topic_distribution ──

  test "topic_distribution returns topics with percentages" do
    create_articles(5)
    result = PublicationAnalyticsService.new(@publication).compute_all

    result[:topic_distribution].each do |t|
      assert t[:tag].present?
      assert t[:count] > 0
      assert t[:pct] >= 0 && t[:pct] <= 100
    end
    assert result[:topic_distribution].length <= 12
  end

  # ── violation_fingerprint ──

  test "violation_fingerprint counts articles with non-zero severity" do
    create_articles(5)
    result = PublicationAnalyticsService.new(@publication).compute_all

    result[:violation_fingerprint].each do |v|
      assert v[:violation].present?
      assert v[:count] > 0
      assert v[:pct] >= 0 && v[:pct] <= 100
    end
    assert result[:violation_fingerprint].length <= 10
  end

  # ── quality_distribution ──

  test "quality_distribution groups by tier labels" do
    create_articles(5)
    result = PublicationAnalyticsService.new(@publication).compute_all
    dist = result[:quality_distribution]

    valid_tiers = %w[excellent good fair poor very_poor]
    dist.each_key { |k| assert_includes valid_tiers, k }
    dist.each_value do |v|
      assert v[:count] >= 0
      assert v[:pct] >= 0 && v[:pct] <= 100
    end
  end

  # ── egregious_articles ──

  test "egregious_articles includes title and filters by severity >= 3" do
    create_articles_with_high_violations(5)
    result = PublicationAnalyticsService.new(@publication).compute_all

    result[:egregious_articles].each do |a|
      assert a[:total_severity] >= 3
      assert a.key?(:title)
      assert a.key?(:source_url)
      assert a.key?(:author)
      assert a.key?(:analysis_id)
    end
  end

  # ── writer_rankings ──

  test "writer_rankings requires minimum 3 articles" do
    # Create 4 articles for one author (qualifies) and 2 for another (doesn't)
    create_articles_for_author("Prolific Writer", 4)
    create_articles_for_author("Occasional Writer", 2)
    result = PublicationAnalyticsService.new(@publication).compute_all

    result[:writer_rankings].each_value do |writers|
      next if writers.nil? || writers.empty?
      writers.each { |w| assert w.article_count >= 3, "Writer #{w.author} has #{w.article_count} articles, need >= 3" }
    end
  end

  # ── handles empty publication ──

  test "compute_all handles empty publication gracefully" do
    result = PublicationAnalyticsService.new(@publication).compute_all

    assert_equal 0, result[:stats][:total_analyzed]
    assert_equal 0, result[:stats][:avg_bias]
    assert_equal 0, result[:stats][:avg_quality]
    assert_empty result[:figure_rankings][:revered]
    assert_empty result[:figure_rankings][:hated]
    assert_empty result[:topic_distribution]
    assert_empty result[:violation_fingerprint]
    assert_empty result[:quality_distribution]
    assert_empty result[:egregious_articles]
    assert_empty result[:writer_stats]
  end

  # ── split_writer_stats merges multi-author entries ──

  test "split_writer_stats merges multi-author entries correctly" do
    @test_sources ||= []
    @test_analyses ||= []
    # Create articles with combo authors
    3.times do |i|
      source = ContentSource.create!(
        source_url: "https://analytics-test.example.com/combo-#{i}-#{SecureRandom.hex(4)}",
        source_type: :article, publication: @publication,
        author: "Alice Reporter, Bob Journalist", title: "Combo Article #{i}"
      )
      @test_sources << source
      analysis = ArticleAnalysis.create!(
        content_source: source, publication: @publication, status: "completed",
        bias_score: 10 + i, quality_score: 70 + i
      )
      @test_analyses << analysis
    end

    result = PublicationAnalyticsService.new(@publication).compute_all
    writers = result[:writer_stats]

    alice = writers.find { |w| w.author == "Alice Reporter" }
    bob = writers.find { |w| w.author == "Bob Journalist" }

    assert_not_nil alice, "Alice should appear as individual writer"
    assert_not_nil bob, "Bob should appear as individual writer"
    assert_equal 3, alice.article_count
    assert_equal 3, bob.article_count
  end

  private

  def create_articles(count)
    @test_sources ||= []
    @test_analyses ||= []

    count.times do |i|
      source = ContentSource.create!(
        source_url: "https://analytics-test.example.com/art-#{i}-#{SecureRandom.hex(4)}",
        source_type: :article,
        publication: @publication,
        author: ["Alice Reporter", "Bob Journalist", "Charlie Editor"][i % 3],
        title: "Analytics Test Article #{i}"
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
        },
        bias_sub_scores: { "source_selection" => 20 + i * 5, "language_loading" => 15 + i * 3 },
        quality_sub_scores: { "evidence_quality" => 60 + i * 5, "sourcing_rigor" => 50 + i * 4 }
      )
      @test_analyses << analysis
    end
  end

  def create_articles_with_high_violations(count)
    @test_sources ||= []
    @test_analyses ||= []

    count.times do |i|
      source = ContentSource.create!(
        source_url: "https://analytics-test.example.com/egr-#{i}-#{SecureRandom.hex(4)}",
        source_type: :article,
        publication: @publication,
        author: "Bad Writer",
        title: "Egregious Article #{i}"
      )
      @test_sources << source

      analysis = ArticleAnalysis.create!(
        content_source: source,
        publication: @publication,
        status: "completed",
        bias_score: -50,
        quality_score: 20,
        violation_scores: {
          "source_imbalance" => { "severity" => 3, "evidence" => ["one-sided"] },
          "loaded_language" => { "severity" => 2, "evidence" => ["charged"] },
          "editorializing" => { "severity" => 1, "evidence" => ["opinion mixed in"] }
        }
      )
      @test_analyses << analysis
    end
  end

  def create_articles_for_author(author_name, count)
    @test_sources ||= []
    @test_analyses ||= []

    count.times do |i|
      source = ContentSource.create!(
        source_url: "https://analytics-test.example.com/#{author_name.parameterize}-#{i}-#{SecureRandom.hex(4)}",
        source_type: :article,
        publication: @publication,
        author: author_name,
        title: "#{author_name} Article #{i}"
      )
      @test_sources << source

      analysis = ArticleAnalysis.create!(
        content_source: source,
        publication: @publication,
        status: "completed",
        bias_score: -10 + i * 5,
        quality_score: 50 + i * 10
      )
      @test_analyses << analysis
    end
  end

  teardown do
    @test_analyses&.each(&:destroy)
    @test_sources&.each(&:destroy)
    @publication&.destroy
  end
end
