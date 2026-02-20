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
                       writer_rankings writer_profiles commentary_stats dual_scan_stats]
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

  test "violation_fingerprint shows average severity per violation" do
    create_articles(5)
    result = PublicationAnalyticsService.new(@publication).compute_all

    result[:violation_fingerprint].each do |v|
      assert v[:violation].present?
      assert v[:count] > 0
      assert v[:avg_severity] > 0 && v[:avg_severity] <= 3.0
      assert v[:total] == 5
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

  # ── commentary_stats ──

  test "commentary_stats computes avg quality and violation fingerprint" do
    create_commentary_articles(4)
    result = PublicationAnalyticsService.new(@publication).compute_all
    commentary = result[:commentary_stats]

    assert_equal 4, commentary[:total]
    assert commentary[:avg_quality].is_a?(Integer)
    assert commentary[:avg_quality] > 0
    assert commentary[:violation_fingerprint].is_a?(Array)
  end

  test "commentary_stats returns zeros when no commentary articles" do
    create_articles(3) # news-only
    result = PublicationAnalyticsService.new(@publication).compute_all
    commentary = result[:commentary_stats]

    assert_equal 0, commentary[:total]
    assert_equal 0, commentary[:avg_quality]
    assert_empty commentary[:violation_fingerprint]
  end

  # ── dual_scan_stats ──

  test "dual_scan_stats counts mislabeled advocacy" do
    create_dual_scan_articles
    result = PublicationAnalyticsService.new(@publication).compute_all
    dual = result[:dual_scan_stats]

    assert_equal 3, dual[:total]
    assert_equal 1, dual[:mislabeled_advocacy]  # Only the one with quality<40 AND commentary>=60
  end

  test "dual_scan_stats returns zeros when no dual articles" do
    create_articles(3) # news-only
    result = PublicationAnalyticsService.new(@publication).compute_all
    dual = result[:dual_scan_stats]

    assert_equal 0, dual[:total]
    assert_equal 0, dual[:mislabeled_advocacy]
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

    breed = Figure.find_or_create_by_name("Mayor Breed")
    preston = Figure.find_or_create_by_name("Dean Preston")

    count.times do |i|
      source = ContentSource.create!(
        source_url: "https://analytics-test.example.com/art-#{i}-#{SecureRandom.hex(4)}",
        source_type: :article,
        publication: @publication,
        author: ["Alice Reporter", "Bob Journalist", "Charlie Editor"][i % 3],
        title: "Analytics Test Article #{i}"
      )
      @test_sources << source

      breed_sentiment = i.even? ? "positive" : "negative"
      preston_sentiment = i.even? ? "negative" : "positive"

      analysis = ArticleAnalysis.create!(
        content_source: source,
        publication: @publication,
        status: "completed",
        bias_score: -20 + (i % 7) * 8,
        quality_score: 40 + (i % 5) * 12,
        figure_sentiments: [
          { "name" => "Mayor Breed", "sentiment" => breed_sentiment, "intensity" => 3 },
          { "name" => "Dean Preston", "sentiment" => preston_sentiment, "intensity" => 2 }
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

      # Create denormalized figure mentions
      ArticleFigureMention.create!(article_analysis: analysis, figure: breed, role: "mentioned",
                                    sentiment: breed_sentiment, intensity: 3)
      ArticleFigureMention.create!(article_analysis: analysis, figure: preston, role: "mentioned",
                                    sentiment: preston_sentiment, intensity: 2)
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

  def create_commentary_articles(count)
    @test_sources ||= []
    @test_analyses ||= []

    count.times do |i|
      source = ContentSource.create!(
        source_url: "https://analytics-test.example.com/comm-#{i}-#{SecureRandom.hex(4)}",
        source_type: :article,
        publication: @publication,
        author: "Opinion Writer",
        title: "Commentary Article #{i}"
      )
      @test_sources << source

      analysis = ArticleAnalysis.create!(
        content_source: source,
        publication: @publication,
        status: "completed",
        analysis_mode: "commentary",
        commentary_quality_score: 40 + i * 10,
        commentary_violation_scores: {
          "strawmanning" => { "severity" => i % 3, "evidence" => i % 3 > 0 ? ["example"] : [] },
          "unsupported_claims" => { "severity" => (i + 1) % 3, "evidence" => (i + 1) % 3 > 0 ? ["claim"] : [] }
        }
      )
      @test_analyses << analysis
    end
  end

  def create_dual_scan_articles
    @test_sources ||= []
    @test_analyses ||= []

    # 1. Mislabeled advocacy: low news quality, decent commentary
    source1 = ContentSource.create!(
      source_url: "https://analytics-test.example.com/dual-mislabeled-#{SecureRandom.hex(4)}",
      source_type: :article, publication: @publication, author: "Dual Writer", title: "Mislabeled Article"
    )
    @test_sources << source1
    @test_analyses << ArticleAnalysis.create!(
      content_source: source1, publication: @publication, status: "completed",
      analysis_mode: "dual", bias_score: -40, quality_score: 30,
      commentary_quality_score: 65,
      violation_scores: { "unlabeled_opinion" => { "severity" => 2, "evidence" => ["reads as opinion"] } },
      commentary_violation_scores: { "thesis_absence" => { "severity" => 0, "evidence" => [] } }
    )

    # 2. Good dual: decent at both
    source2 = ContentSource.create!(
      source_url: "https://analytics-test.example.com/dual-good-#{SecureRandom.hex(4)}",
      source_type: :article, publication: @publication, author: "Dual Writer", title: "Good Dual Article"
    )
    @test_sources << source2
    @test_analyses << ArticleAnalysis.create!(
      content_source: source2, publication: @publication, status: "completed",
      analysis_mode: "dual", bias_score: -10, quality_score: 70,
      commentary_quality_score: 60,
      violation_scores: {},
      commentary_violation_scores: {}
    )

    # 3. Poor at both
    source3 = ContentSource.create!(
      source_url: "https://analytics-test.example.com/dual-poor-#{SecureRandom.hex(4)}",
      source_type: :article, publication: @publication, author: "Dual Writer", title: "Poor Dual Article"
    )
    @test_sources << source3
    @test_analyses << ArticleAnalysis.create!(
      content_source: source3, publication: @publication, status: "completed",
      analysis_mode: "dual", bias_score: -60, quality_score: 25,
      commentary_quality_score: 30,
      violation_scores: { "source_imbalance" => { "severity" => 3, "evidence" => ["one side"] } },
      commentary_violation_scores: { "strawmanning" => { "severity" => 3, "evidence" => ["distorted"] } }
    )
  end

  teardown do
    @test_analyses&.each(&:destroy)
    @test_sources&.each(&:destroy)
    @publication&.destroy
  end
end
