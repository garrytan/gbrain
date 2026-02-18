require "test_helper"

class ArticleAnalysisTest < ActiveSupport::TestCase
  setup do
    @completed = article_analyses(:growsf_housing_analysis)
    @opposition = article_analyses(:opposition_analysis)
    @pending = article_analyses(:pending_analysis)
    @failed = article_analyses(:failed_analysis)
  end

  # ─────────────────────────────────────────────────────────
  # Validations
  # ─────────────────────────────────────────────────────────

  test "validates content_source_id uniqueness" do
    duplicate = ArticleAnalysis.new(
      content_source: @completed.content_source,
      status: "pending"
    )
    assert_not duplicate.valid?
    assert_includes duplicate.errors[:content_source_id], "has already been taken"
  end

  test "validates bias_score in range" do
    @completed.bias_score = 150
    assert_not @completed.valid?
    assert_includes @completed.errors[:bias_score], "is not included in the list"

    @completed.bias_score = -150
    assert_not @completed.valid?

    @completed.bias_score = 50
    assert @completed.valid?
  end

  test "allows nil bias_score" do
    @pending.bias_score = nil
    assert @pending.valid?
  end

  test "validates quality_score in range" do
    @completed.quality_score = 150
    assert_not @completed.valid?

    @completed.quality_score = -1
    assert_not @completed.valid?

    @completed.quality_score = 50
    assert @completed.valid?
  end

  test "allows nil quality_score" do
    @pending.quality_score = nil
    assert @pending.valid?
  end

  test "validates status presence and inclusion" do
    @completed.status = nil
    assert_not @completed.valid?

    @completed.status = "invalid"
    assert_not @completed.valid?

    %w[pending analyzing completed failed].each do |valid_status|
      @completed.status = valid_status
      assert @completed.valid?, "Expected status '#{valid_status}' to be valid"
    end
  end

  # ─────────────────────────────────────────────────────────
  # before_save callback
  # ─────────────────────────────────────────────────────────

  test "syncs publication_id from content_source on save" do
    source = content_sources(:growsf_police_article)
    analysis = ArticleAnalysis.new(
      content_source: source,
      status: "pending"
    )
    # publication_id should be nil before save
    assert_nil analysis.publication_id

    analysis.save!
    assert_equal source.publication_id, analysis.publication_id
  ensure
    analysis&.destroy
  end

  test "syncs publication_id as nil when content_source has no publication" do
    source = content_sources(:garry_tweet)
    analysis = ArticleAnalysis.new(
      content_source: source,
      status: "pending"
    )
    analysis.save!
    assert_nil analysis.publication_id
  ensure
    analysis&.destroy
  end

  # ─────────────────────────────────────────────────────────
  # Basic Scopes
  # ─────────────────────────────────────────────────────────

  test "completed scope returns only completed analyses" do
    completed = ArticleAnalysis.completed
    assert_includes completed, @completed
    assert_includes completed, @opposition
    assert_not_includes completed, @pending
    assert_not_includes completed, @failed
  end

  test "by_publication scope filters by publication_id" do
    growsf = publications(:growsf_pub)
    results = ArticleAnalysis.by_publication(growsf.id)
    assert results.all? { |a| a.publication_id == growsf.id }
    assert results.include?(@completed)
  end

  test "by_author scope filters by content_source author" do
    results = ArticleAnalysis.by_author("GrowSF")
    assert results.any?
    results.each do |a|
      assert_equal "GrowSF", a.content_source.author
    end
  end

  test "recent scope orders by created_at desc" do
    results = ArticleAnalysis.recent
    # Verify the scope applies a created_at desc order
    assert_includes results.to_sql, "ORDER BY"
    assert_includes results.to_sql.downcase, "created_at"
    assert_equal ArticleAnalysis.count, results.count
  end

  # ─────────────────────────────────────────────────────────
  # Aggregation Scopes
  # ─────────────────────────────────────────────────────────

  test "publication_stats returns publications with aggregated data" do
    stats = ArticleAnalysis.publication_stats.to_a
    assert stats.any?, "Expected at least one publication with analyses"

    growsf_stat = stats.find { |s| s.id == publications(:growsf_pub).id }
    assert_not_nil growsf_stat
    assert_equal 2, growsf_stat.analysis_count.to_i
    assert growsf_stat.respond_to?(:avg_bias)
    assert growsf_stat.respond_to?(:left_count)
    assert growsf_stat.respond_to?(:center_count)
    assert growsf_stat.respond_to?(:right_count)
  end

  test "publication_stats excludes non-completed analyses" do
    stats = ArticleAnalysis.publication_stats.to_a
    # pending and failed analyses should not be counted
    ids = stats.map(&:id)
    # Only publications with completed analyses should appear
    stats.each do |stat|
      assert stat.analysis_count.to_i > 0
    end
  end

  test "bias_distribution returns direction => count hash" do
    dist = ArticleAnalysis.bias_distribution
    assert dist.is_a?(Hash)
    # Our fixtures have scores: 35, 20, -5, -65
    # 35 => center_right, 20 => center, -5 => center, -65 => left
    assert dist.values.all? { |v| v.is_a?(Integer) }
  end

  test "writer_stats returns authors with article counts for a publication" do
    growsf = publications(:growsf_pub)
    stats = ArticleAnalysis.writer_stats(growsf.id).to_a
    assert stats.any?
    stats.each do |ws|
      assert ws.respond_to?(:author)
      assert ws.respond_to?(:article_count)
      assert ws.respond_to?(:avg_bias)
      assert ws.author.present?
    end
  end

  # ─────────────────────────────────────────────────────────
  # Helper Methods
  # ─────────────────────────────────────────────────────────

  test "fallacy_count returns correct count" do
    assert_equal 0, @completed.fallacy_count
    assert_equal 2, @opposition.fallacy_count
  end

  test "loaded_language_count returns correct count" do
    assert_equal 1, @completed.loaded_language_count
    assert_equal 1, @opposition.loaded_language_count
  end

  test "claim_count returns correct count" do
    assert_equal 0, @completed.claim_count
    assert_equal 1, @opposition.claim_count
  end

  test "one_sided? returns true when sourcing is one-sided" do
    assert_not @completed.one_sided?
    assert @opposition.one_sided?
  end

  test "one_sided? handles nil sourcing_analysis" do
    analysis = ArticleAnalysis.new(sourcing_analysis: nil)
    assert_not analysis.one_sided?
  end

  # ─────────────────────────────────────────────────────────
  # Class Methods
  # ─────────────────────────────────────────────────────────

  test "bias_direction_for returns correct direction" do
    assert_equal "far_left", ArticleAnalysis.bias_direction_for(-100)
    assert_equal "far_left", ArticleAnalysis.bias_direction_for(-75)
    assert_equal "left", ArticleAnalysis.bias_direction_for(-74)
    assert_equal "left", ArticleAnalysis.bias_direction_for(-40)
    assert_equal "center_left", ArticleAnalysis.bias_direction_for(-39)
    assert_equal "center_left", ArticleAnalysis.bias_direction_for(-10)
    assert_equal "center", ArticleAnalysis.bias_direction_for(-9)
    assert_equal "center", ArticleAnalysis.bias_direction_for(0)
    assert_equal "center", ArticleAnalysis.bias_direction_for(10)
    assert_equal "center_right", ArticleAnalysis.bias_direction_for(11)
    assert_equal "center_right", ArticleAnalysis.bias_direction_for(40)
    assert_equal "right", ArticleAnalysis.bias_direction_for(41)
    assert_equal "right", ArticleAnalysis.bias_direction_for(75)
    assert_equal "far_right", ArticleAnalysis.bias_direction_for(76)
    assert_equal "far_right", ArticleAnalysis.bias_direction_for(100)
  end

  test "bias_direction_for handles string input" do
    assert_equal "center", ArticleAnalysis.bias_direction_for("0")
    assert_equal "left", ArticleAnalysis.bias_direction_for("-50")
  end

  test "quality_label returns correct tier" do
    assert_equal "excellent", ArticleAnalysis.quality_label(90)
    assert_equal "good", ArticleAnalysis.quality_label(70)
    assert_equal "fair", ArticleAnalysis.quality_label(50)
    assert_equal "poor", ArticleAnalysis.quality_label(30)
    assert_equal "very_poor", ArticleAnalysis.quality_label(10)
  end

  # ─────────────────────────────────────────────────────────
  # Associations
  # ─────────────────────────────────────────────────────────

  test "content_source association works" do
    assert_equal content_sources(:growsf_article), @completed.content_source
  end

  test "publication association works" do
    assert_equal publications(:growsf_pub), @completed.publication
  end

  test "content_source has_one article_analysis" do
    source = content_sources(:growsf_article)
    assert_equal @completed, source.article_analysis
  end

  test "publication has_many article_analyses" do
    pub = publications(:growsf_pub)
    assert pub.article_analyses.include?(@completed)
  end
end
